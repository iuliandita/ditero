// Assignment and mention notifications are written in the transaction of the
// change that caused them. Every writer runs through its real route, as a role
// that cannot bypass row security.
import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createPersonalAccessToken } from "../../src/server/public-api/tokens.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

// Token verification has its own suite; here the bearer value is the user.
vi.mock("../../src/server/ctx.ts", () => ({
	ctxFromAuthHeader: async (header: string | null) =>
		header ? { id: header.replace("Bearer ", "") } : null,
}));

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const admin = new Pool({ connectionString: databaseURL });
const suffix = randomBytes(6).toString("hex");
const role = `durable_events_${suffix}`;
const password = randomBytes(24).toString("hex");
const upstream = `durable_events_${suffix}`;

const ALICE = "durable-alice";
const BOB = "durable-bob";
const WORKSPACE = "durable-workspace";
const LIST = "durable-list";
const TASK = "durable-task";
const REGISTRATION = "durable-registration";

let app: typeof import("../../src/server/index.ts").app;
let runtime: Pool;
let token: string;

type Commit = () => Promise<unknown>;
// Replaces the next COMMIT of a transaction that wrote an assignee or comment.
let onCommit: ((commit: Commit, client: PoolClient) => Promise<unknown>) | null;
let offline = false;
// Holds the next statement that matches, after it ran and before its caller
// continues.
let pause: { after: RegExp; reached: () => void; go: Promise<void> } | null;
let statements = 0;
let deadlocks = 0;

function interceptCommits(client: PoolClient) {
	const query = client.query.bind(client) as (...args: unknown[]) => unknown;
	let wrote = false;
	client.query = ((...args: unknown[]) => {
		const first = args[0] as string | { text?: string };
		const text = (typeof first === "string" ? first : first?.text) ?? "";
		if (offline) return Promise.reject(new Error("process is gone"));
		if (/^\s*begin/i.test(text)) wrote = false;
		if (/^\s*insert into\s+"?(task_assignee|comment)"?/i.test(text))
			wrote = true;
		if (wrote && onCommit && /^\s*commit/i.test(text)) {
			const hook = onCommit;
			onCommit = null;
			return hook(async () => await query(...args), client);
		}
		statements++;
		const result = query(...args);
		if (!(result instanceof Promise)) return result;
		result.catch((error: { code?: string }) => {
			if (error.code === "40P01") deadlocks++;
		});
		if (!pause?.after.test(text)) return result;
		const { reached, go } = pause;
		pause = null;
		return result.then(async (value) => {
			reached();
			await go;
			return value;
		});
	}) as typeof client.query;
}

beforeAll(async () => {
	await admin.query(
		`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
	);
	await admin.query(`create schema "${upstream}"`);
	await admin.query(`
		create table "${upstream}".clients (
			"clientGroupID" text, "clientID" text, "lastMutationID" bigint,
			primary key ("clientGroupID", "clientID"));
		create table "${upstream}".mutations (
			"clientGroupID" text, "clientID" text, "mutationID" bigint, result json)`);
	for (const schema of ["public", upstream]) {
		await admin.query(`grant usage on schema "${schema}" to "${role}"`);
		await admin.query(
			`grant select, insert, update, delete on all tables in schema "${schema}" to "${role}"`,
		);
	}
	const restricted = new URL(databaseURL);
	restricted.username = role;
	restricted.password = password;
	process.env.DATABASE_URL = restricted.toString();
	({ pool: runtime } = await import("../../src/db/client.ts"));
	runtime.on("connect", interceptCommits);
	({ app } = await import("../../src/server/index.ts"));
});

beforeEach(async () => {
	onCommit = null;
	offline = false;
	pause = null;
	deadlocks = 0;
	await resetAuthFixture(admin);
	await admin.query(
		`insert into "user" (id, name, email, email_verified) values
			($1, 'Alice', 'alice@durable.test', true), ($2, 'Bob', 'bob@durable.test', true)`,
		[ALICE, BOB],
	);
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ($1, 'Home', $2, 'shared')",
		[WORKSPACE, ALICE],
	);
	await admin.query(
		`insert into membership (id, user_id, workspace_id, role) values
			('durable-m-alice', $1, $3, 'owner'), ('durable-m-bob', $2, $3, 'member')`,
		[ALICE, BOB, WORKSPACE],
	);
	await admin.query(
		"insert into list (id, workspace_id, owner_id, title, kind, sort_key) values ($1, $2, $3, 'Chores', 'tasks', 'a0')",
		[LIST, WORKSPACE, ALICE],
	);
	await admin.query(
		"insert into task (id, list_id, title, sort_key) values ($1, $2, 'Water plants', 'a0')",
		[TASK, LIST],
	);
	await admin.query(
		"insert into notification_channel (id, user_id, kind, config, enabled) values ('durable-ntfy', $1, 'ntfy', '{}', true)",
		[BOB],
	);
	// The phone registration is readable only as Bob, who is not the writer.
	await admin.query(
		"insert into session (id, token, user_id, expires_at, created_at, updated_at) values ('durable-session', $1, $2, now() + interval '1 day', now(), now())",
		[randomUUID(), BOB],
	);
	await admin.query(
		"insert into user_device (id, user_id, label) values ('durable-device', $1, 'Phone')",
		[BOB],
	);
	await admin.query(
		"insert into native_session_link (session_id, user_id, device_id) values ('durable-session', $1, 'durable-device')",
		[BOB],
	);
	await admin.query(
		"insert into native_push_registration (id, session_id, user_id, device_id, provider, config_ciphertext) values ($1, 'durable-session', $2, 'durable-device', 'unifiedpush', 'x')",
		[REGISTRATION, BOB],
	);
	token = (
		await createPersonalAccessToken(admin, ALICE, {
			name: "Writer",
			access: "write",
			expiresInDays: 30,
		})
	).token;
});

afterAll(async () => {
	offline = false;
	await resetAuthFixture(admin);
	await runtime?.end();
	await admin.query(`drop schema if exists "${upstream}" cascade`);
	await admin.query(`drop owned by "${role}"`);
	await admin.query(`drop role "${role}"`);
	await admin.end();
});

type Outcome = { ok: boolean; body: unknown };

function zero(name: string, args: unknown, userId = ALICE) {
	const clientID = randomUUID();
	return async (): Promise<Outcome> => {
		const response = await app.handle(
			new Request(
				`http://localhost:3000/api/zero/mutate?schema=${upstream}&appID=zero`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${userId}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						clientGroupID: "group",
						mutations: [
							{
								type: "custom",
								id: 1,
								clientID,
								name,
								args: [args],
								timestamp: 0,
							},
						],
						pushVersion: 1,
						timestamp: 0,
						requestID: clientID,
					}),
				},
			),
		);
		const body = (await response.json()) as {
			mutations?: { result: { error?: string } }[];
		};
		const error = body.mutations?.[0]?.result.error;
		return {
			// The client treats an already-processed mutation as saved.
			ok: !!body.mutations && (!error || error === "alreadyProcessed"),
			body,
		};
	};
}

async function api(method: string, path: string, body?: unknown, key?: string) {
	const response = await app.handle(
		new Request(`http://localhost:3000/api/v1/${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body ? { "content-type": "application/json" } : {}),
				...(key ? { "idempotency-key": key } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		}),
	);
	return { ok: response.ok, body: await response.json() };
}

async function apiWrite(method: string, path: string, body: unknown) {
	const key = randomUUID();
	return (): Promise<Outcome> => api(method, path, body, key);
}

const stateOf = async (path: string) => {
	const { ok, body } = await api("GET", path);
	expect(ok, JSON.stringify(body)).toBe(true);
	return body.data.stateToken as string;
};
const scope = { workspaceId: WORKSPACE, listId: LIST };

// Each returns a request that can be sent again unchanged, as a client would.
const writers: {
	name: string;
	kind: "assign" | "mention";
	prepare: () => Promise<() => Promise<Outcome>>;
}[] = [
	{
		name: "app assignment",
		kind: "assign",
		prepare: async () => zero("task.assign", { taskId: TASK, userId: BOB }),
	},
	{
		name: "app comment",
		kind: "mention",
		prepare: async () =>
			zero("comment.add", {
				id: randomUUID(),
				taskId: TASK,
				body: "@Bob please",
			}),
	},
	{
		name: "API task creation",
		kind: "assign",
		prepare: () =>
			apiWrite("POST", "tasks", {
				listId: LIST,
				title: "Buy soil",
				assigneeIds: [BOB],
			}),
	},
	{
		name: "API relationships",
		kind: "assign",
		prepare: async () =>
			apiWrite("PATCH", `tasks/${TASK}/relationships`, {
				...scope,
				expectedState: await stateOf(`tasks/${TASK}/relationships`),
				assigneeIds: [BOB],
				labelIds: [],
			}),
	},
	{
		name: "API comment",
		kind: "mention",
		prepare: async () =>
			apiWrite("POST", `tasks/${TASK}/comments`, {
				...scope,
				expectedTaskState: await stateOf(`tasks/${TASK}/observation`),
				body: "@Bob please",
			}),
	},
];

const queued = async () =>
	(
		await admin.query(
			`select recipient_user_id as recipient, channel_kind as channel,
				native_registration_id as registration, status, payload->>'kind' as kind,
				payload->>'actorUserId' as actor
			from notification_outbox order by channel_kind`,
		)
	).rows;
const bobIsTold = (kind: string) => {
	const row = { recipient: BOB, status: "queued", kind, actor: ALICE };
	return [
		{ ...row, channel: "ntfy", registration: null },
		{ ...row, channel: "nativepush", registration: REGISTRATION },
	];
};
const changes = async () =>
	(
		await admin.query(
			"select (select count(*) from task_assignee)::int + (select count(*) from comment)::int as n",
		)
	).rows[0].n;

test.each(
	writers,
)("$name queues for another user under a role bound by row security", async ({
	kind,
	prepare,
}) => {
	expect(
		(
			await runtime.query(
				"select rolsuper, rolbypassrls, (select count(*)::int from native_push_registration) as visible from pg_roles where rolname = current_user",
			)
		).rows,
	).toEqual([{ rolsuper: false, rolbypassrls: false, visible: 0 }]);
	const send = await prepare();
	// Another connection sees the change and its rows at the same commit.
	let before: unknown;
	let after: unknown;
	onCommit = async (commit) => {
		before = [await changes(), await queued()];
		const result = await commit();
		after = [await changes(), await queued()];
		return result;
	};
	const outcome = await send();
	expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
	expect(before).toEqual([0, []]);
	expect(after).toEqual([1, expect.arrayContaining(bobIsTold(kind))]);
	expect(await queued()).toHaveLength(2);
});

test.each(
	writers,
)("$name still notifies once when the commit reply is lost and the request is retried", async ({
	kind,
	prepare,
}) => {
	const send = await prepare();
	let lost = false;
	onCommit = async (commit, client) => {
		await commit();
		lost = true;
		// Fails with the error a dropped connection gives.
		return await client.query("select pg_terminate_backend(pg_backend_pid())");
	};
	await send();
	expect(lost).toBe(true);
	const retried = await send();
	expect(retried.ok, JSON.stringify(retried.body)).toBe(true);
	expect(await changes()).toBe(1);
	const rows = await queued();
	expect(rows).toHaveLength(2);
	expect(rows).toEqual(expect.arrayContaining(bobIsTold(kind)));
});

test.each(
	writers,
)("$name still notifies when the process dies right after the commit", async ({
	kind,
	prepare,
}) => {
	const send = await prepare();
	onCommit = async (commit) => {
		await commit();
		// Nothing this process does from here on reaches the database.
		offline = true;
		throw new Error("process is gone");
	};
	await send().catch(() => undefined);
	expect(offline).toBe(true);
	expect(await changes()).toBe(1);
	const rows = await queued();
	expect(rows).toHaveLength(2);
	expect(rows).toEqual(expect.arrayContaining(bobIsTold(kind)));
});

test.each(
	writers.filter(({ name }) => name.startsWith("app")),
)("$name notifies once when a temporary error makes the server run it again", async ({
	kind,
	prepare,
}) => {
	const send = await prepare();
	let failed = false;
	onCommit = async () => {
		failed = true;
		throw Object.assign(new Error("could not serialize"), { code: "40001" });
	};
	const outcome = await send();
	expect(failed).toBe(true);
	expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
	expect(await changes()).toBe(1);
	const rows = await queued();
	expect(rows).toHaveLength(2);
	expect(rows).toEqual(expect.arrayContaining(bobIsTold(kind)));
});

test.each(writers)("$name leaves no notification when it rolls back", async ({
	prepare,
}) => {
	const send = await prepare();
	let refused = false;
	onCommit = async () => {
		refused = true;
		throw new Error("commit refused");
	};
	expect((await send()).ok).toBe(false);
	expect(refused).toBe(true);
	expect(await changes()).toBe(0);
	expect(await queued()).toEqual([]);
});

test.each(
	writers,
)("$name fails as a whole when its notification cannot be queued", async ({
	prepare,
}) => {
	const send = await prepare();
	await admin.query(
		"alter table notification_outbox add constraint durable_refuse check (false) not valid",
	);
	try {
		expect((await send()).ok).toBe(false);
	} finally {
		await admin.query(
			"alter table notification_outbox drop constraint durable_refuse",
		);
	}
	expect(await changes()).toBe(0);
	expect(await queued()).toEqual([]);
});

const waitingForLock = async () =>
	(
		await admin.query(
			"select count(*)::int as n from pg_stat_activity where usename = $1 and wait_event_type = 'Lock'",
			[role],
		)
	).rows[0].n as number;

// Bob's comment tells Alice while Alice assigns Bob, so each side needs both
// people. Whoever goes first stops halfway until the other one waits for it.
test.each(
	["app assignment", "API relationships"].flatMap((assignment) => [
		{ assignment, first: "comment" },
		{ assignment, first: "assignment" },
	]),
)("a comment and an $assignment of its author do not deadlock, $first first", async ({
	assignment,
	first,
}) => {
	await admin.query(
		"insert into notification_channel (id, user_id, kind, config, enabled) values ('durable-ntfy-alice', $1, 'ntfy', '{}', true)",
		[ALICE],
	);
	const writer = writers.find(({ name }) => name === assignment);
	if (!writer) throw new Error("unknown writer");
	const assign = await writer.prepare();
	const comment = zero(
		"comment.add",
		{ id: randomUUID(), taskId: TASK, body: "@Alice please" },
		BOB,
	);
	let go = () => {};
	const reached = new Promise<void>((resolve) => {
		pause = {
			after:
				first === "comment"
					? /insert into "?comment"?/i
					: /from "user"[\s\S]*for update/i,
			reached: resolve,
			go: new Promise((release) => {
				go = release;
			}),
		};
	});
	const [one, two] =
		first === "comment" ? [comment, assign] : [assign, comment];
	const running = [one()];
	await reached;
	running.push(two());
	try {
		await vi.waitFor(async () => expect(await waitingForLock()).toBe(1), {
			timeout: 800,
			interval: 5,
		});
	} finally {
		go();
	}
	const outcomes = await Promise.all(running);
	expect(deadlocks).toBe(0);
	expect(
		outcomes.map(({ ok }) => ok),
		JSON.stringify(outcomes),
	).toEqual([true, true]);
	expect(await changes()).toBe(2);
	expect(
		(await queued()).map(({ recipient, kind }) => `${recipient} ${kind}`),
	).toEqual(expect.arrayContaining([`${ALICE} mention`, `${BOB} assign`]));
});

test("a comment does not notify a member whose removal commits while it waits", async () => {
	const removal = await admin.connect();
	try {
		await removal.query("begin");
		await removal.query("delete from membership where id = 'durable-m-bob'");
		const pending = zero("comment.add", {
			id: randomUUID(),
			taskId: TASK,
			body: "@Bob please",
		})();
		await Promise.race([
			pending,
			vi.waitFor(async () => expect(await waitingForLock()).toBe(1), {
				timeout: 5_000,
				interval: 5,
			}),
		]);
		await removal.query("commit");
		const outcome = await pending;
		expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
	} finally {
		await removal.query("rollback");
		removal.release();
	}
	expect(await changes()).toBe(1);
	expect(await queued()).toEqual([]);
});

const CROWD = 500;
test.each(
	writers.filter(({ kind }) => kind === "mention"),
)("$name runs no more statements for a handle that matches many members", async ({
	prepare,
}) => {
	const send = await prepare();
	statements = 0;
	expect((await send()).ok).toBe(true);
	const single = statements;
	await admin.query("delete from comment");
	await admin.query("delete from notification_outbox");

	await admin.query(
		`insert into "user" (id, name, email, email_verified)
		select 'crowd-' || i, 'Bob Number' || i, 'crowd-' || i || '@durable.test', true
		from generate_series(2, $1) i`,
		[CROWD],
	);
	await admin.query(
		`insert into membership (id, user_id, workspace_id, role)
		select 'm-' || id, id, $1, 'member' from "user" where id like 'crowd-%'`,
		[WORKSPACE],
	);
	await admin.query(
		`insert into notification_channel (id, user_id, kind, config, enabled)
		select 'c-' || id, id, 'ntfy', '{}', true from "user" where id like 'crowd-%'`,
	);
	const sendMany = await prepare();
	statements = 0;
	const outcome = await sendMany();
	expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
	expect(statements).toBeLessThanOrEqual(single);
	const rows = await queued();
	expect(rows).toHaveLength(CROWD + 1);
	expect(new Set(rows.map(({ recipient }) => recipient)).size).toBe(CROWD);
	// The one phone is still found as its owner, in a batch of other people.
	expect(rows).toEqual(expect.arrayContaining(bobIsTold("mention")));
});

test.each(
	writers.filter(({ name }) => name.startsWith("API")),
)("$name asks to try again when queuing its notification times out", async ({
	prepare,
}) => {
	const send = await prepare();
	const holder = await admin.connect();
	try {
		await holder.query("begin");
		await holder.query(
			"lock table notification_outbox in share row exclusive mode",
		);
		expect(await send()).toMatchObject({
			ok: false,
			body: { status: 503, code: "temporarily-unavailable" },
		});
	} finally {
		await holder.query("rollback");
		holder.release();
	}
	expect(await changes()).toBe(0);
	expect((await send()).ok).toBe(true);
	expect(await queued()).toHaveLength(2);
});
