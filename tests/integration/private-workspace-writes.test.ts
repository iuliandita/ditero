import { randomBytes, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { makeSignature } from "better-auth/crypto";
import { Pool } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
	vi,
} from "vitest";
import {
	deriveTextKey,
	openText,
	type SealedTextField,
	sealText,
} from "../../src/domain/e2e/text.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import { DAILY_RRULE } from "../../src/domain/recurrence.ts";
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
		 row_security_active('workspace_key') as key_rls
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
			...ref(id, version),
			listId,
			parentId,
			sortKey: "a0",
			title: await text("task.title", id, "Task", version),
		};
	};
	return { workspaceId, key, ref, text, list, task };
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
	const response = sendPush(
		token,
		JSON.stringify({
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
		}),
	);
	return { response, clientID, clientGroupID };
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

test("writes all seven operations under RLS, retaining versions and ciphertext through a move", async () => {
	const { userId, token } = await actor();
	const w = await space(userId, [1, 2]);
	await admin.query(
		"update workspace set rotation_required = true where id = $1",
		[w.workspaceId],
	);
	const list = await w.list("habits", 1);
	const destination = await w.list();
	const parent = {
		...(await w.task(list.id, null, 1)),
		dueAt: 1234,
		dueAllDay: true,
		priority: 2,
	};
	const child = await w.task(list.id, parent.id);
	const childNotes = await w.text("task.notes", child.id, "Note");
	expect(
		await push(
			token,
			edit("privateList.create", list),
			edit("privateList.create", list),
			edit("privateList.create", destination),
			edit("privateTask.create", parent),
			edit("privateTask.create", { ...child, notes: childNotes }),
			edit("privateTask.create", parent),
		),
	).toEqual([{}, {}, {}, {}, {}, {}]);
	expect(await storedList(list.id)).toMatchObject({
		workspace_id: w.workspaceId,
		owner_id: userId,
		folder_id: null,
		icon: null,
		title: list.title,
		kind: "habits",
		completed_display: "sink",
	});
	expect(await storedTask(parent.id)).toMatchObject({
		title: parent.title,
		rrule: DAILY_RRULE,
		recurrence_anchor_at: new Date(1234),
		recurrence_consumed: 0,
		priority: 2,
		due_all_day: true,
		done: false,
		created_at: expect.any(Date),
		has_import_activation: false,
		reminder_time: null,
		fallback_user_id: null,
		urgent: false,
	});
	expect(await storedTask(child.id)).toMatchObject({
		rrule: null,
		parent_id: parent.id,
		due_at: null,
		priority: 0,
		due_all_day: false,
		notes: childNotes,
		quantity: null,
		unit: null,
		category: null,
	});
	const renamed = await w.text("list.title", list.id, "Renamed");
	const rule = "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE";
	const quantity = await w.text("task.quantity", child.id, "1");
	const unit = await w.text("task.unit", child.id, "kg");
	const category = await w.text("task.category", child.id, "Food");
	expect(
		await push(
			token,
			edit("privateList.update", {
				...w.ref(list.id),
				title: renamed,
				sortKey: "a3",
				completedDisplay: "hide",
			}),
			edit("privateTask.update", {
				...w.ref(parent.id),
				rrule: rule,
				recurrenceRelative: true,
				dueAt: 2345,
			}),
			edit("privateTask.update", {
				...w.ref(child.id),
				notes: null,
				quantity,
				unit,
				category,
				done: false,
			}),
			edit("privateTask.move", {
				...w.ref(child.id),
				listId: destination.id,
				sortKey: "a0",
			}),
			edit("privateTask.move", {
				...w.ref(child.id),
				listId: list.id,
				sortKey: "a1",
			}),
			edit("privateTask.move", {
				...w.ref(parent.id),
				listId: destination.id,
				sortKey: "a2",
			}),
		),
	).toEqual([{}, {}, {}, denied, {}, {}]);
	expect(await storedList(list.id)).toMatchObject({
		title: renamed,
		completed_display: "hide",
		sort_key: "a3",
	});
	expect(await storedTask(parent.id)).toMatchObject({
		list_id: destination.id,
		title: parent.title,
		rrule: rule,
		recurrence_relative: true,
		recurrence_anchor_at: new Date(2345),
		recurrence_consumed: 0,
		sort_key: "a2",
	});
	const moved = await storedTask(child.id);
	expect(moved).toMatchObject({
		list_id: destination.id,
		parent_id: parent.id,
		title: child.title,
		sort_key: "a1",
		notes: null,
		quantity,
		unit,
		category,
	});
	expect(await openText(moved.title, w.key, "task.title", child.id)).toBe(
		"Task",
	);
	expect(
		await push(token, edit("privateTask.delete", w.ref(parent.id))),
	).toEqual([{}]);
	expect(await storedTask(child.id)).toBeUndefined();
	const next = await w.task(destination.id);
	const nextChild = await w.task(destination.id, next.id);
	expect(
		await push(
			token,
			edit("privateTask.create", next),
			edit("privateTask.create", nextChild),
			edit("privateList.delete", w.ref(destination.id)),
		),
	).toEqual([{}, {}, {}]);
	expect(await storedList(destination.id)).toBeUndefined();
	expect(await storedTask(next.id)).toBeUndefined();
	expect(await storedTask(nextChild.id)).toBeUndefined();
	expect(await storedList(list.id)).toBeDefined();
	for (const table of [
		"task_notification_activation",
		"task_notification_recipient",
		"notification_outbox",
		"reminder_state",
		"attachment",
		"karma_event",
		"karma",
		"habit_log",
		"task_completion_event",
	])
		expect(
			(await admin.query(`select count(*)::int as count from ${table}`)).rows,
			table,
		).toEqual([{ count: 0 }]);
});

test.each([
	"browser open",
	"browser closed",
	"native",
] as const)("%s processes a mixed push with the right writes and final mutation ID", async (mode) => {
	release.open = mode !== "browser closed";
	const who = await actor(mode === "native" ? "native" : "browser");
	const w = await space(who.userId);
	const list = await w.list();
	const task = await w.task(list.id);
	const legacyWorkspace = randomUUID();
	const legacyList = randomUUID();
	const legacyTask = randomUUID();
	await admin.query(
		"insert into workspace (id, owner_id, kind, name) values ($1, $2, 'shared', 'Ordinary')",
		[legacyWorkspace, who.userId],
	);
	await admin.query(
		"insert into membership (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')",
		[randomUUID(), legacyWorkspace, who.userId],
	);
	const batch = [
		edit("privateList.create", list),
		edit("list.create", {
			id: legacyList,
			workspaceId: legacyWorkspace,
			title: "Ordinary list",
			kind: "tasks",
			sortKey: "a0",
		}),
		edit("privateTask.create", task),
		edit("task.create", {
			id: legacyTask,
			listId: legacyList,
			title: "Ordinary task",
			sortKey: "a0",
		}),
		edit("task.update", { id: task.id, title: "No overwrite" }),
		edit("privateTask|update", { ...w.ref(task.id), sortKey: "a1" }),
		edit("privateList.update", { ...w.ref(list.id), completedDisplay: "hide" }),
		edit("privateTask.update", { ...w.ref(task.id), priority: 3 }),
		edit("privateTask.move", {
			...w.ref(task.id),
			listId: list.id,
			sortKey: "a2",
		}),
		edit("privateTask.delete", w.ref(task.id)),
		edit("privateList.delete", w.ref(list.id)),
	];
	const allowed = mode === "browser open";
	expect(await push(who.token, ...batch)).toEqual([
		allowed ? {} : denied,
		{},
		allowed ? {} : denied,
		{},
		{ ...denied, message: "access denied: reserved ID [code:denied]" },
		denied,
		...Array.from({ length: 5 }, () => (allowed ? {} : denied)),
	]);
	expect(await storedList(list.id)).toBeUndefined();
	expect(await storedTask(task.id)).toBeUndefined();
	expect(await storedTask(legacyTask)).toMatchObject({
		list_id: legacyList,
		title: "Ordinary task",
	});
	expect(
		(await admin.query("select count(*)::int as count from refused_edit")).rows,
	).toEqual([{ count: 0 }]);
	if (mode === "native") {
		const now = Math.floor(Date.now() / 1000);
		const { token } = await auth.api.signJWT({
			body: {
				payload: {
					sub: who.userId,
					sid: who.sessionId,
					authKind: "browser",
					iat: now,
					exp: now + 60,
				},
			},
		});
		const linked = request(token, batch);
		expect((await linked.response).status).toBe(401);
		expect(
			(
				await admin.query(
					`select 1 from "${role}".clients where "clientID" = $1`,
					[linked.clientID],
				)
			).rowCount,
		).toBe(0);
	}
});

test("refuses other owners, other workspaces, the wrong grant and inconsistent task links", async () => {
	const alice = await actor();
	const bob = await actor();
	const w = await space(alice.userId);
	const another = await space(alice.userId);
	const foreign = await space(bob.userId);
	const list = await w.list();
	const otherList = await another.list();
	const foreignList = await foreign.list();
	const parent = await w.task(list.id);
	const child = await w.task(list.id, parent.id);
	const elsewhere = await another.task(otherList.id);
	expect(
		await push(
			alice.token,
			edit("privateList.create", list),
			edit("privateList.create", otherList),
			edit("privateTask.create", parent),
			edit("privateTask.create", child),
			edit("privateTask.create", elsewhere),
		),
	).toEqual([{}, {}, {}, {}, {}]);
	expect(
		await push(bob.token, edit("privateList.create", foreignList)),
	).toEqual([{}]);
	expect(
		await push(
			alice.token,
			edit("privateList.update", {
				...foreign.ref(foreignList.id),
				sortKey: "a1",
			}),
			edit("privateList.update", { ...w.ref(otherList.id), sortKey: "a1" }),
			edit("privateTask.update", { ...w.ref(elsewhere.id), priority: 2 }),
			edit("privateTask.create", {
				...(await w.task(list.id)),
				parentId: elsewhere.id,
			}),
			edit("privateTask.create", {
				...(await w.task(list.id)),
				parentId: child.id,
			}),
			edit("privateTask.move", {
				...w.ref(parent.id),
				listId: otherList.id,
				sortKey: "a1",
			}),
			edit("privateTask.move", {
				...w.ref(parent.id),
				listId: foreignList.id,
				sortKey: "a1",
			}),
			edit("privateTask.move", {
				...w.ref(parent.id),
				listId: newPrivateId(),
				sortKey: "a1",
			}),
			edit("privateList.delete", w.ref(newPrivateId())),
			edit("privateTask.delete", w.ref(newPrivateId())),
			edit("privateTask.create", await w.task(newPrivateId())),
			edit("privateTask.create", {
				...(await w.task(list.id)),
				id: elsewhere.id,
				title: await w.text("task.title", elsewhere.id, "Task"),
			}),
		),
	).toEqual([
		denied,
		missingList,
		missingTask,
		denied,
		denied,
		missingList,
		missingList,
		missingList,
		missingList,
		missingTask,
		missingList,
		denied,
	]);
	expect(await storedTask(parent.id)).toMatchObject({
		list_id: list.id,
		sort_key: "a0",
	});
	expect(await storedTask(child.id)).toMatchObject({
		list_id: list.id,
		parent_id: parent.id,
	});

	// Both foreign keys point to real rows, but they name different workspaces.
	await admin.query("delete from membership_key where workspace_id = $1", [
		w.workspaceId,
	]);
	await admin.query(
		`
		insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		select $1, $2, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by
		from membership_key where membership_id = $3
	`,
		[randomUUID(), w.workspaceId, another.workspaceId],
	);
	expect(
		await push(
			alice.token,
			edit("privateTask.update", { ...w.ref(parent.id), priority: 3 }),
		),
	).toEqual([denied]);
	expect(await storedTask(parent.id)).toMatchObject({ priority: 0 });

	// Restore the grant and use a deliberately inconsistent parent link that
	// passes the row-shape checks.
	await admin.query("delete from membership_key where membership_id = $1", [
		w.workspaceId,
	]);
	await admin.query(
		`
		insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		select $1, $2, user_id, $2, key_version, enc, ciphertext, recipient_public_key, granted_by
		from membership_key where membership_id = $3
	`,
		[randomUUID(), w.workspaceId, another.workspaceId],
	);
	await admin.query("update task set parent_id = $1 where id = $2", [
		parent.id,
		elsewhere.id,
	]);
	expect(
		await push(
			alice.token,
			edit("privateTask.delete", w.ref(parent.id)),
			edit("privateList.delete", w.ref(list.id)),
		),
	).toEqual([denied, denied]);
	expect(await storedTask(elsewhere.id)).toMatchObject({
		list_id: otherList.id,
		parent_id: parent.id,
	});
	expect(await storedTask(child.id)).toBeDefined();
	await admin.query("delete from membership where id = $1", [w.workspaceId]);
	expect(
		await push(
			alice.token,
			edit("privateList.update", {
				...w.ref(list.id),
				sortKey: "a1",
			}),
		),
	).toEqual([denied]);
});

test("an ID collision cannot overwrite an existing list or task, including concurrent creates", async () => {
	const [alice, bob] = await Promise.all([actor(), actor()]);
	const [a, b] = await Promise.all([space(alice.userId), space(bob.userId)]);
	const id = newPrivateId();
	const list = await a.list("tasks", 1, id);
	const other = await b.list("habits", 1, id);
	const decisions = await Promise.all([
		push(alice.token, edit("privateList.create", list)),
		push(bob.token, edit("privateList.create", other)),
	]);
	const resolved = [
		{ user: alice, scope: a, row: list, result: decisions[0][0] },
		{ user: bob, scope: b, row: other, result: decisions[1][0] },
	];
	const winners = resolved.filter(({ result }) => !result.error);
	expect(winners).toHaveLength(1);
	expect(resolved.filter(({ result }) => result.error)).toHaveLength(1);
	const { user, scope, row } = winners[0];
	expect(await storedList(id)).toMatchObject({
		owner_id: user.userId,
		workspace_id: scope.workspaceId,
		title: row.title,
	});
	const task = await scope.task(id);
	const conflict = {
		error: "app",
		message: "private creation conflicts with existing state",
	};
	expect(
		await push(
			user.token,
			edit("privateTask.create", task),
			edit("privateTask.create", { ...task, priority: 3 }),
			edit("privateList.create", { ...row, sortKey: "a1" }),
		),
	).toEqual([{}, conflict, conflict]);
	expect(await storedTask(task.id)).toMatchObject({
		priority: 0,
		title: task.title,
	});
	expect(await storedList(id)).toMatchObject({ sort_key: "a0" });
});

test("independently queued fields merge by arrival, with canonical recurrence and checked dates", async () => {
	const { userId, token } = await actor();
	const w = await space(userId, [1, 2]);
	const list = await w.list();
	const task = await w.task(list.id);
	expect(
		await push(
			token,
			edit("privateList.create", list),
			edit("privateTask.create", task),
		),
	).toEqual([{}, {}]);
	const laterTitle = await w.text("task.title", task.id, "Last");
	const earlierTitle = await w.text("task.title", task.id, "First", 1);
	const notes = await w.text("task.notes", task.id, "Independent notes", 1);
	const old = w.ref(task.id, 1);
	const current = w.ref(task.id);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...old, title: earlierTitle }),
		),
	).toEqual([{}]);
	expect(
		await push(token, edit("privateTask.update", { ...old, notes })),
	).toEqual([{}]);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...current, title: laterTitle }),
		),
	).toEqual([{}]);
	expect(await storedTask(task.id)).toMatchObject({ title: laterTitle, notes });

	const extremes = [-210_866_803_200_000, 8_640_000_000_000_000];
	for (const dueAt of extremes) {
		expect(
			await push(token, edit("privateTask.update", { ...current, dueAt })),
		).toEqual([{}]);
		expect((await storedTask(task.id)).due_at).toEqual(new Date(dueAt));
	}
	// These dates read back with a fraction or a millisecond off. Habits also
	// store the date as their recurrence anchor.
	const habits = await w.list("habits");
	expect(await push(token, edit("privateList.create", habits))).toEqual([{}]);
	for (const dueAt of [
		extremes[0] + 2,
		253_402_300_000_002,
		8_639_999_999_000_000,
	])
		expect(
			await push(
				token,
				edit("privateTask.create", { ...(await w.task(habits.id)), dueAt }),
			),
		).toEqual([{}]);
	const canary = "plaintext-secret-that-must-not-leak";
	const bad = [
		edit(
			"privateTask.update",
			{ ...current, title: laterTitle },
			{ notes: canary },
		),
		edit("privateTask.update", { ...current, title: canary }),
		edit("privateTask.update", { ...current, notes }),
		edit("privateTask.update", { ...current, sortKey: "a00" }),
		edit("privateTask.update", { ...current, done: true }),
		edit("privateTask.update", {
			...current,
			rrule: "FREQ=DAILY;INTERVAL=1;COUNT=2",
		}),
		edit("privateTask.update", {
			...current,
			rrule: "FREQ=DAILY;INTERVAL=1;UNTIL=20300101T000000Z",
		}),
		edit("privateTask.update", {
			...current,
			rrule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=TU,MO",
		}),
		edit("privateTask.update", {
			...current,
			rrule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,MO",
		}),
		edit("privateTask.update", { ...current, dueAt: extremes[0] - 1 }),
		edit("privateTask.update", { ...current, dueAt: extremes[1] + 1 }),
		edit("privateTask.update", { ...current, dueAt: 123.5 }),
		edit("privateTask.update", { ...current, ownerId: canary, sortKey: "a1" }),
		edit("privateTask.update", current),
	];
	const results = await push(token, ...bad);
	expect(results).toEqual(Array(bad.length).fill(invalid));
	expect(JSON.stringify(results)).not.toContain(canary);
	await admin.query(
		"update task set done = true, completed_at = now() where id = $1",
		[task.id],
	);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...current, done: false }),
			edit("privateTask.update", {
				...current,
				rrule: DAILY_RRULE,
				dueAt: 100,
			}),
		),
	).toEqual(
		Array(2).fill({ error: "app", message: "private task cannot be reopened" }),
	);
	expect(await storedTask(task.id)).toMatchObject({
		done: true,
		completed_at: expect.any(Date),
		rrule: null,
		due_at: new Date(extremes[1]),
		title: laterTitle,
		notes,
	});
});

test("the private argument limit applies per edit, and malformed push errors omit submitted data", async () => {
	const { userId, token } = await actor();
	const w = await space(userId);
	const list = await w.list();
	const first = await w.task(list.id);
	const second = await w.task(list.id);
	expect(await push(token, edit("privateList.create", list))).toEqual([{}]);
	const maxNotes = "\u{1f680}".repeat(32_768);
	const large = await Promise.all(
		[first, second].map(async (task) =>
			edit("privateTask.create", {
				...task,
				notes: await w.text("task.notes", task.id, maxNotes),
			}),
		),
	);
	expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(256 * 1024);
	expect(await push(token, ...large)).toEqual([{}, {}]);

	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const canary = "malformed-private-push";
	const bad = JSON.stringify({
		clientGroupID: randomUUID(),
		pushVersion: 1,
		timestamp: Date.now(),
		requestID: randomUUID(),
		mutations: [
			{
				type: "custom",
				name: "privateTask.create",
				args: canary,
				id: 1,
				clientID: randomUUID(),
				timestamp: Date.now(),
			},
		],
	});
	for (const body of [bad, `{"mutations":${canary}}`]) {
		const response = await sendPush(token, body);
		expect(await response.json()).toMatchObject({
			kind: "PushFailed",
			reason: "parse",
			message: "Invalid Zero push",
		});
	}
	expect(error.mock.calls).toEqual(
		Array(2).fill(["Zero push rejected malformed input", "body"]),
	);
	expect(inspect(error.mock.calls, { depth: 10 })).not.toContain(canary);
	expect(
		(await admin.query("select count(*)::int as count from task")).rows,
	).toEqual([{ count: 2 }]);
});

test.each([
	"move",
	"delete",
] as const)("concurrent %s serializes with child creation and refuses the stale list link", async (action) => {
	const { userId, token } = await actor();
	const w = await space(userId);
	const list = await w.list();
	const destination = await w.list();
	const parent = await w.task(list.id);
	const child = await w.task(list.id, parent.id);
	expect(
		await push(
			token,
			edit("privateList.create", list),
			edit("privateList.create", destination),
			edit("privateTask.create", parent),
		),
	).toEqual([{}, {}, {}]);
	const blocker = await admin.connect();
	const batches: Promise<Response>[] = [];
	try {
		await blocker.query("begin");
		await blocker.query("select id from list where id = $1 for update", [
			list.id,
		]);
		const first = request(token, [
			action === "move"
				? edit("privateTask.move", {
						...w.ref(parent.id),
						listId: destination.id,
						sortKey: "a1",
					})
				: edit("privateList.delete", w.ref(list.id)),
		]);
		batches.push(first.response);
		const waiting = async (query: string) =>
			(
				await admin.query(
					"select 1 from pg_stat_activity where application_name = $1 and wait_event_type = 'Lock' and query like $2",
					[role, query],
				)
			).rowCount;
		await expect
			.poll(() => waiting("select id from list where id = any%"))
			.toBe(1);
		const second = request(token, [edit("privateTask.create", child)]);
		batches.push(second.response);
		await expect
			.poll(() =>
				waiting('select id from "user" where id = $1 and deleted_at%'),
			)
			.toBe(1);
		await blocker.query("commit");
		expect(await outcome(first, 1)).toEqual([{}]);
		expect(await outcome(second, 1)).toEqual([
			action === "move" ? denied : missingList,
		]);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await Promise.allSettled(batches);
	}
	expect(await storedTask(child.id)).toBeUndefined();
	if (action === "move")
		expect(await storedTask(parent.id)).toMatchObject({
			list_id: destination.id,
		});
	else {
		expect(await storedTask(parent.id)).toBeUndefined();
		expect(await storedList(list.id)).toBeUndefined();
	}
});

test("records every final sealed refusal and redacts SQL errors, with no copy after success or retry", async () => {
	const { userId, token } = await actor();
	const w = await space(userId);
	const list = await w.list();
	const task = await w.task(list.id);
	const notes = await w.text(
		"task.notes",
		task.id,
		"Read this after a refusal",
	);
	const canary = "private-write-database-error-must-not-leak";
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(
			await push(
				token,
				edit("privateList.create", list),
				edit("privateTask.create", task),
			),
		).toEqual([{}, {}]);
		const missing = await w.list("tasks", 2);
		const absent = await w.task(list.id, null, 2);
		const listTitle = await w.text("list.title", list.id, "New list title", 2);
		const taskTitle = await w.text("task.title", task.id, "New task title", 2);
		expect(
			await push(
				token,
				edit("privateList.create", missing),
				edit("privateList.update", {
					...w.ref(list.id, 2),
					title: listTitle,
					sortKey: "a2",
				}),
				edit("privateTask.create", absent),
				edit("privateTask.update", {
					...w.ref(task.id, 2),
					title: taskTitle,
					notes: null,
					priority: 3,
				}),
			),
		).toEqual(Array(4).fill(denied));
		expect(await storedList(missing.id)).toBeUndefined();
		expect(await storedTask(absent.id)).toBeUndefined();

		await admin.query(`
			create sequence "${role}".write_attempt;
			grant usage on sequence "${role}".write_attempt to "${role}";
			create function "${role}".fail_private_write() returns trigger language plpgsql as $$
			begin
			 if new.sort_key = 'a4' and nextval('"${role}".write_attempt') = 1 then
			  raise exception '${canary}' using errcode = '40001', detail = new.notes;
			 end if;
			 if new.sort_key = 'a5' then
			  raise exception '${canary}' using errcode = '23514', detail = new.notes;
			 end if;
			 return new;
			end $$;
			create trigger fail_private_write before update on task
			for each row execute function "${role}".fail_private_write();
		`);
		try {
			expect(
				await push(
					token,
					edit("privateTask.update", {
						...w.ref(task.id),
						notes,
						sortKey: "a4",
					}),
					edit("privateTask.update", {
						...w.ref(task.id),
						notes,
						sortKey: "a5",
					}),
				),
			).toEqual([{}, { error: "app", message: "private write failed" }]);
			expect(
				(await admin.query(`select last_value from "${role}".write_attempt`))
					.rows,
			).toEqual([{ last_value: "2" }]);
			expect(await storedTask(task.id)).toMatchObject({
				notes,
				sort_key: "a4",
			});
		} finally {
			await admin.query("drop trigger fail_private_write on task");
			await admin.query(
				`drop function "${role}".fail_private_write(); drop sequence "${role}".write_attempt`,
			);
		}
		const retained = (
			await admin.query(
				"select mutator, args from refused_edit where user_id = $1 order by created_at, mutation_id",
				[userId],
			)
		).rows;
		expect(retained).toEqual([
			{
				mutator: "privateList.create",
				args: {
					...w.ref(missing.id, 2),
					fields: { "list.title": missing.title },
				},
			},
			{
				mutator: "privateList.update",
				args: { ...w.ref(list.id, 2), fields: { "list.title": listTitle } },
			},
			{
				mutator: "privateTask.create",
				args: {
					...w.ref(absent.id, 2),
					fields: { "task.title": absent.title },
				},
			},
			{
				mutator: "privateTask.update",
				args: { ...w.ref(task.id, 2), fields: { "task.title": taskTitle } },
			},
			{
				mutator: "privateTask.update",
				args: { ...w.ref(task.id), fields: { "task.notes": notes } },
			},
		]);
		const logged = inspect([warn.mock.calls, error.mock.calls], {
			depth: 12,
			maxArrayLength: null,
			maxStringLength: null,
		});
		for (const value of [
			canary,
			notes,
			missing.title,
			listTitle,
			absent.title,
			taskTitle,
		])
			expect(logged).not.toContain(value);
	} finally {
		warn.mockRestore();
		error.mockRestore();
	}
});

test("a failed write logs which constraint refused it, without the row", async () => {
	const { userId, token } = await actor();
	const w = await space(userId);
	const list = await w.list();
	const task = await w.task(list.id);
	const workspaceId = randomUUID();
	const standardList = randomUUID();
	const standardTask = randomUUID();
	await admin.query(
		"insert into workspace (id, owner_id, kind, name) values ($1, $2, 'shared', 'Ordinary')",
		[workspaceId, userId],
	);
	await admin.query(
		"insert into membership (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')",
		[randomUUID(), workspaceId, userId],
	);
	expect(
		await push(
			token,
			edit("privateList.create", list),
			edit("privateTask.create", task),
			edit("list.create", {
				id: standardList,
				workspaceId,
				title: "Ordinary list",
				kind: "tasks",
				sortKey: "a0",
			}),
			edit("task.create", {
				id: standardTask,
				listId: standardList,
				title: "Ordinary task",
				sortKey: "a0",
			}),
		),
	).toEqual([{}, {}, {}, {}]);
	const canary = "standard-notes-must-not-reach-the-log";
	const notes = await w.text("task.notes", task.id, "Sealed notes");
	const calls: unknown[][] = [];
	for (const level of ["debug", "info", "warn", "error"] as const)
		vi.spyOn(console, level).mockImplementation((...args) => {
			calls.push(args);
		});
	await admin.query(
		"alter table task add constraint fixture_sort_key check (sort_key <> 'a5')",
	);
	try {
		const results = await push(
			token,
			edit("task.update", { id: standardTask, notes: canary, sortKey: "a5" }),
			edit("privateTask.update", { ...w.ref(task.id), notes, sortKey: "a5" }),
		);
		expect(results.map(({ error }) => error)).toEqual(["app", "app"]);
	} finally {
		await admin.query("alter table task drop constraint fixture_sort_key");
	}
	expect(calls).toContainEqual([
		"private write failed",
		{
			mutator: "privateTask.update",
			code: "23514",
			constraint: "fixture_sort_key",
		},
	]);
	const logged = inspect(calls, {
		depth: 12,
		maxArrayLength: null,
		maxStringLength: null,
	});
	expect(logged).toContain("violates check constraint");
	expect(logged).not.toContain(canary);
	expect(logged).not.toContain(notes);
});
