import { randomBytes, randomUUID } from "node:crypto";
import { Elysia } from "elysia";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";
import { accountDeletionRoutes } from "../../src/server/account-deletion.ts";
import { makeGuards } from "../../src/server/guards.ts";
import { s256Challenge } from "../../src/server/native-auth/contracts.ts";
import { nativeAuthRoutes } from "../../src/server/native-auth/routes.ts";
import {
	calendarFeedRoutes,
	personalAccessTokenRoutes,
} from "../../src/server/public-api/routes.ts";
import { queriesBlockedBy } from "../support/auth-locks.ts";
import {
	BASE,
	finishOAuth,
	json,
	mockProviderEndpoints,
	nowSeconds,
	signingKey,
	startOAuth,
} from "../support/oauth-mocks.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const ISSUER = "https://idp.example.test";
const PASSWORD = "pw-123456";
const INVITE_PATH = "/api/invite/create";
const MANAGED_PATH = "/api/account/managed";
const ROLE_PATH = "/api/membership/role";
const PROOFS = "identifier like 'ditero-factor-confirmation:%'";

const admin = new Pool({ connectionString: process.env.DATABASE_URL });
let app: typeof import("../../src/auth/auth.ts");
let pool: typeof import("../../src/db/client.ts")["pool"];
let routes: { handle(request: Request): Promise<Response> };
let nonce: string;

beforeAll(async () => {
	vi.stubEnv("DITERO_REGISTRATION_MODE", "open");
	vi.stubEnv("DITERO_OIDC_PROVIDERS", "family");
	vi.stubEnv("DITERO_OIDC_FAMILY_ISSUER", ISSUER);
	vi.stubEnv("DITERO_OIDC_FAMILY_CLIENT_ID", "ditero");
	vi.stubEnv("DITERO_OIDC_FAMILY_CLIENT_SECRET", "fixture-secret");
	const key = await signingKey();
	mockProviderEndpoints([
		({ url }) =>
			url.pathname === "/.well-known/openid-configuration"
				? json({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
						id_token_signing_alg_values_supported: ["RS256"],
					})
				: undefined,
		({ url }) => (url.pathname === "/keys" ? json(key.jwks) : undefined),
		async ({ url }) =>
			url.pathname === "/token"
				? json({
						access_token: "oidc-fixture-token",
						token_type: "Bearer",
						id_token: await key.sign({
							iss: ISSUER,
							aud: "ditero",
							sub: "passwordless",
							email: "passwordless@example.test",
							email_verified: true,
							name: "Passwordless fixture",
							nonce,
							iat: nowSeconds(),
							exp: nowSeconds() + 300,
						}),
					})
				: undefined,
	]);
	app = await import("../../src/auth/auth.ts");
	({ pool } = await import("../../src/db/client.ts"));
	const guards = makeGuards([BASE], (headers) =>
		app.auth.api.getSession({ headers }),
	);
	const unlimited = async () => true;
	const mounted = new Elysia()
		.use(accountDeletionRoutes(pool, guards, app.requireActionProof))
		.use(
			personalAccessTokenRoutes(
				pool,
				guards,
				unlimited,
				app.requireActionProof,
			),
		)
		.use(calendarFeedRoutes(pool, guards, unlimited, app.requireActionProof))
		.use(
			nativeAuthRoutes({
				pool,
				guards,
				requireProof: app.requireActionProof,
				rateLimit: unlimited,
				sessions: {
					createSession: app.createNativeExchangeSession,
					deleteSession: async (token) =>
						(await app.auth.$context).internalAdapter.deleteSession(token),
				},
				signZeroToken: async () => {
					throw new Error("Unexpected token request");
				},
			}),
		);
	const { app: server } = await import("../../src/server/index.ts");
	routes = {
		handle: (request) =>
			[
				INVITE_PATH,
				MANAGED_PATH,
				ROLE_PATH,
				"/api/notifications/channel",
				"/api/notifications/channel/test",
				"/api/notifications/channel/delete",
			].includes(new URL(request.url).pathname)
				? server.handle(request)
				: mounted.handle(request),
	};
});

beforeEach(async () => {
	await resetAuthFixture(admin);
	await admin.query("truncate table native_auth_grant");
	await admin.query("delete from rate_bucket where key like 'auth:%'");
});

afterAll(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await pool?.end();
	await admin.end();
});

const post = (path: string, cookie: string, body: object) =>
	new Request(`${BASE}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE, cookie },
		body: JSON.stringify(body),
	});

const cookies = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((line) => line.split(";", 1)[0])
		.join("; ");

async function signIn(email: string) {
	const response = await app.handleAuthRequest(
		post("/api/auth/sign-in/email", "", { email, password: PASSWORD }),
	);
	expect(response.status, await response.clone().text()).toBe(200);
	return cookies(response);
}

async function userIdOf(email: string): Promise<string> {
	const { rows } = await admin.query('select id from "user" where email=$1', [
		email,
	]);
	return rows[0].id;
}

async function passwordAccount() {
	const email = `${randomUUID()}@proof.test`;
	const response = await app.handleAuthRequest(
		post("/api/auth/sign-up/email", "", {
			email,
			name: "Fixture",
			password: PASSWORD,
		}),
	);
	expect(response.status).toBe(200);
	return { email, userId: await userIdOf(email), cookie: await signIn(email) };
}

async function passwordlessSignIn() {
	const handler = { handler: app.handleAuthRequest };
	const started = await startOAuth(handler, "family");
	nonce = started.authorization.searchParams.get("nonce") ?? "";
	const outcome = await finishOAuth(handler, "family", started);
	expect(outcome.error).toBeNull();
	return [...outcome.jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

const confirm = (cookie: string, body: object) =>
	app.handleAuthRequest(post("/api/auth/confirm-sign-in-factor", cookie, body));

async function expectError(response: Response, status: number, code: string) {
	expect(response.status, await response.clone().text()).toBe(status);
	expect(await response.json()).toMatchObject({ code });
}

async function createGrant(verifier = randomBytes(32).toString("base64url")) {
	const response = await routes.handle(
		new Request(`${BASE}/api/native/grants`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				challenge: s256Challenge(verifier),
				deviceLabel: "Phone",
			}),
		}),
	);
	expect(response.status).toBe(200);
	return ((await response.json()) as { grantId: string }).grantId;
}

const approve = (cookie: string, grantId: string) =>
	routes.handle(post("/api/native/grants/approve", cookie, { grantId }));

async function sharedWorkspace(userId: string) {
	const id = randomUUID();
	await admin.query(
		"insert into workspace (id, name, kind, owner_id) values ($1, 'Shared', 'shared', $2)",
		[id, userId],
	);
	await admin.query(
		"insert into membership (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')",
		[randomUUID(), id, userId],
	);
	return id;
}

async function addMember(workspaceId: string, role: string, userId?: string) {
	const id = randomUUID();
	await admin.query(
		"insert into membership (id, workspace_id, user_id, role) values ($1, $2, $3, $4)",
		[id, workspaceId, userId ?? (await passwordAccount()).userId, role],
	);
	return id;
}

const roleOf = async (id: string) =>
	(await admin.query("select role from membership where id=$1", [id])).rows[0]
		?.role;

// `done` counts what the action leaves behind for the user.
type Prepared = { path: string; body: object; grantId?: string };
type Case = {
	action: string;
	refusal: string;
	ok: number;
	prepare(userId: string): Promise<Prepared>;
	done: string;
};
const cases: Case[] = [
	{
		action: "delete-account",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async () => ({
			path: "/api/account/delete",
			body: { acknowledgeKeyLoss: true },
		}),
		done: 'select id from "user" where id=$1 and deleted_at is not null',
	},
	{
		action: "create-access-token",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 201,
		prepare: async () => ({
			path: "/api/personal-access-tokens",
			body: { name: "Laptop" },
		}),
		done: "select id from personal_access_token where user_id=$1",
	},
	{
		action: "create-calendar-feed",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 201,
		prepare: async (userId) => {
			const listId = randomUUID();
			const inserted = await admin.query(
				`insert into list (id, title, owner_id, workspace_id, sort_key)
				 select $1, 'Calendar', $2, id, 'a0' from workspace
				 where owner_id=$2 and kind='personal'`,
				[listId, userId],
			);
			expect(inserted.rowCount).toBe(1);
			return { path: "/api/calendar-feeds", body: { name: "Phone", listId } };
		},
		done: "select id from calendar_feed where user_id=$1",
	},
	{
		action: "approve-device",
		refusal: "SIGN_IN_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async () => {
			const grantId = await createGrant();
			return {
				path: "/api/native/grants/approve",
				body: { grantId },
				grantId,
			};
		},
		done: "select id from native_auth_grant where approved_user_id=$1",
	},
	{
		action: "create-admin-invite",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async (userId) => ({
			path: INVITE_PATH,
			body: { workspaceId: await sharedWorkspace(userId), role: "admin" },
		}),
		done: "select id from invite where created_by=$1",
	},
	{
		action: "create-managed-account",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async (userId) => ({
			path: MANAGED_PATH,
			body: {
				workspaceId: await sharedWorkspace(userId),
				displayName: "Maya",
				password: "managed-123456",
			},
		}),
		// The account row itself, which sign-up writes before the guardian link.
		done: `select id from "user" where email like '%@managed.invalid' and id<>$1`,
	},
	{
		action: "change-notification-channel",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async () => ({
			path: "/api/notifications/channel",
			body: {
				kind: "ntfy",
				config: { serverUrl: "https://ntfy.example.test", topic: "alerts" },
			},
		}),
		done: "select id from notification_channel where user_id=$1",
	},
	{
		action: "raise-member-role",
		refusal: "PASSWORD_CONFIRMATION_REQUIRED",
		ok: 200,
		prepare: async (userId) => ({
			path: ROLE_PATH,
			body: {
				id: await addMember(await sharedWorkspace(userId), "member"),
				role: "admin",
			},
		}),
		done: `select m.id from membership m join workspace w on w.id=m.workspace_id
			where w.owner_id=$1 and w.kind='shared' and m.role='admin'`,
	},
];
const blockingCases = cases.filter(({ action }) => action !== "approve-device");

const doneCount = async ({ done }: Case, userId: string) =>
	(await admin.query(done, [userId])).rowCount;

async function confirmed(
	cookie: string,
	{ action }: Case,
	{ grantId }: Prepared,
	password: string | undefined = PASSWORD,
) {
	const response = await confirm(cookie, { action, password, grantId });
	expect(response.status, await response.clone().text()).toBe(200);
	const proof = cookies(response);
	expect(proof).toMatch(/ditero_factor_/);
	return { proof, cookie: `${cookie}; ${proof}`, response };
}

test.each(
	cases,
)("$action needs an unexpired proof from this session", async (item) => {
	const { email, userId, cookie } = await passwordAccount();
	const prepared = await item.prepare(userId);
	const act = (jar: string) =>
		routes.handle(post(prepared.path, jar, prepared.body));

	await expectError(await act(cookie), 403, item.refusal);
	const ready = await confirmed(cookie, item, prepared);
	expect(ready.response.headers.getSetCookie()[0]).toContain(
		`Path=${prepared.path};`,
	);
	await expectError(await act(`${cookie}; ${ready.proof}x`), 403, item.refusal);
	await expectError(
		await act(`${await signIn(email)}; ${ready.proof}`),
		403,
		item.refusal,
	);
	await admin.query(
		`update verification set expires_at=now()-interval '1 second' where ${PROOFS}`,
	);
	await expectError(await act(ready.cookie), 403, item.refusal);
	expect(await doneCount(item, userId)).toBe(0);

	const fresh = await confirmed(cookie, item, prepared);
	const response = await act(fresh.cookie);
	expect(response.status, await response.clone().text()).toBe(item.ok);
	expect(await doneCount(item, userId)).toBe(1);
});

test.each(cases)("$action refuses a proof for another action", async (item) => {
	const { userId, cookie } = await passwordAccount();
	const prepared = await item.prepare(userId);
	const other = await confirm(cookie, {
		action: "add-passkey",
		password: PASSWORD,
	});
	const renamed = cookies(other).replace("add-passkey", item.action);
	await expectError(
		await routes.handle(
			post(prepared.path, `${cookie}; ${renamed}`, prepared.body),
		),
		403,
		item.refusal,
	);
	expect(await doneCount(item, userId)).toBe(0);
});

test.each(
	cases.filter(({ action }) => /^(create|raise)-/.test(action)),
)("$action spends its proof", async (item) => {
	const { userId, cookie } = await passwordAccount();
	const prepared = await item.prepare(userId);
	const ready = await confirmed(cookie, item, prepared);
	const act = () =>
		routes.handle(post(prepared.path, ready.cookie, prepared.body));
	const results = await Promise.all([act(), act()]);
	expect(results.map(({ status }) => status).sort()).toEqual([item.ok, 403]);
	await expectError(await act(), 403, item.refusal);
	expect(await doneCount(item, userId)).toBe(1);
});

test.each(
	cases,
)("$action refuses a proof from before a password change", async (item) => {
	const { userId, cookie } = await passwordAccount();
	const other = await passwordAccount();
	const prepared = await item.prepare(userId);
	const ready = await confirmed(cookie, item, prepared);
	await admin.query(
		`update account set password=(select password from account
			where user_id=$2 and provider_id='credential')
		 where user_id=$1 and provider_id='credential'`,
		[userId, other.userId],
	);
	await expectError(
		await routes.handle(post(prepared.path, ready.cookie, prepared.body)),
		403,
		item.refusal,
	);
	expect(await doneCount(item, userId)).toBe(0);
});

test.each(
	cases,
)("$action accepts a recent sign-in from an account without a password", async (item) => {
	const stale = await passwordlessSignIn();
	const userId = await userIdOf("passwordless@example.test");
	await admin.query(
		`update verification set expires_at=now()-interval '1 second' where ${PROOFS}`,
	);
	const prepared = await item.prepare(userId);
	const { grantId } = prepared;
	const act = (jar: string) =>
		routes.handle(post(prepared.path, jar, prepared.body));
	await expectError(await act(stale), 403, "SIGN_IN_CONFIRMATION_REQUIRED");
	await expectError(
		await confirm(stale, { action: item.action, grantId }),
		403,
		"SESSION_NOT_FRESH",
	);
	expect(await doneCount(item, userId)).toBe(0);

	const recent = await passwordlessSignIn();
	await expectError(await act(recent), 403, "SIGN_IN_CONFIRMATION_REQUIRED");
	const response = await confirm(recent, { action: item.action, grantId });
	expect(response.status, await response.clone().text()).toBe(200);
	const allowed = await act(`${recent}; ${cookies(response)}`);
	expect(allowed.status, await allowed.clone().text()).toBe(item.ok);
	expect(await doneCount(item, userId)).toBe(1);
});

test.each(
	blockingCases.flatMap((item) => [
		{
			...item,
			change: "session revocation",
			sql: "delete from session where user_id=$1",
			status: 401,
		},
		{
			...item,
			change: "proof removal",
			sql: `delete from verification where ${PROOFS} and starts_with(value, $1 || ':')`,
			status: 403,
		},
	]),
)("$action waits for a concurrent $change and then refuses", async (item) => {
	const { userId, cookie } = await passwordAccount();
	const prepared = await item.prepare(userId);
	const ready = await confirmed(cookie, item, prepared);
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		// The lock a password change and a session revocation take first.
		await blocker.query('select id from "user" where id=$1 for no key update', [
			userId,
		]);
		pending = routes.handle(post(prepared.path, ready.cookie, prepared.body));
		await expect
			.poll(async () => (await queriesBlockedBy(admin, pid)).length, {
				timeout: 5000,
			})
			.toBe(1);
		await blocker.query(item.sql, [userId]);
		await blocker.query("commit");
		expect((await pending).status).toBe(item.status);
		expect(await doneCount(item, userId)).toBe(0);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
});

// Sign-up checks the registration policy on a second connection of its own.
test.each(
	cases.filter(({ action }) => action !== "create-managed-account"),
)("$action completes with one database connection", async (item) => {
	const { userId, cookie } = await passwordAccount();
	const prepared = await item.prepare(userId);
	const ready = await confirmed(cookie, item, prepared);
	// Idle connections from earlier tests would hide a second checkout.
	const open = await Promise.all(
		Array.from({ length: pool.totalCount }, () => pool.connect()),
	);
	for (const client of open) client.release(true);
	expect(pool.totalCount).toBe(0);
	const { max } = pool.options;
	pool.options.max = 1;
	try {
		const response = await routes.handle(
			post(prepared.path, ready.cookie, prepared.body),
		);
		expect(response.status, await response.clone().text()).toBe(item.ok);
	} finally {
		pool.options.max = max;
	}
});

test("a refused deletion keeps the proof for the next attempt", async () => {
	const { userId, cookie } = await passwordAccount();
	const [item] = cases;
	const prepared = await item.prepare(userId);
	const ready = await confirmed(cookie, item, prepared);
	const workspaceId = await sharedWorkspace(userId);
	const act = () =>
		routes.handle(post(prepared.path, ready.cookie, prepared.body));
	await expectError(await act(), 409, "ownership-transfer-required");
	await admin.query("delete from membership where workspace_id=$1", [
		workspaceId,
	]);
	await admin.query("delete from workspace where id=$1", [workspaceId]);
	expect((await act()).status).toBe(200);
});

const invites = async (userId: string) =>
	(
		await admin.query(
			"select role, attach_task_id from invite where created_by=$1",
			[userId],
		)
	).rows;

test.each([
	"owner",
	"admin",
])("an unconfirmed %s invite leaves the invite budget alone", async (role) => {
	const { userId, cookie } = await passwordAccount();
	const workspaceId = await sharedWorkspace(userId);
	await expectError(
		await routes.handle(post(INVITE_PATH, cookie, { workspaceId, role })),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
	expect(await invites(userId)).toEqual([]);
	const budget = await admin.query("select 1 from rate_bucket where key=$1", [
		`invite-create:${userId}`,
	]);
	expect(budget.rowCount).toBe(0);
});

test.each([
	"member",
	"viewer",
])("a %s invite needs no confirmation", async (role) => {
	const { userId, cookie } = await passwordAccount();
	const workspaceId = await sharedWorkspace(userId);
	const response = await routes.handle(
		post(INVITE_PATH, cookie, { workspaceId, role }),
	);
	expect(response.status, await response.clone().text()).toBe(200);
	expect(await invites(userId)).toEqual([{ role, attach_task_id: null }]);
});

test("an admin invite for a task spends its proof only when it is created", async () => {
	const { userId, cookie } = await passwordAccount();
	const workspaceId = await sharedWorkspace(userId);
	const listId = randomUUID();
	const taskId = randomUUID();
	await admin.query(
		"insert into list (id, title, owner_id, workspace_id, sort_key) values ($1, 'List', $2, $3, 'a0')",
		[listId, userId, workspaceId],
	);
	await admin.query(
		"insert into task (id, list_id, title, sort_key) values ($1, $2, 'Task', 'a0')",
		[taskId, listId],
	);
	const response = await confirm(cookie, {
		action: "create-admin-invite",
		password: PASSWORD,
	});
	const jar = `${cookie}; ${cookies(response)}`;
	const create = (email: string, attachKind = "assign") =>
		routes.handle(
			post(INVITE_PATH, jar, {
				workspaceId,
				role: "admin",
				email,
				attachTaskId: taskId,
				attachKind,
			}),
		);
	expect((await create("not an address")).status).toBe(400);
	expect((await create("guest@example.test")).status).toBe(200);
	await expectError(
		await create("guest@example.test", "mention"),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
	expect(await invites(userId)).toEqual([
		{ role: "admin", attach_task_id: taskId },
	]);
});

const raiseProof = async (cookie: string) => {
	const response = await confirm(cookie, {
		action: "raise-member-role",
		password: PASSWORD,
	});
	return `${cookie}; ${cookies(response)}`;
};

test.each([
	{ caller: "member", target: "viewer", role: "admin", status: 403 },
	{ caller: "viewer", target: "member", role: "admin", status: 403 },
	{ caller: "outsider", target: "member", role: "admin", status: 403 },
	{ caller: "admin", target: "member", role: "owner", status: 403 },
	{ caller: "admin", target: "owner", role: "admin", status: 403 },
	{ caller: "admin", target: "self", role: "owner", status: 403 },
	{ caller: "admin", target: "self", role: "admin", status: 403 },
	{ caller: "admin", target: "viewer", role: "member", status: 400 },
	{ caller: "admin", target: "viewer", role: "admin", status: 200 },
	{ caller: "owner", target: "viewer", role: "owner", status: 200 },
	{ caller: "owner", target: "admin", role: "owner", status: 200 },
])("a confirmed $caller making the $target $role gets $status", async (item) => {
	const workspaceId = await sharedWorkspace((await passwordAccount()).userId);
	const { userId, cookie } = await passwordAccount();
	const self =
		item.caller === "outsider"
			? ""
			: await addMember(workspaceId, item.caller, userId);
	const id =
		item.target === "self" ? self : await addMember(workspaceId, item.target);
	const before = await roleOf(id);
	const jar = await raiseProof(cookie);
	const act = () =>
		routes.handle(post(ROLE_PATH, jar, { id, role: item.role }));
	expect((await act()).status).toBe(item.status);
	expect(await roleOf(id)).toBe(item.status === 200 ? item.role : before);
	const proofs = await admin.query(
		`select 1 from verification where starts_with(value, $1 || ':')
			and identifier like '%:raise-member-role:%'`,
		[userId],
	);
	expect(proofs.rowCount).toBe(item.status === 200 ? 0 : 1);
});

test.each([
	["its own confirmation", 2, [200, 200]],
	["one confirmation for both", 1, [200, 403]],
] as const)("two owners made at the same time with %s", async (_, proofs, expected) => {
	const { email, userId, cookie } = await passwordAccount();
	const workspaceId = await sharedWorkspace(userId);
	// Sorted before the caller, a new owner changes which owner the other request
	// has to lock.
	const seats = [];
	for (const n of [1, 2]) {
		const early = `!${n}-${randomUUID()}`;
		await admin.query(
			'insert into "user" (id, name, email, email_verified) values ($1, $1, $2, true)',
			[early, `${n}-${randomUUID()}@proof.test`],
		);
		seats.push(await addMember(workspaceId, "member", early));
	}
	const jars = [await raiseProof(cookie)];
	// A session holds one confirmation for an action.
	jars.push(proofs === 2 ? await raiseProof(await signIn(email)) : jars[0]);
	const blocker = await admin.connect();
	let pending: Promise<Response>[] = [];
	try {
		await blocker.query("begin");
		await blocker.query('select id from "user" where id=$1 for update', [
			userId,
		]);
		pending = seats.map((id, i) =>
			routes.handle(post(ROLE_PATH, jars[i], { id, role: "owner" })),
		);
		// Both have looked up the owners and wait for the caller's row.
		await expect
			.poll(
				async () =>
					(
						await admin.query(
							`select 1 from pg_stat_activity where datname=current_database()
								and wait_event_type='Lock' and query like '%from "user" where id=$1 for update%'`,
						)
					).rowCount,
				{ timeout: 5000 },
			)
			.toBe(2);
		await blocker.query("commit");
		const responses = await Promise.all(pending);
		expect(responses.map(({ status }) => status).sort()).toEqual(expected);
		const roles = await Promise.all(seats.map(roleOf));
		expect(roles.filter((role) => role === "owner")).toHaveLength(proofs);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await Promise.allSettled(pending);
	}
});

test("a confirmed raise keeps the last owner, personal and reserved workspaces as they are", async () => {
	const { userId, cookie } = await passwordAccount();
	await sharedWorkspace(userId);
	const { rows } = await admin.query(
		`select m.id, w.kind from membership m join workspace w on w.id=m.workspace_id
			where m.user_id=$1`,
		[userId],
	);
	const seat = (kind: string) => rows.find((row) => row.kind === kind).id;
	const personal = (
		await admin.query(
			"select id from workspace where owner_id=$1 and kind='personal'",
			[userId],
		)
	).rows[0].id;
	const jar = await raiseProof(cookie);
	const act = async (id: string) => {
		const response = await routes.handle(
			post(ROLE_PATH, jar, { id, role: "admin" }),
		);
		return [response.status, await response.text()];
	};
	expect(await act(seat("shared"))).toEqual([
		409,
		"cannot demote the last owner",
	]);
	const fixed = [409, "personal workspace membership is fixed"];
	expect(await act(seat("personal"))).toEqual(fixed);
	expect(await act(await addMember(personal, "member"))).toEqual(fixed);
	expect((await act(`${PRIVATE_ID_PREFIX}member`))[0]).toBe(403);
	expect((await act("missing"))[0]).toBe(404);
	expect(await roleOf(seat("shared"))).toBe("owner");
});

test("a managed account password over the limit keeps the proof", async () => {
	const { userId, cookie } = await passwordAccount();
	const workspaceId = await sharedWorkspace(userId);
	const response = await confirm(cookie, {
		action: "create-managed-account",
		password: PASSWORD,
	});
	const create = (password: string) =>
		routes.handle(
			post(MANAGED_PATH, `${cookie}; ${cookies(response)}`, {
				workspaceId,
				displayName: "Maya",
				password,
			}),
		);
	expect((await create("x".repeat(129))).status).toBe(400);
	expect((await create("x".repeat(128))).status).toBe(200);
});

test("a sign-in completed for a device request approves it without the password", async () => {
	const { email, cookie: earlier } = await passwordAccount();
	const verifier = randomBytes(32).toString("base64url");
	const grantId = await createGrant(verifier);
	const body = { action: "approve-device", grantId };
	// This sign-in is recent, but predates the request.
	await expectError(
		await confirm(earlier, body),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);

	const cookie = await signIn(email);
	await expectError(
		await confirm(
			cookie
				.split("; ")
				.filter((entry) => !entry.includes("ditero_factor_"))
				.join("; "),
			body,
		),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
	await expectError(
		await confirm(cookie, { action: "create-access-token" }),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
	const response = await confirm(cookie, body);
	expect(response.status, await response.clone().text()).toBe(200);
	expect(
		(await approve(`${cookie}; ${cookies(response)}`, grantId)).status,
	).toBe(200);
	const exchanged = await routes.handle(
		new Request(`${BASE}/api/native/grants/exchange`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ grantId, verifier }),
		}),
	);
	expect(exchanged.status).toBe(200);
	// Once used, the sign-in cannot confirm the same request again.
	await expectError(
		await confirm(cookie, body),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
});

test("a device confirmation belongs to one request", async () => {
	const { cookie } = await passwordAccount();
	const first = await createGrant();
	const second = await createGrant();
	const response = await confirm(cookie, {
		action: "approve-device",
		password: PASSWORD,
		grantId: first,
	});
	const jar = `${cookie}; ${cookies(response)}`;
	await expectError(
		await approve(jar, second),
		403,
		"SIGN_IN_CONFIRMATION_REQUIRED",
	);
	expect((await approve(jar, first)).status).toBe(200);
});

test.each([
	{ action: "approve-device" },
	{ action: "approve-device", grantId: "short" },
	{ action: "create-access-token", grantId: "A".repeat(43) },
])("refuses a malformed confirmation %j", async (body) => {
	const { cookie } = await passwordAccount();
	expect((await confirm(cookie, { ...body, password: PASSWORD })).status).toBe(
		400,
	);
});

test("channel changes spend proof once, while unchanged saves and tests need none", async () => {
	const { cookie } = await passwordAccount();
	const path = "/api/notifications/channel";
	const config = { serverUrl: "https://ntfy.example.test", topic: "alerts" };
	const act = (jar: string, topic: string, endpoint = path) =>
		routes.handle(
			post(endpoint, jar, {
				kind: "ntfy",
				config: { ...config, topic },
			}),
		);
	await expectError(
		await act(cookie, "alerts", `${path}/test`),
		403,
		"PASSWORD_CONFIRMATION_REQUIRED",
	);
	const proof = await confirm(cookie, {
		action: "change-notification-channel",
		password: PASSWORD,
	});
	const jar = `${cookie}; ${cookies(proof)}`;
	expect((await act(jar, "alerts")).status).toBe(200);
	expect((await act(cookie, "alerts")).status).toBe(200);
	expect(
		(await routes.handle(post(path, cookie, { kind: "ntfy", enabled: false })))
			.status,
	).toBe(200);
	expect(
		(await routes.handle(post(path, cookie, { kind: "ntfy", enabled: true })))
			.status,
	).toBe(200);
	const results = await Promise.all([act(jar, "first"), act(jar, "second")]);
	expect(results.map((r) => r.status)).toEqual([403, 403]);
	const next = await confirm(cookie, {
		action: "change-notification-channel",
		password: PASSWORD,
	});
	const nextJar = `${cookie}; ${cookies(next)}`;
	const concurrent = await Promise.all([
		act(nextJar, "first"),
		act(nextJar, "second"),
	]);
	expect(concurrent.map((r) => r.status).sort()).toEqual([200, 403]);
});

test("a failed channel write rolls back its confirmation", async () => {
	const { cookie } = await passwordAccount();
	const proof = await confirm(cookie, {
		action: "change-notification-channel",
		password: PASSWORD,
	});
	const jar = `${cookie}; ${cookies(proof)}`;
	const act = () =>
		routes.handle(
			post("/api/notifications/channel", jar, {
				kind: "ntfy",
				config: { serverUrl: "https://ntfy.example.test", topic: "rollback" },
			}),
		);
	await admin.query(`create function channel_test_failure() returns trigger language plpgsql as $$
		begin raise exception 'test failure'; end $$`);
	await admin.query(`create trigger channel_test_failure before insert on notification_channel
		for each row execute function channel_test_failure()`);
	try {
		expect((await act()).status).toBe(500);
	} finally {
		await admin.query(
			"drop trigger channel_test_failure on notification_channel",
		);
		await admin.query("drop function channel_test_failure()");
	}
	expect((await act()).status).toBe(200);
});

test("deleting a channel waits for the owner lock", async () => {
	const { userId, cookie } = await passwordAccount();
	const proof = await confirm(cookie, {
		action: "change-notification-channel",
		password: PASSWORD,
	});
	const path = "/api/notifications/channel";
	const created = await routes.handle(
		post(path, `${cookie}; ${cookies(proof)}`, {
			kind: "ntfy",
			config: { serverUrl: "https://ntfy.example.test", topic: "lock" },
		}),
	);
	expect(created.status).toBe(200);
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		await blocker.query('select id from "user" where id=$1 for no key update', [
			userId,
		]);
		pending = routes.handle(post(`${path}/delete`, cookie, { kind: "ntfy" }));
		await expect
			.poll(async () => (await queriesBlockedBy(admin, pid)).length, {
				timeout: 5000,
			})
			.toBe(1);
		await blocker.query("commit");
		expect((await pending).status).toBe(200);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
}, 12000);

test("a save compares the configuration after taking the owner lock", async () => {
	const { userId, cookie } = await passwordAccount();
	const proof = await confirm(cookie, {
		action: "change-notification-channel",
		password: PASSWORD,
	});
	const path = "/api/notifications/channel";
	const config = { serverUrl: "https://ntfy.example.test", topic: "old" };
	const body = { kind: "ntfy", config };
	expect(
		(await routes.handle(post(path, `${cookie}; ${cookies(proof)}`, body)))
			.status,
	).toBe(200);
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		await blocker.query('select id from "user" where id=$1 for no key update', [
			userId,
		]);
		pending = routes.handle(post(path, cookie, body));
		await expect
			.poll(async () => (await queriesBlockedBy(admin, pid)).length, {
				timeout: 5000,
			})
			.toBe(1);
		await blocker.query(
			"update notification_channel set config=$2::jsonb where user_id=$1 and kind='ntfy'",
			[userId, JSON.stringify({ ...config, topic: "new" })],
		);
		await blocker.query("commit");
		await expectError(await pending, 403, "PASSWORD_CONFIRMATION_REQUIRED");
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
}, 12000);
