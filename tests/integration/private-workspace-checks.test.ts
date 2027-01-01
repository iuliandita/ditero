import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { deriveTextKey, sealText } from "../../src/domain/e2e/text.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";

const databaseURL = process.env.DATABASE_URL;
if (
	!databaseURL ||
	process.env.NODE_ENV !== "test" ||
	new URL(databaseURL).pathname !== "/ditero_e2e"
)
	throw new Error("Explicit integration database required");

const pool = new Pool({ connectionString: databaseURL });
const account = "dpriv1-checks-account";
const otherAccount = "checks-other";
const workspace = newPrivateId();
const otherWorkspace = newPrivateId();
const list = newPrivateId();
const task = newPrivateId();
const child = newPrivateId();
const log = newPrivateId();
const award = newPrivateId();
const sparePrivate = newPrivateId();
const standardWorkspace = "checks-space";
const standardList = "checks-list";
const standardTask = "checks-task";
let client: PoolClient;

beforeAll(async () => {
	client = await pool.connect();
	await client.query("begin");
	const runtimeRole = await client.query(
		"select 1 from pg_roles where rolname = 'ditero_runtime'",
	);
	if (runtimeRole.rowCount === 0) {
		// The stock integration image has no deployment roles. Roll back this fixture role.
		await client.query(`
			create role ditero_runtime nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
			grant usage on schema public to ditero_runtime;
			grant select, insert, update, delete on all tables in schema public to ditero_runtime;
		`);
	}
	await client.query("set local role ditero_runtime");
	await client.query("select set_config('ditero.user_id', $1, true)", [
		account,
	]);
	expect(
		(
			await client.query(`
		select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user
	`)
		).rows,
	).toEqual([
		{ rolname: "ditero_runtime", rolsuper: false, rolbypassrls: false },
	]);
	const key = await deriveTextKey(new Uint8Array(32), workspace, 1);
	const otherKey = await deriveTextKey(new Uint8Array(32), otherWorkspace, 1);
	await client.query(
		`
		insert into "user" (id, name, email) values
		($1, 'Owner', 'checks-owner@example.test'), ($2, 'Other', 'checks-other@example.test')
	`,
		[account, otherAccount],
	);
	await client.query(
		`insert into workspace (id, name, owner_id) values
		($1, $2, $3), ($4, $5, $3), ($6, 'Standard', $3)
	`,
		[
			workspace,
			await sealText("Workspace", key, "workspace.name", workspace),
			account,
			otherWorkspace,
			await sealText(
				"Other workspace",
				otherKey,
				"workspace.name",
				otherWorkspace,
			),
			standardWorkspace,
		],
	);
	await client.query(
		`insert into membership (id, workspace_id, user_id, role) values
		($1, $1, $2, 'owner'), ('checks-seat', $3, $2, 'owner')
	`,
		[workspace, account, standardWorkspace],
	);
	await client.query(
		`insert into folder (id, workspace_id, name, sort_key)
		values ('checks-folder', $1, 'Folder', 'a0')
	`,
		[standardWorkspace],
	);
	await client.query(
		`insert into label (id, workspace_id, name)
		values ('checks-label', $1, 'Label')
	`,
		[standardWorkspace],
	);
	await client.query(
		`insert into list (id, workspace_id, owner_id, title, sort_key)
		values ($1, $2, $3, $4, 'a0'), ($5, $6, $3, 'Standard list', 'a0')
	`,
		[
			list,
			workspace,
			account,
			await sealText("List", key, "list.title", list),
			standardList,
			standardWorkspace,
		],
	);
	const sealedTitle = await sealText("Task", key, "task.title", task);
	await client.query(
		`insert into task (id, list_id, title, sort_key, notes, category, quantity, unit, parent_id)
		values ($1, $2, $3, 'a0', $4, $5, $6, $7, null),
		       ($8, $2, $9, 'a1', null, null, null, null, $1),
		       ($10, $11, 'Plain task', 'a0', null, null, null, null, null)
	`,
		[
			task,
			list,
			sealedTitle,
			await sealText("Notes", key, "task.notes", task),
			await sealText("Category", key, "task.category", task),
			await sealText("3", key, "task.quantity", task),
			await sealText("cups", key, "task.unit", task),
			child,
			await sealText("Child", key, "task.title", child),
			standardTask,
			standardList,
		],
	);
	await client.query(
		`insert into habit_log (id, habit_id, date, status, completed_by)
		values ($1, $2, '2026-01-01', 'done', $3), ('checks-log', $4, '2026-01-01', 'skipped', $3)
	`,
		[log, task, account, standardTask],
	);
	await client.query(
		`insert into karma_event (id, user_id, task_id, date, delta, reason)
		values ($1, $2, $3, '2026-01-01', 1, 'task_complete'),
		       ('checks-karma', $2, null, '2026-01-01', 1, 'legacy award')
	`,
		[award, account, child],
	);
});

afterAll(async () => {
	if (client) {
		try {
			await client.query("rollback");
		} finally {
			client.release();
		}
	}
	await pool.end();
});

async function probe(run: () => Promise<void>) {
	await client.query("savepoint probe");
	try {
		await run();
	} finally {
		await client.query("rollback to savepoint probe");
		await client.query("release savepoint probe");
	}
}

async function rejectWrite(
	constraint: string,
	query: string,
	values: unknown[],
) {
	await probe(async () => {
		await expect(client.query(query, values)).rejects.toMatchObject({
			code: "23514",
			constraint,
		});
	});
}

test("the owner seat writes and updates its sync projection under the runtime role", async () => {
	const scope = async () =>
		(
			await client.query(
				`
		select id, workspace_id, user_id from workspace_access_scope where id = $1
	`,
				[workspace],
			)
		).rows;
	const expected = [
		{ id: workspace, workspace_id: workspace, user_id: account },
	];
	expect(await scope()).toEqual(expected);
	expect(
		(
			await client.query("update membership set role = 'owner' where id = $1", [
				workspace,
			])
		).rowCount,
	).toBe(1);
	expect(await scope()).toEqual(expected);
	await probe(async () => {
		await expect(
			client.query(
				`insert into membership (id, workspace_id, user_id, role)
			values ($1, $1, $2, 'owner')
		`,
				[workspace, otherAccount],
			),
		).rejects.toMatchObject({ code: "23505", constraint: "membership_pkey" });
	});
});

test("workspace rejects an incomplete reserved ID even with sealed text", async () => {
	const key = await deriveTextKey(new Uint8Array(32), workspace, 1);
	await rejectWrite(
		"workspace_scope_ids",
		"insert into workspace (id, name, owner_id) values ($1, $2, $3)",
		[
			"dpriv1-incomplete",
			await sealText("Name", key, "workspace.name", workspace),
			account,
		],
	);
});

test.each([
	["workspace", "id", workspace, "dpriv1-incomplete"],
	["workspace", "kind", workspace, "personal"],
	["membership", "id", workspace, sparePrivate],
	["membership", "workspace_id", workspace, otherWorkspace],
	["membership", "workspace_id", workspace, standardWorkspace],
	["membership", "role", workspace, "admin"],
	["membership", "workspace_id", "checks-seat", otherWorkspace],
	["membership", "id", "checks-seat", sparePrivate],
	["list", "id", list, "checks-ordinary"],
	["list", "workspace_id", list, standardWorkspace],
	["list", "workspace_id", standardList, workspace],
	["list", "folder_id", list, "checks-folder"],
	["list", "folder_id", standardList, sparePrivate],
	["list", "icon", list, "icon"],
	["task", "id", child, "checks-ordinary"],
	["task", "id", standardTask, sparePrivate],
	["task", "list_id", child, standardList],
	["task", "list_id", standardTask, list],
	["task", "parent_id", child, standardTask],
	["task", "parent_id", standardTask, task],
	["task", "priority", task, -1],
	["task", "priority", task, 4],
	["task", "has_import_activation", task, true],
	["task", "fallback_user_id", task, otherAccount],
	["task", "reminder_time", task, "08:00"],
	["task", "repeat_every_min", task, 60],
	["task", "max_repeats", task, 2],
	["task", "urgent", task, true],
	["habit_log", "id", log, "checks-ordinary"],
	["habit_log", "habit_id", log, standardTask],
	["habit_log", "habit_id", "checks-log", task],
	["karma_event", "id", award, "checks-ordinary"],
	["karma_event", "task_id", award, standardTask],
	["karma_event", "task_id", "checks-karma", task],
] as const)("%s rejects changing %s on %s to %s", async (table, column, id, value) => {
	await rejectWrite(
		`${table}_scope_ids`,
		`update ${table} set ${column} = $1 where id = $2`,
		[value, id],
	);
});

test.each([
	["membership", "id = $1, workspace_id = $1", workspace],
	["list", "id = $1", list],
	["list", "workspace_id = $1", list],
	["task", "id = $1", child],
	["task", "list_id = $1", child],
	["task", "parent_id = $1", child],
	["habit_log", "id = $1", log],
	["habit_log", "habit_id = $1", log],
	["karma_event", "id = $1", award],
	["karma_event", "task_id = $1", award],
] as const)("%s rejects an incomplete reserved ID in %s", async (table, assignment, id) => {
	await rejectWrite(
		`${table}_scope_ids`,
		`update ${table} set ${assignment} where id = $2`,
		["dpriv1-incomplete", id],
	);
});

test("the projection check rejects mixed or mismatched IDs when written by its maintainer", async () => {
	// The application role can see its projection but only the owner can write it.
	const {
		rows: [{ owner }],
	} = await client.query<{ owner: string }>(`
		select pg_get_userbyid(relowner) as owner
		from pg_class where oid = 'workspace_access_scope'::regclass
	`);
	await client.query("select set_config('role', $1, true)", [owner]);
	try {
		for (const [id, moveTo] of [
			[workspace, otherWorkspace],
			[workspace, standardWorkspace],
			["checks-seat", workspace],
		])
			await rejectWrite(
				"workspace_access_scope_scope_ids",
				"update workspace_access_scope set workspace_id = $1 where id = $2",
				[moveTo, id],
			);
		await rejectWrite(
			"workspace_access_scope_scope_ids",
			"update workspace_access_scope set id = $1, workspace_id = $1 where id = $2",
			["dpriv1-incomplete", workspace],
		);
	} finally {
		await client.query("set local role ditero_runtime");
	}
});

test.each([
	["workspace", "name", workspace, 658],
	["list", "title", list, 2791],
	["task", "title", task, 2791],
	["task", "notes", task, 176189],
	["task", "category", task, 2791],
	["task", "quantity", task, 317],
	["task", "unit", task, 231],
] as const)("%s.%s requires the envelope shape within its own limit", async (table, column, id, limit) => {
	const update = `update ${table} set ${column} = $1 where id = $2`;
	const prefix = "dtxt1.1.";
	const boundary = prefix + "A".repeat(limit - prefix.length);
	for (const invalid of [
		"plaintext",
		"dtxt2.1.A",
		"dtxt1.1.A*",
		"dtxt1.1.A\n",
		"dtxt1.0.A",
		`${boundary}A`,
	])
		await rejectWrite(`${table}_scope_ids`, update, [invalid, id]);
	const latestKey = "dtxt1.2147483647.";
	for (const valid of [
		boundary,
		latestKey + "A".repeat(limit - latestKey.length),
	])
		await probe(async () => {
			expect((await client.query(update, [valid, id])).rowCount).toBe(1);
		});
});

test("unknown from a required field evaluates to false in the deployed CHECK", async () => {
	const {
		rows: [{ predicate }],
	} = await client.query<{ predicate: string }>(`
		select pg_get_expr(conbin, conrelid) as predicate
		from pg_constraint where conrelid = 'workspace'::regclass and conname = 'workspace_scope_ids'
	`);
	// The underlying NOT NULL would reject the same input before the CHECK.
	expect(
		(
			await client.query(
				`select ${predicate} as accepted
		from (values ($1::text, null::text, 'shared'::workspace_kind)) as workspace(id, name, kind)
	`,
				[workspace],
			)
		).rows,
	).toEqual([{ accepted: false }]);
});

test("standard text stays unrestricted, and updates check the resulting row", async () => {
	await probe(async () => {
		const moved = async (
			id: string,
			targetList: string,
			title: string,
			prior: string,
		) =>
			(
				await client.query(
					`update task set id = $1, list_id = $2, title = $3
				where id = $4 returning id, list_id, title`,
					[id, targetList, title, prior],
				)
			).rows;
		expect(
			await moved(
				standardTask,
				standardList,
				"dtxt1.1.plain text",
				standardTask,
			),
		).toEqual([
			{ id: standardTask, list_id: standardList, title: "dtxt1.1.plain text" },
		]);
		await rejectWrite(
			"task_scope_ids",
			"update task set id = $1, list_id = $2 where id = $3",
			[sparePrivate, list, standardTask],
		);
		await client.query(
			"insert into task (id, list_id, title, sort_key) values ('checks-leaf', $1, 'Standard leaf', 'a1')",
			[standardList],
		);
		const key = await deriveTextKey(new Uint8Array(32), workspace, 1);
		const sealed = await sealText("Leaf", key, "task.title", sparePrivate);
		expect(await moved(sparePrivate, list, sealed, "checks-leaf")).toEqual([
			{ id: sparePrivate, list_id: list, title: sealed },
		]);
		expect(
			await moved("checks-leaf", standardList, sealed, sparePrivate),
		).toEqual([{ id: "checks-leaf", list_id: standardList, title: sealed }]);
	});
});

test("foreign-key cleanup unlinks private Karma without making it standard", async () => {
	await probe(async () => {
		expect(
			(await client.query("delete from task where id = $1", [child])).rowCount,
		).toBe(1);
		expect(
			(
				await client.query(
					"select id, task_id from karma_event where id = $1",
					[award],
				)
			).rows,
		).toEqual([{ id: award, task_id: null }]);
	});
});

test.each([
	[
		"attachment",
		"(id, workspace_id, parent_kind, parent_id, key_version, filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes, storage_key, uploaded_by) values ($1, $2, 'task', $3, 1, 'a', 'b', 'c', 10, 'blob', $4)",
		[standardWorkspace, standardTask, account],
		[
			[workspace, standardTask, account],
			[standardWorkspace, task, account],
		],
	],
	[
		"comment",
		"(id, task_id, author_id, body) values ($1, $2, $3, 'Comment')",
		[standardTask, account],
		[[task, account]],
	],
	[
		"dashboard",
		"(id, workspace_id, owner_id, scope, name, sort_key) values ($1, $2, $3, 'workspace', 'Dashboard', 'a0')",
		[standardWorkspace, account],
		[[workspace, account]],
	],
	[
		"focus_session",
		"(id, task_id, user_id, kind, started_at, ended_at, duration_sec) values ($1, $2, $3, 'work', now(), now(), 0)",
		[standardTask, account],
		[[task, account]],
	],
	[
		"folder",
		"(id, workspace_id, name, sort_key) values ($1, $2, 'New folder', 'a0')",
		[standardWorkspace],
		[[workspace]],
	],
	[
		"invite",
		"(id, workspace_id, attach_task_id, created_by, token) values ($1, $2, $3, $4, 'checks-token')",
		[standardWorkspace, standardTask, account],
		[
			[workspace, standardTask, account],
			[standardWorkspace, task, account],
		],
	],
	[
		"label",
		"(id, workspace_id, name) values ($1, $2, 'New label')",
		[standardWorkspace],
		[[workspace]],
	],
	[
		"reminder_state",
		"(id, task_id, recipient_user_id, occurrence_at) values ($1, $2, $3, now())",
		[standardTask, account],
		[[task, account]],
	],
	[
		"task_assignee",
		"(id, task_id, user_id) values ($1, $2, $3)",
		[standardTask, account],
		[[task, account]],
	],
	[
		"task_label",
		"(id, task_id, label_id) values ($1, $2, $3)",
		[standardTask, "checks-label"],
		[
			[task, "checks-label"],
			[standardTask, sparePrivate],
		],
	],
	[
		"template",
		"(id, workspace_id, created_by, kind, name, content) values ($1, $2, $3, 'list', 'Template', '{}')",
		[standardWorkspace, account],
		[[workspace, account]],
	],
	[
		"view",
		"(id, workspace_id, owner_id, scope, name, sort_key, filter, display) values ($1, $2, $3, 'workspace', 'View', 'a0', '{}', '{}')",
		[standardWorkspace, account],
		[[workspace, account]],
	],
] as const)("%s still refuses private IDs and references", async (table, insert, standard, privateRefs) => {
	const query = `insert into ${table} ${insert}`;
	const ordinaryId = `checks-${table}-row`;
	await probe(async () => {
		expect(
			(await client.query(query, [ordinaryId, ...standard])).rowCount,
		).toBe(1);
	});
	await rejectWrite(`${table}_standard_ids`, query, [
		sparePrivate,
		...standard,
	]);
	for (const refs of privateRefs)
		await rejectWrite(`${table}_standard_ids`, query, [ordinaryId, ...refs]);
});
