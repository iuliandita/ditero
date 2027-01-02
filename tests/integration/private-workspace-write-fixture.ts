import { randomBytes, randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import {
	deriveTextKey,
	type SealedTextField,
	sealText,
} from "../../src/domain/e2e/text.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const release = vi.hoisted(() => ({ open: false }));
vi.mock("../../src/config/private-workspaces.ts", async (original) => {
	const actual =
		await original<typeof import("../../src/config/private-workspaces.ts")>();
	return {
		...actual,
		privateWorkspacePolicy: () =>
			release.open
				? actual.privateWorkspacePolicy(process.env, true)
				: actual.privateWorkspacePolicy(),
	};
});

const databaseURL = process.env.DATABASE_URL;
if (
	!databaseURL ||
	process.env.NODE_ENV !== "test" ||
	new URL(databaseURL).pathname !== "/ditero_e2e"
)
	throw new Error("Explicit integration database required");

const admin = new Pool({ connectionString: databaseURL });
const role = `private_writes_${randomBytes(8).toString("hex")}`;
const password = randomBytes(32).toString("hex");
const origin = new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3000")
	.origin;
let runtime: Pool;
let app: typeof import("../../src/server/index.ts").app;
let auth: typeof import("../../src/auth/auth.ts").auth;
let createSession: typeof import("../../src/auth/auth.ts").createNativeExchangeSession;

beforeAll(async () => {
	await admin.query(`
		create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
		create schema "${role}";
		create table "${role}".clients ("clientGroupID" text, "clientID" text, "lastMutationID" bigint, primary key ("clientGroupID", "clientID"));
		create table "${role}".mutations ("clientGroupID" text, "clientID" text, "mutationID" bigint, result json, primary key ("clientGroupID", "clientID", "mutationID"));
		grant usage on schema public, "${role}" to "${role}";
		grant select, insert, update, delete on all tables in schema public, "${role}" to "${role}";
		revoke update on membership_key from "${role}";
		grant update (enc, ciphertext, recipient_public_key) on membership_key to "${role}";
	`);
	const url = new URL(databaseURL);
	url.username = role;
	url.password = password;
	url.searchParams.set("application_name", role);
	vi.stubEnv("DATABASE_URL", url.toString());
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("DITERO_E2E_ENABLED", "true");
	({ auth, createNativeExchangeSession: createSession } = await import(
		"../../src/auth/auth.ts"
	));
	({ app } = await import("../../src/server/index.ts"));
	({ pool: runtime } = await import("../../src/db/client.ts"));
	expect(
		(
			await runtime.query(`
		select current_user as role, rolsuper, rolbypassrls,
		 row_security_active('membership_key') as grant_rls,
		 row_security_active('workspace_key') as key_rls,
		 row_security_active('task_completion_event') as completion_rls
		from pg_roles where rolname = current_user
	`)
		).rows,
	).toEqual([
		{
			role,
			rolsuper: false,
			rolbypassrls: false,
			grant_rls: true,
			key_rls: true,
			completion_rls: true,
		},
	]);
});

beforeEach(async () => {
	await resetAuthFixture(admin);
	release.open = true;
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
	vi.unstubAllEnvs();
	await runtime?.end();
	try {
		await resetAuthFixture(admin);
		await admin.query(`drop schema "${role}" cascade`);
		await admin.query(`drop owned by "${role}"`);
		await admin.query(`drop role "${role}"`);
	} finally {
		await admin.end();
	}
});

async function actor(kind: "browser" | "native" = "browser") {
	const userId = randomUUID();
	await admin.query(
		"insert into \"user\" (id, name, email) values ($1, $1, $1 || '@example.test')",
		[userId],
	);
	const session = await createSession(userId);
	if (kind === "native") {
		const deviceId = randomUUID();
		await admin.query(
			"insert into user_device (id, user_id, label) values ($1, $2, 'Fixture')",
			[deviceId, userId],
		);
		await admin.query(
			"insert into native_session_link (session_id, user_id, device_id) values ($1, $2, $3)",
			[session.id, userId, deviceId],
		);
		const response = await app.handle(
			new Request(`${origin}/api/native/token`, {
				headers: { authorization: `Bearer ${session.token}` },
			}),
		);
		expect(response.status).toBe(200);
		return {
			userId,
			sessionId: session.id,
			token: ((await response.json()) as { token: string }).token,
		};
	}
	const context = await auth.$context;
	const signature = await makeSignature(session.token, context.secret);
	const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
	const response = await auth.handler(
		new Request(`${origin}/api/auth/token`, { headers: { cookie } }),
	);
	expect(response.status).toBe(200);
	return {
		userId,
		sessionId: session.id,
		token: ((await response.json()) as { token: string }).token,
	};
}

async function space(userId: string, versions = [1]) {
	const workspaceId = newPrivateId();
	const secret = randomBytes(32);
	const current = versions.at(-1) ?? 1;
	const key = await deriveTextKey(secret, workspaceId, current);
	const text = async (
		field: SealedTextField,
		id: string,
		value: string,
		version = current,
	) =>
		sealText(
			value,
			version === current
				? key
				: await deriveTextKey(secret, workspaceId, version),
			field,
			id,
		);
	await admin.query(
		"insert into workspace (id, owner_id, kind, name) values ($1, $2, 'shared', $3)",
		[
			workspaceId,
			userId,
			await text("workspace.name", workspaceId, "Private space"),
		],
	);
	await admin.query(
		"insert into membership (id, workspace_id, user_id, role) values ($1, $1, $2, 'owner')",
		[workspaceId, userId],
	);
	for (const version of versions) {
		await admin.query(
			`insert into workspace_key (id, workspace_id, version, minted_by, commitment, active, retired_at)
			 values ($1, $2, $3, $4, $3::int::text || '.' || repeat('a',64), $5, case when not $5 then now() end)`,
			[randomUUID(), workspaceId, version, userId, version === current],
		);
		await admin.query(
			`
			insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
			values ($1, $2, $3, $2, $4, $5, $6, $5, $3)
		`,
			[
				randomUUID(),
				workspaceId,
				userId,
				version,
				Buffer.alloc(32).toString("base64url"),
				Buffer.alloc(48).toString("base64url"),
			],
		);
	}
	const ref = (id: string, keyVersion = current) => ({
		id,
		workspaceId,
		keyVersion,
	});
	const timedRef = (id: string, keyVersion = current) => ({
		...ref(id, keyVersion),
		actedAt: Date.now(),
	});
	const list = async (
		kind = "tasks",
		version = current,
		id = newPrivateId(),
	) => ({
		...ref(id, version),
		kind,
		sortKey: "a0",
		title: await text("list.title", id, "List", version),
	});
	const task = async (
		listId: string,
		parentId: string | null = null,
		version = current,
	) => {
		const id = newPrivateId();
		return {
			...timedRef(id, version),
			listId,
			parentId,
			sortKey: "a0",
			title: await text("task.title", id, "Task", version),
		};
	};
	return { workspaceId, key, ref, timedRef, text, list, task };
}

type Edit = { name: string; args: unknown[] };
type Result = { error?: string; message?: string };
const edit = (name: string, ...args: unknown[]): Edit => ({ name, args });
const denied = {
	error: "app",
	message: "access denied [code:denied]",
	details: { name: "MutatorError" },
};
const invalid = { error: "app", message: "invalid private mutation arguments" };
const missingList = { error: "app", message: "list not found" };
const missingTask = { error: "app", message: "task not found" };

function sendPush(token: string, body: string) {
	return app.handle(
		new Request(`${origin}/api/zero/mutate?schema=${role}&appID=ditero`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body,
		}),
	);
}

function request(token: string, edits: Edit[]) {
	const clientID = randomUUID();
	const clientGroupID = randomUUID();
	const body = JSON.stringify({
		clientGroupID,
		pushVersion: 1,
		timestamp: Date.now(),
		requestID: randomUUID(),
		mutations: edits.map((call, index) => ({
			...call,
			type: "custom",
			id: index + 1,
			clientID,
			timestamp: Date.now(),
		})),
	});
	const replay = () => sendPush(token, body);
	return { response: replay(), clientID, clientGroupID, replay };
}

async function outcome(batch: ReturnType<typeof request>, count: number) {
	const response = await batch.response;
	expect(response.status).toBe(200);
	const result = (await response.json()) as {
		kind: string;
		mutations: { id: { clientID: string; id: number }; result: Result }[];
	};
	expect(result.kind).toBe("MutateResponse");
	expect(result.mutations.map(({ id }) => id)).toEqual(
		Array.from({ length: count }, (_, index) => ({
			clientID: batch.clientID,
			id: index + 1,
		})),
	);
	expect(
		(
			await admin.query(
				`
		select "lastMutationID" from "${role}".clients where "clientID" = $1 and "clientGroupID" = $2
	`,
				[batch.clientID, batch.clientGroupID],
			)
		).rows,
	).toEqual([{ lastMutationID: String(count) }]);
	return result.mutations.map(({ result }) => result);
}

const push = (token: string, ...edits: Edit[]) =>
	outcome(request(token, edits), edits.length);
const storedList = async (id: string) =>
	(await admin.query("select * from list where id = $1", [id])).rows[0];
const storedTask = async (id: string) =>
	(await admin.query("select * from task where id = $1", [id])).rows[0];

export {
	actor,
	admin,
	app,
	auth,
	denied,
	edit,
	invalid,
	missingList,
	missingTask,
	outcome,
	push,
	release,
	request,
	role,
	runtime,
	sendPush,
	space,
	storedList,
	storedTask,
};
