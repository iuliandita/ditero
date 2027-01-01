// A member waiting for a workspace key is announced in the transaction that
// starts the wait. Every route runs as a role that cannot bypass row security.
import { randomBytes } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { withRegistrationBypass } from "../../src/auth/registration-bypass.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const admin = new Pool({ connectionString: databaseURL });
const role = `key_grant_notices_${randomBytes(6).toString("hex")}`;
const password = randomBytes(24).toString("hex");
const ORIGIN = "http://localhost:5173";
const OWNER = "notices-owner";
// Holds the key and did not send the invite, so no route locks this row first.
const HOLDER = "notices-holder";
const WORKSPACE = "notices-workspace";

let runtime: Pool;
let app: typeof import("../../src/server/index.ts").app;
let handleAuthRequest: typeof import("../../src/auth/auth.ts").handleAuthRequest;
let retry: () => Promise<number>;
let cookie: string;
let newcomer: string;
let email: string;

type Commit = () => Promise<unknown>;
// Replaces the next COMMIT of a transaction that changed an invite or request.
let onCommit: ((commit: Commit) => Promise<unknown>) | null = null;
let offline = false;

function interceptCommits(client: PoolClient) {
	const query = client.query.bind(client) as (...args: unknown[]) => unknown;
	let wrote = false;
	client.query = ((...args: unknown[]) => {
		const first = args[0] as string | { text?: string };
		const text = (typeof first === "string" ? first : first?.text) ?? "";
		if (offline) return Promise.reject(new Error("process is gone"));
		if (/^\s*begin/i.test(text)) wrote = false;
		if (
			/^\s*(insert into|update)\s+"?(invite|key_grant_request)"?\s/i.test(text)
		)
			wrote = true;
		if (wrote && onCommit && /^\s*commit/i.test(text)) {
			const hook = onCommit;
			onCommit = null;
			return hook(async () => await query(...args));
		}
		return query(...args);
	}) as typeof client.query;
}

const authPost = (path: string, body: unknown) =>
	handleAuthRequest(
		new Request(`http://localhost:3000/api/auth/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify(body),
		}),
	);
const post = (path: string, body: unknown) =>
	app.handle(
		new Request(`http://localhost:3000/api/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN, cookie },
			body: JSON.stringify(body),
		}),
	);

beforeAll(async () => {
	await admin.query(
		`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
	);
	await admin.query(`grant usage on schema public to "${role}"`);
	await admin.query(
		`grant select, insert, update, delete on all tables in schema public to "${role}"`,
	);
	const restricted = new URL(databaseURL);
	restricted.username = role;
	restricted.password = password;
	process.env.DATABASE_URL = restricted.toString();
	process.env.DITERO_E2E_ENABLED = "true";
	const client = await import("../../src/db/client.ts");
	runtime = client.pool;
	runtime.on("connect", interceptCommits);
	({ handleAuthRequest } = await import("../../src/auth/auth.ts"));
	({ app } = await import("../../src/server/index.ts"));
	const { retryGrantNotices } = await import("../../src/server/e2e/grants.ts");
	retry = () => retryGrantNotices(client.db);
});

beforeEach(async () => {
	onCommit = null;
	offline = false;
	await resetAuthFixture(admin);
	// Sign-in is limited per address.
	email = `${randomBytes(6).toString("hex")}@notices.test`;
	await withRegistrationBypass(() =>
		authPost("sign-up/email", {
			name: "Newcomer",
			email,
			password: "pw-123456",
		}),
	);
	const signedIn = await authPost("sign-in/email", {
		email,
		password: "pw-123456",
	});
	expect(signedIn.status).toBe(200);
	cookie = signedIn.headers
		.getSetCookie()
		.map((value) => value.split(";", 1)[0])
		.join("; ");
	newcomer = (
		await admin.query('select id from "user" where email = $1', [email])
	).rows[0].id;
	await admin.query(
		`insert into "user" (id, name, email, email_verified) values
			($1, 'Owner', 'owner@notices.test', true), ($2, 'Holder', 'holder@notices.test', true)`,
		[OWNER, HOLDER],
	);
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ($1, 'Home', $2, 'shared')",
		[WORKSPACE, OWNER],
	);
	await admin.query(
		`insert into membership (id, user_id, workspace_id, role) values
			('notices-m-owner', $1, $3, 'owner'), ('notices-m-holder', $2, $3, 'member')`,
		[OWNER, HOLDER, WORKSPACE],
	);
	await admin.query(
		"insert into user_key (id, user_id, public_key, state) values ('notices-uk', $1, 'pk', 'ready')",
		[HOLDER],
	);
	await admin.query(
		"insert into workspace_key (id, workspace_id, version, commitment, minted_by) values ('notices-wk', $1, 1, 'c', $2)",
		[WORKSPACE, OWNER],
	);
	await admin.query(
		`insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		values ('notices-mk', 'notices-m-holder', $1, $2, 1, 'e', 'c', 'pk', $3)`,
		[HOLDER, WORKSPACE, OWNER],
	);
	await admin.query(
		"insert into notification_channel (id, user_id, kind, config, enabled) values ('notices-ntfy', $1, 'ntfy', '{}', true)",
		[HOLDER],
	);
});

afterAll(async () => {
	offline = false;
	delete process.env.DITERO_E2E_ENABLED;
	await resetAuthFixture(admin);
	await runtime?.end();
	await admin.query(`drop owned by "${role}"`);
	await admin.query(`drop role "${role}"`);
	await admin.end();
});

const invite = () =>
	admin.query(
		`insert into invite (id, workspace_id, token, role, email, status, expires_at, max_uses, created_by)
		values ('notices-invite', $1, 'notices-token', 'member', $2, 'pending', now() + interval '10 minutes', 1, $3)`,
		[WORKSPACE, email, OWNER],
	);

const waits: {
	name: string;
	prepare: () => Promise<() => Promise<Response>>;
}[] = [
	{
		name: "accepting an invite",
		prepare: async () => {
			await invite();
			return () => post("invite/accept", { token: "notices-token" });
		},
	},
	{
		name: "the fallback of a claimed invite",
		prepare: async () => {
			await invite();
			const claimed = await post("invite/claim", { token: "notices-token" });
			expect(claimed.status, await claimed.clone().text()).toBe(200);
			return () =>
				post("invite/finalize", { token: "notices-token", mode: "fallback" });
		},
	},
	{
		name: "an explicit key request",
		prepare: async () => {
			await admin.query(
				"insert into membership (id, user_id, workspace_id, role) values ('notices-m-new', $1, $2, 'member')",
				[newcomer, WORKSPACE],
			);
			return () => post("e2e/grants/request", { workspaceId: WORKSPACE });
		},
	},
];

const told = async () =>
	(
		await admin.query(
			"select recipient_user_id as recipient, payload->>'kind' as kind from notification_outbox",
		)
	).rows;
const owed = async () =>
	(
		await admin.query(
			"select requester_id as requester, next_attempt_at > now() as later from key_grant_notice",
		)
	).rows;
const isWaiting = async () =>
	(
		await admin.query(
			`select m.user_id from membership m join key_grant_request r on r.membership_id = m.id
			where m.user_id = $1 and r.state = 'key_pending'`,
			[newcomer],
		)
	).rowCount === 1;
const HOLDER_IS_TOLD = [{ recipient: HOLDER, kind: "key_grant" }];

test.each(waits)("$name tells the key holder at the same commit", async ({
	prepare,
}) => {
	const send = await prepare();
	let before: unknown;
	let after: unknown;
	onCommit = async (commit) => {
		before = await told();
		const result = await commit();
		after = await told();
		return result;
	};
	const response = await send();
	expect(response.status, await response.clone().text()).toBe(200);
	expect(before).toEqual([]);
	expect(after).toEqual(HOLDER_IS_TOLD);
	expect(await owed()).toEqual([]);
	expect(await retry()).toBe(0);
	expect(await told()).toEqual(HOLDER_IS_TOLD);
});

test.each(
	waits,
)("$name tells the key holder when the process dies right after the commit", async ({
	prepare,
}) => {
	const send = await prepare();
	onCommit = async (commit) => {
		await commit();
		offline = true;
		throw new Error("process is gone");
	};
	await send().catch(() => undefined);
	expect(offline).toBe(true);
	expect(await isWaiting()).toBe(true);
	expect(await told()).toEqual(HOLDER_IS_TOLD);
});

test.each(
	waits,
)("$name survives a notice that cannot be queued, which the retry sends later", async ({
	prepare,
}) => {
	const send = await prepare();
	const quiet = [
		vi.spyOn(console, "warn").mockImplementation(() => {}),
		vi.spyOn(console, "error").mockImplementation(() => {}),
	];
	await admin.query(
		"alter table notification_outbox add constraint notices_refuse check (false) not valid",
	);
	try {
		const response = await send();
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await isWaiting()).toBe(true);
		expect(await owed()).toEqual([{ requester: newcomer, later: false }]);
		expect(await retry()).toBe(0);
		expect(await owed()).toEqual([{ requester: newcomer, later: true }]);
	} finally {
		await admin.query(
			"alter table notification_outbox drop constraint notices_refuse",
		);
		for (const spy of quiet) spy.mockRestore();
	}
	expect(await retry()).toBe(0);
	await admin.query("update key_grant_notice set next_attempt_at = now()");
	expect(await retry()).toBe(1);
	expect(await told()).toEqual(HOLDER_IS_TOLD);
	expect(await owed()).toEqual([]);
});

test.each(waits)("$name does not wait for a key holder who is locked", async ({
	prepare,
}) => {
	const send = await prepare();
	const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
	const holder = await admin.connect();
	try {
		await holder.query("begin");
		await holder.query('select id from "user" where id = $1 for update', [
			HOLDER,
		]);
		await holder.query("set local idle_in_transaction_session_timeout = 5000");
		const response = await send();
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await told()).toEqual([]);
	} finally {
		await holder.query("rollback");
		holder.release();
		quiet.mockRestore();
	}
	expect(await retry()).toBe(1);
	expect(await told()).toEqual(HOLDER_IS_TOLD);
});

test("a locked key holder does not hold up notices for others", async () => {
	const FREE = "notices-free";
	const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
	await admin.query(
		`insert into "user" (id, name, email, email_verified) values ($1, 'Free', 'free@notices.test', true)`,
		[FREE],
	);
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ('notices-other', 'Other', $1, 'shared')",
		[FREE],
	);
	await admin.query(
		`insert into membership (id, user_id, workspace_id, role) values
			('notices-m-free', $1, 'notices-other', 'owner'),
			('notices-m-new', $2, $3, 'member'), ('notices-m-new-other', $2, 'notices-other', 'member')`,
		[FREE, newcomer, WORKSPACE],
	);
	await admin.query(
		"insert into user_key (id, user_id, public_key, state) values ('notices-uk-free', $1, 'pk-free', 'ready')",
		[FREE],
	);
	await admin.query(
		"insert into workspace_key (id, workspace_id, version, commitment, minted_by) values ('notices-wk-other', 'notices-other', 1, 'c', $1)",
		[FREE],
	);
	await admin.query(
		`insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		values ('notices-mk-free', 'notices-m-free', $1, 'notices-other', 1, 'e', 'c', 'pk-free', $1)`,
		[FREE],
	);
	await admin.query(
		"insert into notification_channel (id, user_id, kind, config, enabled) values ('notices-ntfy-free', $1, 'ntfy', '{}', true)",
		[FREE],
	);
	await admin.query(
		`insert into key_grant_request (id, membership_id, user_id, workspace_id, requested_version) values
			('kgr_locked', 'notices-m-new', $1, $2, 1), ('kgr_free', 'notices-m-new-other', $1, 'notices-other', 1)`,
		[newcomer, WORKSPACE],
	);
	// The locked one is older, so the retry reaches it first.
	await admin.query(
		`insert into key_grant_notice (request_id, requester_id, next_attempt_at) values
			('kgr_locked', $1, now() - interval '2 minutes'), ('kgr_free', $1, now() - interval '1 minute')`,
		[newcomer],
	);
	const holder = await admin.connect();
	let running: Promise<number> | undefined;
	try {
		await holder.query("begin");
		await holder.query('select id from "user" where id = $1 for update', [
			HOLDER,
		]);
		running = retry();
		const stalled = new Promise((resolve) =>
			setTimeout(resolve, 3_000, "stalled"),
		);
		expect(await Promise.race([running, stalled])).toBe(1);
		expect(await told()).toEqual([{ recipient: FREE, kind: "key_grant" }]);
		expect(
			(
				await admin.query(
					"select request_id as request, next_attempt_at > now() as later from key_grant_notice",
				)
			).rows,
		).toEqual([{ request: "kgr_locked", later: true }]);
	} finally {
		await holder.query("rollback");
		holder.release();
		await running;
		quiet.mockRestore();
	}
});
