// Ids are mixed-case, so "B" sorts before "a" by code unit and after it in most
// languages. Every writer has to lock rows in the first order, whatever the
// database's own collation is.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Elysia } from "elysia";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { lockInviteTask } from "../../src/auth/invite-task-activation.ts";
import * as tables from "../../src/db/schema.ts";
import { accountDeletionRoutes } from "../../src/server/account-deletion.ts";
import type { Guards, Session } from "../../src/server/guards.ts";
import { withProducerAuthority } from "../../src/server/notifications/producer-authority.ts";
import { mutators } from "../../src/zero/mutators.ts";
import { schema } from "../../src/zero/schema.gen.ts";
import { acceptProof } from "../support/action-proof.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const server = new Pool({ connectionString: databaseURL });
const database = `lock_order_${randomBytes(6).toString("hex")}`;
const target = new URL(databaseURL);
target.pathname = `/${database}`;
const pool = new Pool({ connectionString: target.toString() });
const db = drizzle(pool, { schema: tables });

const OWNER = "B-owner";
const MEMBER = "a-member";

beforeAll(async () => {
	await server.query(
		`create database "${database}" template template0 locale_provider icu icu_locale 'en-US'`,
	);
	await migrate(db, {
		migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
	});
}, 60_000);

beforeEach(async () => {
	await resetAuthFixture(pool);
	await pool.query(
		`insert into "user" (id, name, email, email_verified) values
			($1, 'Owner', 'owner@order.test', true), ($2, 'Member', 'member@order.test', true)`,
		[OWNER, MEMBER],
	);
	for (const workspace of ["a-space", "B-space"]) {
		await pool.query(
			"insert into workspace (id, name, owner_id, kind) values ($1, 'Shared', $2, 'shared')",
			[workspace, OWNER],
		);
		await pool.query(
			`insert into membership (id, user_id, workspace_id, role) values
				('a-seat-' || $1, $2, $1, 'owner'), ('B-seat-' || $1, $3, $1, 'member')`,
			[workspace, OWNER, MEMBER],
		);
	}
	await pool.query(
		"insert into list (id, workspace_id, owner_id, title, sort_key) values ('list', 'a-space', $1, 'List', 'a0')",
		[OWNER],
	);
	await pool.query(
		"insert into task (id, list_id, title, sort_key) values ('task', 'list', 'Task', 'a0')",
	);
	await pool.query(
		"insert into task_assignee (id, task_id, user_id) values ('pair', 'task', $1)",
		[MEMBER],
	);
});

afterAll(async () => {
	await pool.end();
	await server.query(`drop database if exists "${database}"`);
	await server.end();
});

async function waitUntilBlockedBy(pid: number) {
	await expect
		.poll(
			async () =>
				(
					await pool.query(
						"select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
						[pid],
					)
				).rowCount,
			{ timeout: 5_000 },
		)
		.toBe(1);
}

test("the database sorts mixed-case ids differently from code units", async () => {
	const { rows } = await pool.query(
		`select $1::text < $2::text as language, $1::text collate "C" < $2::text as code_unit`,
		[MEMBER, OWNER],
	);
	expect(rows).toEqual([{ language: true, code_unit: false }]);
	expect(MEMBER < OWNER).toBe(false);
});

test("a reminder and an invite lock the same two users without a deadlock", async () => {
	const invite = await pool.connect();
	try {
		await invite.query("begin");
		const { pid } = (await invite.query("select pg_backend_pid() as pid"))
			.rows[0];
		let reminder: Promise<unknown> | undefined;
		// The invite locks users one by one. After its first, the reminder starts
		// and has to stop at that user, holding nothing the invite still needs.
		const lock = lockInviteTask(
			async (statement, values) => {
				const { rows } = await invite.query(statement, values);
				if (!reminder && /from "user" .*for update/.test(statement)) {
					reminder = db
						.transaction((tx) =>
							withProducerAuthority(
								tx,
								{ kind: "overdue", taskId: "task", recipientUserId: MEMBER },
								async () => "queued",
							),
						)
						.catch((error: unknown) => error);
					await waitUntilBlockedBy(pid);
				}
				return rows;
			},
			invite,
			{ taskId: "task", workspaceId: "a-space", actorId: OWNER },
		);
		expect((await lock).userIds).toEqual([OWNER, MEMBER]);
		await invite.query("commit");
		expect(await reminder).toEqual({ kind: "eligible", value: "queued" });
	} finally {
		await invite.query("rollback");
		invite.release();
	}
});

test("deleting a parent task locks every page of its subtasks", async () => {
	await pool.query(
		`insert into task (id, list_id, parent_id, title, sort_key)
		select case when n % 2 = 0 then 'a' else 'B' end || '-child-' || n, 'list', 'task', 'Child', 'a' || n
		from generate_series(1, 600) n`,
	);
	await zeroNodePg(schema, pool).transaction((tx) =>
		mutators.task.delete.fn({ tx, ctx: { id: OWNER }, args: { id: "task" } }),
	);
	expect((await pool.query("select id from task")).rows).toEqual([]);
});

test("a member of workspaces with mixed-case ids can delete the account", async () => {
	const session = { user: { id: MEMBER } } as Session;
	const guards: Guards = {
		foreignOrigin: () => false,
		guardedPost:
			(handler) =>
			async ({ request }) =>
				handler(request, session),
		guardedGet:
			(handler) =>
			async ({ request }) =>
				handler(request, session),
	};
	const response = await new Elysia()
		.use(accountDeletionRoutes(pool, guards, acceptProof))
		.handle(
			new Request("http://localhost/api/account/delete", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ acknowledgeKeyLoss: true }),
			}),
		);
	expect(await response.json()).toEqual({ deleted: true });
});
