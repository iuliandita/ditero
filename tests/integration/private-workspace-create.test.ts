import { randomBytes, randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { Elysia } from "elysia";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { auth, createNativeExchangeSession } from "../../src/auth/auth.ts";
import { withLiveUserContext } from "../../src/db/user-context.ts";
import { deriveTextKey, sealText } from "../../src/domain/e2e/text.ts";
import { commitWdk } from "../../src/domain/e2e/wdk-commitment.ts";
import { E2E_ACCOUNT_HEADER } from "../../src/domain/e2e/wire.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import { accountDeletionRoutes } from "../../src/server/account-deletion.ts";
import { enforceRequestBodyLimit } from "../../src/server/body-limit.ts";
import { rotateIdentity } from "../../src/server/e2e/identity-rotation.ts";
import { e2eRoutes } from "../../src/server/e2e/routes.ts";
import { makeGuards } from "../../src/server/guards.ts";
import { s256Challenge } from "../../src/server/native-auth/contracts.ts";
import { nativeE2ERoutes } from "../../src/server/native-auth/e2e-routes.ts";
import { lookupNativeSession } from "../../src/server/native-auth/session.ts";
import { NativeGrantStore } from "../../src/server/native-auth/store.ts";
import { handleServerError } from "../../src/server/server-error.ts";
import { acceptProof } from "../support/action-proof.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const databaseURL = process.env.DATABASE_URL;
if (
	!databaseURL ||
	process.env.NODE_ENV !== "test" ||
	new URL(databaseURL).pathname !== "/ditero_e2e"
)
	throw new Error("Explicit integration database required");

const admin = new Pool({ connectionString: databaseURL });
const role = `private_create_${randomUUID().replaceAll("-", "")}`;
const applicationName = "private-workspace-create-test";
const runtime = new Pool({
	connectionString: databaseURL,
	options: `-c role=${role} -c statement_timeout=7000`,
	application_name: applicationName,
});
const origin = new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3000")
	.origin;
const path = "/api/e2e/private-workspaces";
const keysPath = `${path}/keys`;
const rotatePath = "/api/e2e/identity/rotate";
const deletePath = "/api/account/delete";
const oldPublicKey = Buffer.alloc(32, 1).toString("base64url");
const nextPublicKey = Buffer.alloc(32, 2).toString("base64url");
const conflict = { code: "conflict" };
const previousE2E = process.env.DITERO_E2E_ENABLED;
let create = true;
const guards = makeGuards([origin], (headers) =>
	auth.api.getSession({ headers }),
);
const app = new Elysia()
	.onRequest(enforceRequestBodyLimit)
	.use(e2eRoutes(runtime, guards, "/api/e2e", () => ({ open: true, create })))
	.use(accountDeletionRoutes(runtime, guards, acceptProof))
	.use(nativeE2ERoutes({ pool: runtime, rateLimit: async () => true }));
type Actor = Awaited<ReturnType<typeof actor>>;
let alice: Actor;

beforeAll(async () => {
	await admin.query(
		`create role "${role}" nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
	);
	await admin.query(`grant usage on schema public to "${role}"`);
	await admin.query(
		`grant select, insert, update, delete on all tables in schema public to "${role}"`,
	);
	await admin.query(
		`revoke update on membership_key, key_grant_request from "${role}"`,
	);
	await admin.query(
		`grant update (enc, ciphertext, recipient_public_key) on membership_key to "${role}"`,
	);
	await admin.query(
		`grant update (state, granted_at, failure_reason) on key_grant_request to "${role}"`,
	);
	expect(
		(
			await runtime.query(
				`select current_user as role, rolsuper, rolbypassrls,
		 row_security_active('membership_key') as grant_rls,
		 row_security_active('workspace_key') as key_rls,
		 row_security_active('workspace_access_scope') as scope_rls
		 from pg_roles where rolname = current_user`,
			)
		).rows,
	).toEqual([
		{
			role,
			rolsuper: false,
			rolbypassrls: false,
			grant_rls: true,
			key_rls: true,
			scope_rls: true,
		},
	]);
	process.env.DITERO_E2E_ENABLED = "true";
});

beforeEach(async () => {
	await resetAuthFixture(admin);
	create = true;
	alice = await actor();
});

afterAll(async () => {
	if (previousE2E === undefined) delete process.env.DITERO_E2E_ENABLED;
	else process.env.DITERO_E2E_ENABLED = previousE2E;
	await runtime.end();
	try {
		await resetAuthFixture(admin);
		await admin.query(`drop owned by "${role}"`);
		await admin.query(`drop role "${role}"`);
	} finally {
		await admin.end();
	}
});

async function cookieFor(token: string) {
	const context = await auth.$context;
	const signature = await makeSignature(token, context.secret);
	return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
}

async function actor(publicKey = oldPublicKey) {
	const userId = randomUUID();
	await admin.query(
		`insert into "user" (id, name, email) values ($1, 'Workspace test', $1 || '@example.test')`,
		[userId],
	);
	const session = await createNativeExchangeSession(userId);
	await admin.query(
		`with identity as (
		 insert into user_key (id, user_id, public_key, state) values ($1, $2, $3, 'ready')
		 returning id, user_id)
		 insert into user_key_secret (user_key_id, user_id, passphrase_wrapped,
		 recovery_wrapped, passphrase_salt, recovery_salt, format_version)
		 select id, user_id, 'passphrase-wrap', 'recovery-wrap', 'passphrase-salt', 'recovery-salt', 1 from identity`,
		[randomUUID(), userId, publicKey],
	);
	return { ...session, cookie: await cookieFor(session.token) };
}

async function material(publicKey = oldPublicKey) {
	const workspaceId = newPrivateId();
	const wdk = randomBytes(32);
	const textKey = await deriveTextKey(wdk, workspaceId, 1);
	return {
		workspaceId,
		name: await sealText(
			"Workspace test",
			textKey,
			"workspace.name",
			workspaceId,
		),
		keyVersion: 1,
		recipientPublicKey: publicKey,
		commitment: await commitWdk(wdk, workspaceId, 1),
		enc: Buffer.alloc(32, 3).toString("base64url"),
		ciphertext: Buffer.alloc(48, 4).toString("base64url"),
	};
}

const rotation = {
	publicKey: nextPublicKey,
	previousPublicKey: oldPublicKey,
	passphraseWrapped: "rotated-passphrase",
	recoveryWrapped: "rotated-recovery",
	passphraseSalt: "rotated-passphrase-salt",
	recoverySalt: "rotated-recovery-salt",
	formatVersion: 1,
	rewraps: [],
};

function request(
	pathname: string,
	subject: Actor,
	body?: BodyInit,
	overrides: Record<string, string | null> = {},
) {
	const headers = new Headers({
		cookie: subject.cookie,
		[E2E_ACCOUNT_HEADER]: subject.userId,
		...(body === undefined
			? {}
			: { origin, "content-type": "application/json" }),
	});
	for (const [name, value] of Object.entries(overrides)) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	return new Request(`${origin}${pathname}`, {
		method: body === undefined ? "GET" : "POST",
		headers,
		body,
	});
}

const post = (body: unknown, subject = alice) =>
	app.handle(request(path, subject, JSON.stringify(body)));
const get = (subject = alice) => app.handle(request(keysPath, subject));

async function result(response: Response, status: number) {
	expect(response.headers.get("cache-control")).toBe("no-store");
	const body = await response.text();
	expect(response.status, body).toBe(status);
	return JSON.parse(body);
}

const inserts = [
	"workspace",
	"membership",
	"workspace_key",
	"membership_key",
] as const;
async function counts(workspaceId: string) {
	const { rows } = await admin.query(
		`select
		 (select count(*)::int from workspace where id = $1) as workspace,
		 (select count(*)::int from membership where workspace_id = $1) as membership,
		 (select count(*)::int from workspace_access_scope where workspace_id = $1) as scope,
		 (select count(*)::int from workspace_key where workspace_id = $1) as workspace_key,
		 (select count(*)::int from membership_key where workspace_id = $1) as membership_key`,
		[workspaceId],
	);
	return rows[0];
}
const graph = (count: number) => ({
	workspace: count,
	membership: count,
	scope: count,
	workspace_key: count,
	membership_key: count,
});

async function waitForWaiter(
	blockerPid: number,
	statement: string,
): Promise<number> {
	const deadline = performance.now() + 4000;
	while (performance.now() < deadline) {
		const { rows } = await admin.query<{ pid: number }>(
			`select pid from pg_stat_activity where application_name = $1
			 and $2::int = any(pg_blocking_pids(pid)) and strpos(query, $3) > 0`,
			[applicationName, blockerPid, statement],
		);
		if (rows[0]) return rows[0].pid;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Request did not wait for ${statement}`);
}

async function withBlocker(
	run: (client: PoolClient, pid: number) => Promise<void>,
) {
	const client = await admin.connect();
	try {
		await client.query("begin");
		const { rows } = await client.query<{ pid: number }>(
			"select pg_backend_pid() as pid",
		);
		await run(client, rows[0].pid);
	} finally {
		await client.query("rollback");
		client.release();
	}
}

const workspaceLock = (client: PoolClient, workspaceId: string) =>
	client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
		`ditero:workspace-create:v1:${workspaceId}`,
	]);
const accountQuery = 'from "user" where id = $1';

test.each([
	"exact",
	"conflicting",
] as const)("serializes concurrent %s requests", async (kind) => {
	const input = await material();
	const altered = { ...input, enc: Buffer.alloc(32, 5).toString("base64url") };
	await withBlocker(async (client, pid) => {
		await workspaceLock(client, input.workspaceId);
		const first = post(input);
		let second: Promise<Response> | undefined;
		try {
			const firstPid = await waitForWaiter(pid, "pg_advisory_xact_lock");
			second = post(kind === "exact" ? input : altered);
			await waitForWaiter(firstPid, accountQuery);
			await client.query("commit");
			const created = await result(await first, 201);
			const replay = await result(await second, kind === "exact" ? 200 : 409);
			expect(replay).toEqual(kind === "exact" ? created : conflict);
		} finally {
			await client.query("rollback");
			await Promise.allSettled([first, second]);
		}
	});
	expect(await counts(input.workspaceId)).toEqual(graph(1));
});

test("replays after a lost reply, identity rewrap and creation pause, and only lists the caller's keys", async () => {
	const input = await material();
	const bob = await actor();
	const bobInput = await material();
	const lost = await post(input);
	expect(lost.status).toBe(201);
	expect(lost.headers.get("cache-control")).toBe("no-store");
	await lost.body?.cancel();
	const theirResult = await result(await post(bobInput, bob), 201);
	const {
		rows: [stored],
	} = await admin.query(
		"select id from membership_key where workspace_id = $1 and user_id = $2",
		[input.workspaceId, alice.userId],
	);
	create = false;
	const rewrap = await app.handle(
		request(
			"/api/e2e/rewrap",
			alice,
			JSON.stringify({
				passphrase: {
					previousWrapped: "passphrase-wrap",
					wrapped: "new-passphrase-wrap",
					salt: "new-passphrase-salt",
				},
				formatVersion: 1,
			}),
		),
	);
	expect(rewrap.status).toBe(200);
	expect(await rewrap.json()).toEqual({ formatVersion: 1 });
	const replay = await result(await post(input), 200);
	expect(replay).toEqual({
		workspaceId: input.workspaceId,
		wrap: {
			membershipKeyId: stored.id,
			workspaceId: input.workspaceId,
			keyVersion: 1,
			enc: input.enc,
			ciphertext: input.ciphertext,
			recipientPublicKey: input.recipientPublicKey,
			commitment: input.commitment,
			active: true,
			requestId: null,
		},
	});
	expect(await result(await get(), 200)).toEqual([replay.wrap]);
	expect(await result(await get(bob), 200)).toEqual([theirResult.wrap]);
	expect(await result(await post(input, bob), 409)).toEqual(conflict);
	const uncreated = await material();
	expect(await result(await post(uncreated), 409)).toEqual(conflict);
	expect(await counts(uncreated.workspaceId)).toEqual(graph(0));
	expect(await counts(input.workspaceId)).toEqual(graph(1));
});

test.each([
	"name",
	"commitment",
	"enc",
	"ciphertext",
] as const)("conflicts on a changed %s without rewriting the stored wrap", async (field) => {
	const input = await material();
	const other = await material();
	const altered = { ...input, [field]: other[field] };
	if (field === "enc") altered.enc = Buffer.alloc(32, 8).toString("base64url");
	if (field === "ciphertext")
		altered.ciphertext = Buffer.alloc(48, 8).toString("base64url");
	const original = await result(await post(input), 201);
	expect(await result(await post(altered), 409)).toEqual(conflict);
	expect(await result(await post(input), 200)).toEqual(original);
});

async function storedWorkspace(workspaceId: string) {
	const { rows } = await admin.query(
		`select
		 (select to_jsonb(w) from workspace w where w.id = $1) as workspace,
		 (select jsonb_agg(m order by m.id) from membership m where m.workspace_id = $1) as membership,
		 (select jsonb_agg(s order by s.id) from workspace_access_scope s where s.workspace_id = $1) as scope,
		 (select jsonb_agg(wk order by wk.id) from workspace_key wk where wk.workspace_id = $1) as workspace_key,
		 (select jsonb_agg(mk order by mk.id) from membership_key mk where mk.workspace_id = $1) as membership_key`,
		[workspaceId],
	);
	return rows[0];
}

test.each([
	{
		state: "rotation required",
		sql: "update workspace set rotation_required = true where id = $1",
	},
	{
		state: "retired key",
		sql: "update workspace_key set retired_at = now() where workspace_id = $1",
	},
	{
		state: "inactive key",
		sql: "update workspace_key set active = false where workspace_id = $1",
	},
	{
		state: "foreign minter",
		sql: "update workspace_key set minted_by = $2 where workspace_id = $1",
		otherActor: true,
	},
	{
		state: "foreign grantor",
		sql: `with original as (delete from membership_key where workspace_id = $1 returning *)
		 insert into membership_key (id, membership_id, user_id, workspace_id, key_version,
		 enc, ciphertext, recipient_public_key, granted_by, created_at)
		 select id, membership_id, user_id, workspace_id, key_version,
		 enc, ciphertext, recipient_public_key, $2, created_at from original`,
		otherActor: true,
	},
	{
		state: "another active version",
		sql: `insert into workspace_key (id, workspace_id, version, commitment, minted_by)
		 select id || '-next', workspace_id, 2, commitment, minted_by
		 from workspace_key where workspace_id = $1`,
	},
])("conflicts on replay with $state and leaves the rows unchanged", async ({
	sql,
	otherActor,
}) => {
	const input = await material();
	const original = await result(await post(input), 201);
	expect(await result(await post(input), 200)).toEqual(original);
	const params = [input.workspaceId];
	if (otherActor) params.push((await actor()).userId);
	expect((await admin.query(sql, params)).rowCount).toBe(1);
	const stale = await storedWorkspace(input.workspaceId);
	expect(await result(await post(input), 409)).toEqual(conflict);
	expect(await storedWorkspace(input.workspaceId)).toEqual(stale);
});

test("refuses partially stored workspaces without completing them", async () => {
	const input = await material();
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ($1, $2, $3, 'shared')",
		[input.workspaceId, input.name, alice.userId],
	);
	expect(await result(await post(input), 409)).toEqual(conflict);
	expect(await result(await get(), 200)).toEqual([]);
	expect(await counts(input.workspaceId)).toEqual({
		...graph(0),
		workspace: 1,
	});
});

test.each(
	inserts,
)("an injected failure after the %s insert rolls the entire graph back", async (table) => {
	const input = await material();
	await admin.query(`create function private_create_test_failure() returns trigger language plpgsql as $$
	 begin raise exception 'private create failure sentinel'; end $$`);
	try {
		await admin.query(`create trigger private_create_test_failure after insert on ${table}
		 for each row execute function private_create_test_failure()`);
		const failure = await result(await post(input), 500);
		expect(failure).toEqual({
			code: "internal-error",
			message: "An unexpected error occurred",
			correlationId: expect.any(String),
		});
		expect(await counts(input.workspaceId)).toEqual(graph(0));
	} finally {
		await admin.query(
			`drop trigger if exists private_create_test_failure on ${table}`,
		);
		await admin.query("drop function private_create_test_failure()");
	}
	await result(await post(input), 201);
	expect(await counts(input.workspaceId)).toEqual(graph(1));
});

test("a missing access projection after insertion aborts all writes", async () => {
	const input = await material();
	await admin.query(
		"alter table membership disable trigger membership_workspace_access_scope",
	);
	try {
		const response = await post(input);
		expect(await counts(input.workspaceId)).toEqual(graph(0));
		expect(await result(response, 409)).toEqual(conflict);
	} finally {
		await admin.query(
			"alter table membership enable trigger membership_workspace_access_scope",
		);
	}
	await result(await post(input), 201);
});

test("identity rotation first makes the original recipient stale", async () => {
	const input = await material();
	let pending: Promise<Response> | undefined;
	await withLiveUserContext(runtime, alice.userId, async (client) => {
		expect(await rotateIdentity(client, alice.userId, rotation)).toMatchObject({
			ok: true,
			publicKey: nextPublicKey,
		});
		const { rows } = await client.query<{ pid: number }>(
			"select pg_backend_pid() as pid",
		);
		pending = post(input);
		await waitForWaiter(rows[0].pid, accountQuery);
	});
	if (!pending) throw new Error("Creation did not start");
	expect(await result(await pending, 409)).toEqual(conflict);
	expect(await counts(input.workspaceId)).toEqual(graph(0));
	await result(
		await post({ ...input, recipientPublicKey: nextPublicKey }),
		201,
	);
});

test.each([
	{
		action: "identity rotation",
		pathname: rotatePath,
		body: rotation,
		query: accountQuery,
		code: "private-workspace-present",
	},
	{
		action: "account deletion",
		pathname: deletePath,
		body: { acknowledgeKeyLoss: true },
		query: 'from "user"\n',
		code: "account-scope-changed",
	},
])("creation first forces $action to see the committed workspace", async ({
	pathname,
	body,
	query,
	code,
}) => {
	const input = await material();
	await withBlocker(async (client, pid) => {
		await workspaceLock(client, input.workspaceId);
		const pending = post(input);
		let action: Promise<Response> | undefined;
		try {
			const creatorPid = await waitForWaiter(pid, "pg_advisory_xact_lock");
			action = app.handle(request(pathname, alice, JSON.stringify(body)));
			await waitForWaiter(creatorPid, query);
			await client.query("commit");
			await result(await pending, 201);
			const response = await action;
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ code });
		} finally {
			await client.query("rollback");
			await Promise.allSettled([pending, action]);
		}
	});
	expect(await counts(input.workspaceId)).toEqual(graph(1));
});

test("account deletion first makes the queued creation unauthorized", async () => {
	const input = await material();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const deletionApp = accountDeletionRoutes(runtime, guards, async () => {
		entered.resolve();
		await release.promise;
		return async () => {};
	});
	const deletion = deletionApp.handle(
		request(deletePath, alice, JSON.stringify({ acknowledgeKeyLoss: true })),
	);
	let pending: Promise<Response> | undefined;
	try {
		await Promise.race([
			entered.promise,
			deletion.then(() => {
				throw new Error("Deletion did not reach proof");
			}),
		]);
		const {
			rows: [holder],
		} = await admin.query<{ pid: number }>(
			"select pid from pg_stat_activity where application_name = $1 and state = 'idle in transaction'",
			[applicationName],
		);
		pending = post(input);
		await waitForWaiter(holder.pid, accountQuery);
		release.resolve();
		const deleted = await deletion;
		expect(deleted.status).toBe(200);
		expect(await deleted.json()).toEqual({ deleted: true });
		expect(await result(await pending, 401)).toEqual({ code: "unauthorized" });
	} finally {
		release.resolve();
		await Promise.allSettled([deletion, pending]);
	}
	expect(await counts(input.workspaceId)).toEqual(graph(0));
});

test.each([
	{ state: "revoked", operation: "write" },
	{ state: "revoked", operation: "read" },
	{ state: "expired", operation: "write" },
	{ state: "expired", operation: "read" },
	{ state: "linked to a native device", operation: "read" },
] as const)("a session $state after cookie authentication cannot $operation", async ({
	state,
	operation,
}) => {
	const input = await material();
	if (operation === "read") {
		const created = await result(await post(input), 201);
		expect(await result(await get(), 200)).toEqual([created.wrap]);
	}
	await withBlocker(async (client, pid) => {
		if (state === "revoked") {
			await client.query("delete from session where id = $1", [alice.id]);
		} else if (state === "expired") {
			await client.query(
				"update session set expires_at = timestamp '2000-01-01' where id = $1",
				[alice.id],
			);
		} else {
			const deviceId = randomUUID();
			await client.query(
				"insert into user_device (id, user_id, label) values ($1, $2, 'Native test')",
				[deviceId, alice.userId],
			);
			await client.query(
				"insert into native_session_link (session_id, user_id, device_id) values ($1, $2, $3)",
				[alice.id, alice.userId, deviceId],
			);
		}
		const pending = operation === "write" ? post(input) : get();
		try {
			await waitForWaiter(pid, "from session");
			await client.query("commit");
			expect(await result(await pending, 401)).toEqual({
				code: "unauthorized",
			});
		} finally {
			await client.query("rollback");
			await Promise.allSettled([pending]);
		}
	});
	expect(await counts(input.workspaceId)).toEqual(
		graph(operation === "read" ? 1 : 0),
	);
});

test("refuses wrong and missing account headers and foreign or missing write origins", async () => {
	const input = await material();
	const body = JSON.stringify(input);
	const forbidden = { code: "forbidden" };
	for (const expected of [nextPublicKey, null]) {
		for (const [url, content] of [
			[path, body],
			[keysPath, undefined],
		] as const) {
			expect(
				await result(
					await app.handle(
						request(url, alice, content, { [E2E_ACCOUNT_HEADER]: expected }),
					),
					403,
				),
			).toEqual(forbidden);
		}
	}
	for (const from of ["https://elsewhere.example", null])
		expect(
			await result(
				await app.handle(request(path, alice, body, { origin: from })),
				403,
			),
		).toEqual(forbidden);
	expect(await counts(input.workspaceId)).toEqual(graph(0));
	await result(await post(input), 201);
});

test("refuses a live native bearer and a browser cookie backed by a native session", async () => {
	const adapter = (await auth.$context).internalAdapter;
	const store = new NativeGrantStore(runtime, {
		createSession: createNativeExchangeSession,
		deleteSession: (token) => adapter.deleteSession(token),
	});
	const verifier = "a".repeat(43);
	const grant = await store.create(s256Challenge(verifier), "Native test");
	expect(await store.approve(grant.grantId, alice.userId, alice.id)).toBe(
		"approved",
	);
	const exchanged = await store.exchange(grant.grantId, verifier);
	if (exchanged.kind !== "ok")
		throw new Error(`Native exchange failed: ${exchanged.kind}`);
	expect(await lookupNativeSession(runtime, exchanged.token)).toMatchObject({
		userId: alice.userId,
	});
	const nativeCookie = await cookieFor(exchanged.token);
	expect(
		await auth.api.getSession({
			headers: new Headers({ cookie: nativeCookie }),
		}),
	).toMatchObject({ session: { id: exchanged.sessionId } });
	const input = await material();
	for (const headers of [
		{ authorization: `Bearer ${exchanged.token}`, cookie: null },
		{ authorization: `Bearer ${exchanged.token}`, cookie: alice.cookie },
		{ authorization: null, cookie: nativeCookie },
	]) {
		for (const [url, content] of [
			[path, JSON.stringify(input)],
			[keysPath, undefined],
		] as const) {
			expect(
				await result(
					await app.handle(request(url, alice, content, headers)),
					401,
				),
			).toEqual({ code: "unauthorized" });
		}
	}
	expect(
		(
			await app.handle(
				request("/api/native/e2e/private-workspaces/keys", alice, undefined, {
					authorization: `Bearer ${exchanged.token}`,
					cookie: null,
				}),
			)
		).status,
	).toBe(404);
	expect(await counts(input.workspaceId)).toEqual(graph(0));
	await result(await post(input), 201);
});

test("bounds UTF-8 bytes and rejects malformed or noncanonical inputs without echoing them", async () => {
	const input = await material();
	const json = JSON.stringify(input);
	const invalid = { code: "invalid-request" };
	for (const body of [
		"{body-canary",
		"null",
		JSON.stringify({ ...input, extra: "body-canary" }),
		JSON.stringify({ ...input, name: "body-canary" }),
		JSON.stringify({
			...input,
			name: input.name.replace("dtxt1.1.", "dtxt1.2."),
		}),
		JSON.stringify({ ...input, keyVersion: 2 }),
		JSON.stringify({ ...input, workspaceId: "dpriv1-not-a-uuid" }),
		JSON.stringify({ ...input, commitment: `2.${"a".repeat(64)}` }),
		JSON.stringify({
			...input,
			recipientPublicKey: `${input.recipientPublicKey}=`,
		}),
		JSON.stringify({ ...input, enc: `${input.enc.slice(0, -1)}N` }),
		JSON.stringify({ ...input, ciphertext: input.ciphertext.slice(1) }),
		new Uint8Array([0x7b, 0xff, 0x7d]),
	]) {
		expect(
			await result(await app.handle(request(path, alice, body)), 400),
		).toEqual(invalid);
	}
	const oversized = JSON.stringify({ ...input, extra: "\u00e9".repeat(2200) });
	expect(oversized.length).toBeLessThan(4096);
	expect(Buffer.byteLength(oversized)).toBeGreaterThan(4096);
	for (const [body, headers] of [
		[oversized, {}],
		[json, { "content-length": "4097" }],
	] as const) {
		expect(
			await result(await app.handle(request(path, alice, body, headers)), 413),
		).toEqual({ code: "request-limit" });
	}
	expect(
		await result(
			await app.handle(request(`${keysPath}?userId=elsewhere`, alice)),
			400,
		),
	).toEqual(invalid);
	expect(await counts(input.workspaceId)).toEqual(graph(0));
	await result(
		await app.handle(request(path, alice, json.padEnd(4096, " "))),
		201,
	);
});

async function expectUnknown(response: Response, unknown: Response) {
	expect(response.status).toBe(404);
	expect(response.status).toBe(unknown.status);
	expect(await response.text()).toBe(await unknown.text());
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(Object.fromEntries(response.headers)).toEqual(
		Object.fromEntries(unknown.headers),
	);
}

test.each([
	"GET",
	"POST",
] as const)("registered %s looks absent when the policy closes", async (method) => {
	let open = true;
	const gatedApp = new Elysia()
		.onError(handleServerError)
		.use(
			e2eRoutes(runtime, guards, "/api/e2e", () => ({ open, create: true })),
		);
	const input = await material();
	const body = JSON.stringify(input);
	const created = await result(
		await gatedApp.handle(request(path, alice, body)),
		201,
	);
	expect(
		await result(await gatedApp.handle(request(keysPath, alice)), 200),
	).toEqual([created.wrap]);
	open = false;
	const [url, content] =
		method === "GET" ? [keysPath, undefined] : [path, body];
	await expectUnknown(
		await gatedApp.handle(request(url, alice, content)),
		await gatedApp.handle(request("/api/e2e/unknown", alice, content)),
	);
	expect(await counts(input.workspaceId)).toEqual(graph(1));
});

test("closed production routes look absent before authentication or body parsing", async () => {
	vi.stubEnv("DITERO_PRIVATE_WORKSPACES", "true");
	try {
		const closedApp = new Elysia()
			.onRequest(enforceRequestBodyLimit)
			.onError(handleServerError)
			.use(e2eRoutes(runtime, guards, "/api/e2e"));
		const input = await material();
		for (const [method, url, body] of [
			["POST", path, "{body-canary"],
			["GET", keysPath, undefined],
			["HEAD", keysPath, undefined],
		] as const) {
			const send = (target: string) =>
				closedApp.handle(
					new Request(
						request(target, alice, body, {
							cookie: null,
							origin: "https://elsewhere.example",
						}),
						{ method },
					),
				);
			await expectUnknown(await send(url), await send("/api/e2e/unknown"));
		}
		expect(await counts(input.workspaceId)).toEqual(graph(0));
	} finally {
		vi.unstubAllEnvs();
	}
});
