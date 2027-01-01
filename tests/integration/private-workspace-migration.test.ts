import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const suffix = randomBytes(6).toString("hex");
const database = `private_ids_${suffix}`;
const ownerRole = `private_ids_owner_${suffix}`;
const runtimeRole = `private_ids_runtime_${suffix}`;
const password = randomBytes(24).toString("hex");
const migrationsFolder = fileURLToPath(
	new URL("../../drizzle", import.meta.url),
);
const reservationTag = "0102_reserve_private_workspace_ids";
const scopeTag = "0103_allow_private_workspace_rows";

function connect(role?: string) {
	const url = new URL(databaseURL as string);
	url.pathname = `/${database}`;
	if (role) {
		url.username = role;
		url.password = password;
	}
	return new Pool({ connectionString: url.toString(), max: 1 });
}
const server = new Pool({ connectionString: databaseURL });
const owner = connect(ownerRole);
const runtime = connect(runtimeRole);
const reserved = `${PRIVATE_ID_PREFIX}reserved`;

async function migrateTo(tag: string, inclusive = true) {
	const journal = JSON.parse(
		readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
	) as {
		entries: { tag: string }[];
	};
	const index = journal.entries.findIndex((entry) => entry.tag === tag);
	expect(index).toBeGreaterThan(0);
	const baseline = mkdtempSync(join(tmpdir(), "ditero-private-ids-"));
	try {
		mkdirSync(join(baseline, "meta"));
		const entries = journal.entries.slice(0, index + Number(inclusive));
		writeFileSync(
			join(baseline, "meta/_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const { tag } of entries)
			symlinkSync(
				join(migrationsFolder, `${tag}.sql`),
				join(baseline, `${tag}.sql`),
			);
		await migrate(drizzle(owner), { migrationsFolder: baseline });
	} finally {
		rmSync(baseline, { recursive: true, force: true });
	}
}

beforeAll(async () => {
	for (const role of [ownerRole, runtimeRole])
		await server.query(
			`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
		);
	await server.query(`create database "${database}" owner "${ownerRole}"`);
	await owner.query(`grant usage on schema public to "${runtimeRole}"`);
	await owner.query(
		`alter default privileges in schema public grant select, insert, update, delete on tables to "${runtimeRole}"`,
	);
	await migrateTo(reservationTag, false);
	await runtime.query(`
		insert into "user" (id, name, email) values ('owner', 'Owner', 'owner@example.test');
		insert into workspace (id, name, owner_id) values ('legacy-space', 'Shared', 'owner');
		insert into membership (id, workspace_id, user_id, role) values ('legacy-seat', 'legacy-space', 'owner', 'owner');
		insert into list (id, workspace_id, owner_id, title, sort_key)
		values ('legacy-list', 'legacy-space', 'owner', 'List', 'a0');
		insert into task (id, list_id, title, quantity, sort_key)
		values ('legacy-task', 'legacy-list', 'Standard task', 'half a bottle', 'a0');
		insert into habit_log (id, habit_id, date, status, completed_by)
		values ('legacy-log', 'legacy-task', '2026-01-01', 'done', 'owner');
		insert into karma_event (id, task_id, user_id, date, delta, reason)
		values ('legacy-karma', null, 'owner', '2026-01-01', 1, 'legacy award');
	`);
}, 60_000);

afterAll(async () => {
	await Promise.all([owner.end(), runtime.end()]);
	await server.query(`drop database if exists "${database}"`);
	for (const role of [ownerRole, runtimeRole])
		await server.query(`drop role if exists "${role}"`);
	await server.end();
});

async function publication() {
	return (
		await owner.query(`
		select schemaname, tablename, attnames::text as columns, rowfilter
		from pg_publication_tables where pubname = 'ditero_sync' order by tablename
	`)
	).rows;
}

const constraintCount = async () =>
	(
		await owner.query(`
	select count(*)::int as total from pg_constraint where conname like '%#_standard#_ids' escape '#'
`)
	).rows[0].total;

test("the upgrade refuses an existing reserved ID without modifying data, and reruns cleanly", async () => {
	const before = await publication();
	expect(before.length).toBeGreaterThan(0);
	const data = async () =>
		(await owner.query("select * from task where id = 'legacy-task'")).rows;
	const legacyTask = await data();

	// The scope projection has no workspace FK and forces RLS. The owner
	// performing the upgrade must still see a collision there.
	await owner.query(
		"update workspace_access_scope set workspace_id = $1 where id = 'legacy-seat'",
		[reserved],
	);
	await expect(migrateTo(reservationTag)).rejects.toMatchObject({
		cause: {
			message: expect.stringContaining(
				"existing IDs in public.workspace_access_scope",
			),
		},
	});
	expect(await constraintCount()).toBe(0);
	expect(
		(await owner.query("select workspace_id from workspace_access_scope")).rows,
	).toEqual([{ workspace_id: reserved }]);
	await owner.query(
		"update workspace_access_scope set workspace_id = 'legacy-space' where id = 'legacy-seat'",
	);

	await migrateTo(reservationTag);
	const count = await constraintCount();
	expect(count).toBe(19);
	const journal = async () =>
		(
			await owner.query(
				"select * from drizzle.__drizzle_migrations order by id",
			)
		).rows;
	const applied = await journal();
	await migrateTo(reservationTag);
	expect(await constraintCount()).toBe(count);
	expect(await journal()).toEqual(applied);
	expect(await data()).toEqual(legacyTask);
	expect(await publication()).toEqual(before);
});

test("plain SQL cannot write a reserved ID under the runtime role", async () => {
	expect(
		(
			await runtime.query(
				"select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
			)
		).rows,
	).toEqual([{ rolsuper: false, rolbypassrls: false }]);

	await expect(
		runtime.query(
			"insert into workspace (id, name, owner_id) values ($1, 'Plain workspace', 'owner')",
			[reserved],
		),
	).rejects.toMatchObject({
		code: "23514",
		constraint: "workspace_standard_ids",
	});
	await expect(
		runtime.query(
			"insert into task (id, list_id, title, sort_key) values ($1, 'legacy-list', 'Plain task', 'a1')",
			[reserved],
		),
	).rejects.toMatchObject({ code: "23514", constraint: "task_standard_ids" });
	await expect(
		runtime.query("update task set parent_id = $1 where id = 'legacy-task'", [
			reserved,
		]),
	).rejects.toMatchObject({ code: "23514", constraint: "task_standard_ids" });
	await expect(
		runtime.query(
			"insert into attachment (id, workspace_id, parent_kind, parent_id, key_version, filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes, storage_key, uploaded_by) values ('attachment', 'legacy-space', 'task', $1, 1, 'a', 'b', 'c', 10, 'blob', 'owner')",
			[reserved],
		),
	).rejects.toMatchObject({
		code: "23514",
		constraint: "attachment_standard_ids",
	});

	expect(
		(
			await runtime.query(
				"update task set title = $1 where id = 'legacy-task' returning title, quantity, parent_id",
				[`${PRIVATE_ID_PREFIX}ordinary title`],
			)
		).rows,
	).toEqual([
		{
			title: `${PRIVATE_ID_PREFIX}ordinary title`,
			quantity: "half a bottle",
			parent_id: null,
		},
	]);
});

test("the scope upgrade times out on a writer, rolls back, and preserves legacy writes", async () => {
	const migrateScope = () => migrateTo(scopeTag);
	const beforePublication = await publication();
	const checkState = async () =>
		(
			await owner.query(`
			select conname, convalidated, pg_get_constraintdef(oid) as definition from pg_constraint
			where conname like '%#_standard#_ids' escape '#'
			   or conname like '%#_scope#_ids' escape '#'
			order by conname
		`)
		).rows;
	const migrationState = async () =>
		(
			await owner.query(
				"select * from drizzle.__drizzle_migrations order by id",
			)
		).rows;
	const tables = [
		"habit_log",
		"karma_event",
		"list",
		"membership",
		"task",
		"workspace",
		"workspace_access_scope",
	];
	const standardRows = () =>
		Promise.all(
			tables.map(
				async (table) =>
					(await owner.query(`select * from ${table} order by id`)).rows,
			),
		);
	const oldChecks = await checkState();
	const oldJournal = await migrationState();
	const legacy = await standardRows();
	expect(oldChecks).toHaveLength(19);
	expect(legacy.every((rows) => rows.length === 1)).toBe(true);

	const writer = await runtime.connect();
	try {
		await writer.query("begin");
		expect(
			(
				await writer.query(
					"update task set title = title where id = 'legacy-task'",
				)
			).rowCount,
		).toBe(1);
		await owner.query("set statement_timeout = '8s'");
		await expect(migrateScope()).rejects.toMatchObject({
			query: expect.stringMatching(/^\s*LOCK TABLE\b/),
			cause: { code: "55P03" },
		});
	} finally {
		await writer.query("rollback");
		writer.release();
		await owner.query("reset statement_timeout");
	}
	expect(await checkState()).toEqual(oldChecks);
	expect(await migrationState()).toEqual(oldJournal);

	// An absent old check must also roll back changes made to earlier tables.
	await owner.query(
		"alter table workspace_access_scope rename constraint workspace_access_scope_standard_ids to drifted_check",
	);
	try {
		await expect(migrateScope()).rejects.toMatchObject({
			cause: { code: "42704" },
		});
		expect(await checkState()).toEqual(
			oldChecks.filter(
				({ conname }) => conname !== "workspace_access_scope_standard_ids",
			),
		);
		expect(await migrationState()).toEqual(oldJournal);
	} finally {
		await owner.query(
			"alter table workspace_access_scope rename constraint drifted_check to workspace_access_scope_standard_ids",
		);
	}

	await migrateScope();
	const migratedChecks = await checkState();
	expect(migratedChecks).toHaveLength(19);
	expect(
		migratedChecks.filter(({ conname }) => conname.endsWith("_standard_ids")),
	).toEqual(
		oldChecks.filter(({ conname }) =>
			tables.every((table) => conname !== `${table}_standard_ids`),
		),
	);
	expect(
		migratedChecks
			.filter(({ conname }) => conname.endsWith("_scope_ids"))
			.map(({ conname, convalidated }) => ({ conname, convalidated })),
	).toEqual(
		expect.arrayContaining(
			tables.map((table) => ({
				conname: `${table}_scope_ids`,
				convalidated: false,
			})),
		),
	);
	expect(await migrationState()).toHaveLength(oldJournal.length + 1);
	expect(await publication()).toEqual(beforePublication);
	expect(await standardRows()).toEqual(legacy);

	await runtime.query(`
		update workspace set name = 'dtxt1.1.fake' where id = 'legacy-space';
		update membership set role = 'admin' where id = 'legacy-seat';
		update task set notes = 'Plain notes', priority = 4, urgent = true where id = 'legacy-task';
	`);
	expect(
		(await owner.query("select * from workspace_access_scope")).rows,
	).toEqual(legacy[6]);
	expect(
		(await runtime.query("select notes, priority, urgent from task")).rows,
	).toEqual([{ notes: "Plain notes", priority: 4, urgent: true }]);
}, 20_000);
