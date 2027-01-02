import { randomBytes, randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { CONTENT_LIMITS } from "../../src/domain/content-limits.ts";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";
import {
	REFUSED_EDIT_LIMITS,
	type RefusedEditList,
} from "../../src/domain/refused-edit.ts";

// The real push handler and routes, under a role that row security applies to.
vi.mock("../../src/server/ctx.ts", async (original) => ({
	...(await original<typeof import("../../src/server/ctx.ts")>()),
	ctxFromAuthHeader: async (header: string | null) =>
		header ? { id: header } : undefined,
}));

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const admin = new Pool({ connectionString: databaseURL });
const suffix = randomBytes(8).toString("hex");
const role = `refused_${suffix}`;
const upstream = `refused_${suffix}`;
const password = randomBytes(32).toString("hex");
const users: string[] = [];
const origin = "http://localhost:3000";
const previousURL = process.env.BETTER_AUTH_URL;
let app: typeof import("../../src/server/index.ts").app;
let auth: typeof import("../../src/auth/auth.ts").auth;
let createSession: typeof import("../../src/auth/auth.ts").createNativeExchangeSession;
let runtime: Pool;

beforeAll(async () => {
	await admin.query(`
		create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
		create schema "${upstream}";
		create table "${upstream}".clients ("clientGroupID" text, "clientID" text, "lastMutationID" bigint, primary key ("clientGroupID", "clientID"));
		create table "${upstream}".mutations ("clientGroupID" text, "clientID" text, "mutationID" bigint, result json, primary key ("clientGroupID", "clientID", "mutationID"));
		grant usage on schema public, "${upstream}" to "${role}";
		grant select, insert, update, delete on all tables in schema public, "${upstream}" to "${role}";
		grant execute on function public.prune_refused_edits() to "${role}";
	`);
	const url = new URL(databaseURL);
	url.username = role;
	url.password = password;
	process.env.DATABASE_URL = url.toString();
	process.env.BETTER_AUTH_URL = origin;
	({ auth, createNativeExchangeSession: createSession } = await import(
		"../../src/auth/auth.ts"
	));
	({ app } = await import("../../src/server/index.ts"));
	({ pool: runtime } = await import("../../src/db/client.ts"));
	const { rows } = await runtime.query(
		"select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
	);
	expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
	process.env.DATABASE_URL = databaseURL;
	if (previousURL === undefined) delete process.env.BETTER_AUTH_URL;
	else process.env.BETTER_AUTH_URL = previousURL;
	await runtime?.end();
	await admin.query(
		"delete from task where list_id in (select l.id from list l join workspace w on w.id = l.workspace_id where w.owner_id = any($1))",
		[users],
	);
	await admin.query(
		"delete from list where workspace_id in (select id from workspace where owner_id = any($1))",
		[users],
	);
	await admin.query(
		"delete from membership where workspace_id in (select id from workspace where owner_id = any($1))",
		[users],
	);
	await admin.query("delete from workspace where owner_id = any($1)", [users]);
	await admin.query('delete from "user" where id = any($1)', [users]);
	await admin.query(`drop schema "${upstream}" cascade`);
	await admin.query(`drop owned by "${role}"`);
	await admin.query(`drop role "${role}"`);
	await admin.end();
});

async function person() {
	const userId = `refused-${randomUUID()}`;
	users.push(userId);
	await admin.query(
		'insert into "user" (id, name, email, email_verified) values ($1, $1, $2, true)',
		[userId, `${userId}@example.test`],
	);
	const session = await createSession(userId);
	const context = await auth.$context;
	const signature = await makeSignature(session.token, context.secret);
	const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
	const workspaceId = `space-${randomUUID()}`;
	const listId = `list-${randomUUID()}`;
	const taskId = `task-${randomUUID()}`;
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ($1, 'Own', $2, 'shared')",
		[workspaceId, userId],
	);
	await admin.query(
		"insert into membership (id, user_id, workspace_id, role) values ($1, $2, $3, 'owner')",
		[randomUUID(), userId, workspaceId],
	);
	await admin.query(
		"insert into list (id, workspace_id, owner_id, title, kind, sort_key) values ($1, $2, $3, 'Own', 'tasks', 'a0')",
		[listId, workspaceId, userId],
	);
	await admin.query(
		"insert into task (id, list_id, title, sort_key) values ($1, $2, 'Original', 'a0')",
		[taskId, listId],
	);
	return { userId, cookie, taskId, workspaceId };
}
type Person = Awaited<ReturnType<typeof person>>;

type Edit = { name?: string; args: unknown };
function pushBody(edits: Edit[], first = 1, clientID: string = randomUUID()) {
	return {
		clientGroupID: `group-${clientID}`,
		pushVersion: 1,
		timestamp: Date.now(),
		requestID: randomUUID(),
		mutations: edits.map(({ name = "task.update", args }, index) => ({
			type: "custom",
			id: first + index,
			clientID,
			name,
			args: [args],
			timestamp: Date.now(),
		})),
	};
}
async function push(who: Person, body: ReturnType<typeof pushBody>) {
	const response = await app.handle(
		new Request(`${origin}/api/zero/mutate?schema=${upstream}&appID=ditero`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: who.userId,
			},
			body: JSON.stringify(body),
		}),
	);
	expect(response.status).toBe(200);
	const { mutations } = (await response.json()) as {
		mutations: { result: { error?: string } }[];
	};
	return mutations.map(({ result }) => result.error ?? "ok");
}

function call(
	who: Person | null,
	path: string,
	init: { headers?: Record<string, string>; body?: unknown } = {},
) {
	return app.handle(
		new Request(`${origin}${path}`, {
			method: init.body === undefined ? "GET" : "POST",
			headers: {
				...(who ? { cookie: who.cookie } : {}),
				...(init.body === undefined
					? {}
					: { "content-type": "application/json", origin }),
				...init.headers,
			},
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
		}),
	);
}
async function list(who: Person) {
	const response = await call(who, "/api/refused-edits");
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return (await response.json()) as RefusedEditList;
}
const dismiss = async (who: Person, id: string) =>
	(await call(who, "/api/refused-edits/dismiss", { body: { id } })).json();

const stored = async (who: Person) =>
	(
		await admin.query(
			"select * from refused_edit where user_id = $1 order by mutation_id",
			[who.userId],
		)
	).rows;

test("private IDs are refused without retaining text on the push path", async () => {
	const [author, other] = [await person(), await person()];
	const privateId = `${PRIVATE_ID_PREFIX}task`;
	const canary = "Plein texte - 赤";
	const oldClientTitle = `${PRIVATE_ID_PREFIX} is part of this title`;
	const body = pushBody([
		{ args: { id: privateId, title: canary } },
		{
			name: `task.annotate-${canary}`,
			args: { target: { refs: [privateId] }, notes: canary },
		},
		{ args: { id: [{ taskId: privateId }], title: canary } },
		{
			name: "userPref.set",
			args: { homeViewRef: `dashboard:${privateId}` },
		},
		{ args: { id: author.taskId, title: oldClientTitle } },
		{ args: { id: other.taskId, title: oldClientTitle } },
	]);
	const expected = ["app", "app", "app", "app", "ok", "app"];
	expect(await push(author, body)).toEqual(expected);
	expect(await push(author, body)).toEqual(Array(6).fill("alreadyProcessed"));
	expect(
		(
			await admin.query(
				`select result from "${upstream}".mutations where "clientGroupID" = $1 and "mutationID" = 2`,
				[body.clientGroupID],
			)
		).rows,
	).toEqual([
		{
			result: expect.objectContaining({
				error: "app",
				message: "access denied: reserved ID [code:denied]",
			}),
		},
	]);
	expect(await stored(author)).toEqual([
		expect.objectContaining({
			mutation_id: "6",
			args: { title: oldClientTitle },
		}),
	]);
	expect((await list(author)).edits).toEqual([
		expect.objectContaining({
			fields: [{ field: "title", text: oldClientTitle }],
		}),
	]);
	expect(
		(await admin.query("select title from task where id = $1", [author.taskId]))
			.rows,
	).toEqual([{ title: oldClientTitle }]);
});

test("keeps the text of a refused edit, once, and nothing of an accepted one", async () => {
	const [author, owner] = [await person(), await person()];
	const body = pushBody([
		{ args: { id: owner.taskId, title: "Buy tea", notes: "green" } },
		{ args: { id: author.taskId, title: "Accepted" } },
		{ name: "task.complete", args: { id: owner.taskId } },
		{ name: "task.annotate", args: { id: owner.taskId, notes: "From later" } },
		{
			args: { id: author.taskId, title: "x".repeat(CONTENT_LIMITS.title + 1) },
		},
		{
			name: "comment.add",
			args: { id: "c", taskId: owner.taskId, body: "a\u0000b" },
		},
	]);
	expect(await push(author, body)).toEqual([
		"app",
		"ok",
		"app",
		"app",
		"app",
		"app",
	]);
	// The client sends a push again when the answer was lost.
	await push(author, body);
	const { owner: listed, edits } = await list(author);
	expect(listed).toBe(author.userId);
	expect(
		edits
			.map(({ mutator, reason, limit, fields }) => ({
				mutator,
				reason,
				limit,
				fields,
			}))
			.reverse(),
	).toEqual([
		{
			mutator: "task.update",
			reason: "denied",
			limit: null,
			fields: [
				{ field: "title", text: "Buy tea" },
				{ field: "notes", text: "green" },
			],
		},
		{
			mutator: "task.annotate",
			reason: "unsupported",
			limit: null,
			fields: [{ field: "notes", text: "From later" }],
		},
		{
			mutator: "task.update",
			reason: "content_limit",
			limit: { unit: "characters", count: CONTENT_LIMITS.title },
			fields: [{ field: "title", text: "x".repeat(CONTENT_LIMITS.title + 1) }],
		},
		expect.objectContaining({
			mutator: "comment.add",
			fields: [{ field: "body", text: "a\u0000b" }],
		}),
	]);
	const rows = await stored(author);
	expect(rows).toHaveLength(4);
	expect(JSON.stringify(rows)).not.toContain("access denied");
	expect(await stored(owner)).toEqual([]);
});

test("keeps the names and template outline of newly supported refusals in the existing store", async () => {
	const [author, owner] = [await person(), await person()];
	const workspaceId = owner.workspaceId;
	const rows = [
		{
			name: "dashboard.create",
			args: {
				id: randomUUID(),
				name: "Overview",
				scope: "workspace",
				workspaceId,
				panels: [],
				sortKey: "a0",
			},
		},
		{
			name: "dashboard.update",
			args: { id: randomUUID(), name: "New overview" },
		},
		{
			name: "template.instantiateList",
			args: {
				templateId: randomUUID(),
				listId: randomUUID(),
				name: "Trip",
				workspaceId,
				sortKey: "a0",
			},
		},
		{
			name: "template.instantiateContent",
			args: {
				listId: randomUUID(),
				name: "Packing list",
				workspaceId,
				sortKey: "a0",
				content: {
					kind: "list",
					token: "secret-token",
					tasks: [
						{
							title: "Pack socks",
							key: "secret-key",
							notes: { ciphertext: "secret-ciphertext" },
						},
					],
				},
			},
		},
		{
			name: "workspace.create",
			args: { id: randomUUID(), membershipId: "invalid", name: "Group trip" },
		},
	];
	expect(await push(author, pushBody(rows))).toEqual(rows.map(() => "app"));
	expect(
		(await stored(author)).map(({ mutator, args }) => ({ mutator, args })),
	).toEqual(
		rows.map(({ name, args }, i) => ({
			mutator: name,
			args:
				i === 3
					? { name: args.name, content: { tasks: [{ title: "Pack socks" }] } }
					: { name: args.name },
		})),
	);
	expect(
		(await list(author)).edits
			.map(({ mutator, fields }) => ({ mutator, fields }))
			.reverse(),
	).toEqual(
		rows.map(({ name, args }, i) => ({
			mutator: name,
			fields: [
				{ field: "name", text: args.name },
				...(i === 3 ? [{ field: "content", text: "- Pack socks" }] : []),
			],
		})),
	);
});

test("a raise that was queued for sync is refused and listed, and works once confirmed", async () => {
	const owner = await person();
	const member = await person();
	const id = `member-${randomUUID()}`;
	await admin.query(
		"insert into membership (id, user_id, workspace_id, role) values ($1, $2, $3, 'member')",
		[id, member.userId, owner.workspaceId],
	);
	const role = async () =>
		(await admin.query("select role from membership where id = $1", [id]))
			.rows[0].role;
	const edit = (role: string) => ({
		name: "membership.setRole",
		args: { id, role },
	});
	expect(await push(owner, pushBody([edit("admin"), edit("viewer")]))).toEqual([
		"app",
		"ok",
	]);
	expect(await role()).toBe("viewer");
	expect((await list(owner)).edits).toMatchObject([
		{
			mutator: "membership.setRole",
			reason: "role_confirmation_required",
			fields: [],
		},
	]);

	const secret = "pw-123456";
	const context = await auth.$context;
	await admin.query(
		`insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at)
		 values ($1, $2, 'credential', $2, $3, now(), now())`,
		[randomUUID(), owner.userId, await context.password.hash(secret)],
	);
	const raise = (cookie = owner.cookie) =>
		call(owner, "/api/membership/role", {
			headers: { cookie },
			body: { id, role: "admin" },
		});
	const refused = await raise();
	expect(refused.status).toBe(403);
	expect(await refused.json()).toMatchObject({
		code: "PASSWORD_CONFIRMATION_REQUIRED",
	});
	expect(await role()).toBe("viewer");
	const confirmed = await call(owner, "/api/auth/confirm-sign-in-factor", {
		body: { action: "raise-member-role", password: secret },
	});
	expect(confirmed.status, await confirmed.clone().text()).toBe(200);
	const proof = confirmed.headers
		.getSetCookie()
		.map((line) => line.split(";", 1)[0])
		.join("; ");
	const raised = await raise(`${owner.cookie}; ${proof}`);
	expect(raised.status, await raised.clone().text()).toBe(200);
	expect(await role()).toBe("admin");
});

test("another user can neither read nor dismiss a row, in the routes or in SQL", async () => {
	const [author, other] = [await person(), await person()];
	await push(
		author,
		pushBody([{ args: { id: other.taskId, title: "Private words" } }]),
	);
	const [{ id }] = (await list(author)).edits;
	expect((await list(other)).edits).toEqual([]);
	expect(await dismiss(other, id)).toEqual({ dismissed: false });

	const as = async <T>(userId: string, run: (client: PoolClient) => T) => {
		const client = await runtime.connect();
		try {
			await client.query("begin");
			await client.query("select set_config('ditero.user_id', $1, true)", [
				userId,
			]);
			return await run(client);
		} finally {
			await client.query("rollback");
			client.release();
		}
	};
	const count = async (userId: string, sql: string) =>
		as(userId, async (client) => (await client.query(sql, [id])).rowCount);
	const select = "select 1 from refused_edit where id = $1";
	const remove = "delete from refused_edit where id = $1";
	expect(await count(other.userId, select)).toBe(0);
	expect(await count(other.userId, remove)).toBe(0);
	expect(await count(author.userId, select)).toBe(1);
	expect((await runtime.query(select, [id])).rowCount).toBe(0);
	await expect(
		as(other.userId, (client) =>
			client.query(
				"insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args_bytes, reason) values ($1, $2, 'c', 1, 'task.update', 0, 'other')",
				[randomUUID(), author.userId],
			),
		),
	).rejects.toMatchObject({ code: "42501" });

	expect(await dismiss(author, id)).toEqual({ dismissed: true });
	expect(await dismiss(author, id)).toEqual({ dismissed: false });
	expect((await list(author)).edits).toEqual([]);
});

test("refuses callers without a session, from another site, or with a bad request", async () => {
	const author = await person();
	const path = "/api/refused-edits";
	const elsewhere = { origin: "https://elsewhere.example" };
	const post = `${path}/dismiss`;
	const statuses = await Promise.all([
		call(null, path),
		call(null, post, { body: { id: "x" } }),
		call(author, path, { headers: elsewhere }),
		call(author, post, { body: { id: "x" }, headers: elsewhere }),
		call(author, `${path}?user=${author.userId}`),
		call(author, post, { body: { id: 7 } }),
		call(author, post, { body: [] }),
	]);
	expect(statuses.map(({ status }) => status)).toEqual([
		401, 401, 403, 403, 400, 400, 400,
	]);
});

test("answers an unchanged list without its text", async () => {
	const [author, other] = [await person(), await person()];
	const refuse = (title: string) =>
		push(author, pushBody([{ args: { id: other.taskId, title } }]));
	await refuse("One");
	const etag = (await call(author, "/api/refused-edits")).headers.get("etag");
	expect(etag).toBeTruthy();
	const again = () =>
		call(author, "/api/refused-edits", {
			headers: { "if-none-match": etag ?? "" },
		});
	expect((await again()).status).toBe(304);
	await refuse("Two");
	expect((await again()).status).toBe(200);
});

test("keeps a row without text above each limit and nothing above the last", async () => {
	const [author, other] = [await person(), await person()];
	const fill = (rows: number, args: string | null, bytes: number) =>
		admin.query(
			`insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args, args_bytes, reason)
			 select gen_random_uuid()::text, $1, 'fill', n, 'task.update', $3::json, $4, 'other'
			 from generate_series(1, $2::int) n`,
			[author.userId, rows, args, bytes],
		);
	const clear = () =>
		admin.query("delete from refused_edit where user_id = $1", [author.userId]);
	const refuse = async (title: string) => {
		const body = pushBody([{ args: { id: other.taskId, title } }]);
		expect(await push(author, body)).toEqual(["app"]);
		const { rows } = await admin.query(
			"select args is not null as kept, args_bytes from refused_edit where client_id = $1",
			[body.mutations[0].clientID],
		);
		return rows[0]?.kept ?? "no row";
	};
	expect(await refuse("x".repeat(REFUSED_EDIT_LIMITS.rowBytes))).toBe(false);
	expect((await list(author)).edits[0].fields).toBeNull();

	await clear();
	await fill(REFUSED_EDIT_LIMITS.rows - 1, "{}", 2);
	expect([await refuse("100th"), await refuse("101st")]).toEqual([true, false]);

	await clear();
	await fill(1, "{}", REFUSED_EDIT_LIMITS.userBytes - 1000);
	expect([await refuse("x".repeat(1000)), await refuse("small")]).toEqual([
		false,
		true,
	]);

	await clear();
	await fill(REFUSED_EDIT_LIMITS.totalRows, null, 0);
	expect(await refuse("Too many")).toBe("no row");

	// Expired rows are hidden from the list, so they cannot be dismissed.
	await admin.query(
		"update refused_edit set created_at = now() - interval '31 days', args = '{}' where user_id = $1",
		[author.userId],
	);
	expect(await refuse("After the sweep was late")).toBe(true);
});

test("refused raises take no room from text, and only so many are kept", async () => {
	const [author, other] = [await person(), await person()];
	const fill = (from: number, to: number, mutator: string, args: unknown) =>
		admin.query(
			`insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args, args_bytes, reason)
			 select gen_random_uuid()::text, $1, 'fill', n, $4, $5::json, 0, 'other' from generate_series($2::int, $3::int) n`,
			[author.userId, from, to, mutator, args],
		);
	const id = randomUUID();
	await admin.query(
		"insert into membership (id, user_id, workspace_id, role) values ($1, $2, $3, 'member')",
		[id, other.userId, author.workspaceId],
	);
	const raise = { name: "membership.setRole", args: { id, role: "admin" } };
	const title = (text: string) => ({
		args: { id: other.taskId, title: text },
	});
	const raises = async () =>
		(await list(author)).edits.filter(({ mutator }) => mutator === raise.name);

	await fill(2, REFUSED_EDIT_LIMITS.rows, "task.update", "{}");
	await push(author, pushBody([raise, title("100th")]));
	expect(
		(await list(author)).edits.find(({ mutator }) => mutator === "task.update")
			?.fields,
	).toEqual([{ field: "title", text: "100th" }]);
	expect(await raises()).toMatchObject([{ fields: [] }]);
	expect(
		(await stored(author)).find(({ mutator }) => mutator === raise.name),
	).toMatchObject({ args: null, args_bytes: 0 });

	const { roleRows, totalRows } = REFUSED_EDIT_LIMITS;
	await push(author, pushBody(Array(roleRows + 1).fill(raise)));
	expect(await raises()).toHaveLength(roleRows);

	// A full list of other edits does not hide a raise, nor the other way round.
	await admin.query("delete from refused_edit where user_id = $1", [
		author.userId,
	]);
	await fill(1, totalRows - 1, "task.update", null);
	await push(author, pushBody([raise, title("Last")]));
	expect(await raises()).toHaveLength(1);
	expect(await stored(author)).toHaveLength(totalRows + 1);
});

test("counts a refusal that another push is still recording", async () => {
	const [author, other] = [await person(), await person()];
	const insert = `insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args, args_bytes, reason)
		select gen_random_uuid()::text, $1, 'fill', n, 'task.update', '{}', 2, 'other' from generate_series($2::int, $3::int) n`;
	await admin.query(insert, [author.userId, 2, REFUSED_EDIT_LIMITS.rows]);
	const first = await admin.connect();
	try {
		await first.query("begin");
		await first.query('select 1 from "user" where id = $1 for no key update', [
			author.userId,
		]);
		await first.query(insert, [author.userId, 1, 1]);
		const body = pushBody([{ args: { id: other.taskId, title: "101st" } }]);
		const pushed = push(author, body);
		await Promise.race([
			pushed,
			new Promise((resolve) => setTimeout(resolve, 500)),
		]);
		await first.query("commit");
		expect(await pushed).toEqual(["app"]);
	} finally {
		first.release(true);
	}
	const rows = await stored(author);
	expect(rows).toHaveLength(REFUSED_EDIT_LIMITS.rows + 1);
	expect(rows.filter(({ args }) => args !== null)).toHaveLength(
		REFUSED_EDIT_LIMITS.rows,
	);
});

test("keeps one row when the sync server forgot the edit and gets it again", async () => {
	const [author, other] = [await person(), await person()];
	const body = pushBody([{ args: { id: other.taskId, title: "Once" } }]);
	await push(author, body);
	for (const table of ["clients", "mutations"])
		await admin.query(
			`delete from "${upstream}".${table} where "clientID" = $1`,
			[body.mutations[0].clientID],
		);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await push(author, body)).toEqual(["app"]);
	expect(await stored(author)).toHaveLength(1);
	expect(log).not.toHaveBeenCalled();
});

test("a fault while storing keeps the queue moving and the text out of the log", async () => {
	const [author, other] = [await person(), await person()];
	const secret = `Secret ${randomUUID()}`;
	const logged: unknown[] = [];
	for (const level of ["error", "warn", "info", "log", "debug"] as const)
		vi.spyOn(console, level).mockImplementation((...args) => {
			logged.push(args);
		});
	await admin.query(`revoke insert on refused_edit from "${role}"`);
	try {
		expect(
			await push(
				author,
				pushBody([
					{ args: { id: other.taskId, title: secret } },
					{ args: { id: author.taskId, title: "Next in line" } },
				]),
			),
		).toEqual(["app", "ok"]);
	} finally {
		await admin.query(`grant insert on refused_edit to "${role}"`);
	}
	expect(await stored(author)).toEqual([]);
	expect(logged).toContainEqual([
		"refused edits: could not keep an edit",
		{ mutator: "task.update", code: "42501" },
	]);
	expect(JSON.stringify(logged)).not.toContain(secret);
	const { rows } = await admin.query("select title from task where id = $1", [
		author.taskId,
	]);
	expect(rows).toEqual([{ title: "Next in line" }]);
});

test("removes rows after 30 days, and hides them until then", async () => {
	const [author, other] = [await person(), await person()];
	await push(
		author,
		pushBody(
			["Expired", "Kept"].map((title) => ({
				args: { id: other.taskId, title },
			})),
		),
	);
	await admin.query(
		"update refused_edit set created_at = now() - interval '31 days' where user_id = $1 and mutation_id = 1",
		[author.userId],
	);
	const titles = (await list(author)).edits.map(({ fields }) => fields);
	expect(titles).toEqual([[{ field: "title", text: "Kept" }]]);
	const { sweepRefusedEdits } = await import(
		"../../src/server/refused-edits.ts"
	);
	const client = await runtime.connect();
	try {
		expect(await sweepRefusedEdits(client)).toBeGreaterThanOrEqual(1);
	} finally {
		client.release();
	}
	expect((await stored(author)).map((row) => row.mutation_id)).toEqual(["2"]);
});

test("keeps nothing for an account that is being deleted", async () => {
	const [author, other] = [await person(), await person()];
	await admin.query('update "user" set deleted_at = now() where id = $1', [
		author.userId,
	]);
	await push(
		author,
		pushBody([{ args: { id: other.taskId, title: "Too late" } }]),
	);
	expect(await stored(author)).toEqual([]);
});
