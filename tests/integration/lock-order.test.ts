// Ids are mixed-case, so "B" sorts before "a" by code unit and after it in most
// languages. Every writer has to lock rows in the first order, whatever the
// database's own collation is.
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Elysia } from "elysia";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { lockInviteTask } from "../../src/auth/invite-task-activation.ts";
import * as tables from "../../src/db/schema.ts";
import {
	withLiveUserContext,
	withUserContext,
} from "../../src/db/user-context.ts";
import { accountDeletionRoutes } from "../../src/server/account-deletion.ts";
import { attachmentRoutes } from "../../src/server/attachments/routes.ts";
import {
	requestWorkspaceKey,
	submitGrant,
} from "../../src/server/e2e/grants.ts";
import { rotateWorkspace } from "../../src/server/e2e/rotation.ts";
import type { Guards, Session } from "../../src/server/guards.ts";
import { NativePushStore } from "../../src/server/native-push/store.ts";
import { withProducerAuthority } from "../../src/server/notifications/producer-authority.ts";
import { exportPortableJson } from "../../src/server/portability/export.ts";
import { applyImportBatch } from "../../src/server/portability/import-apply-store.ts";
import { saveImportPlan } from "../../src/server/portability/import-plan-store.ts";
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

async function overlap<T>(
	first: (client: PoolClient) => Promise<unknown>,
	last: (client: PoolClient) => Promise<unknown>,
	run: () => Promise<T>,
): Promise<T> {
	const client = await pool.connect();
	let pending: Promise<PromiseSettledResult<T>[]> | undefined;
	try {
		await client.query("begin");
		await client.query("set local deadlock_timeout = '100ms'");
		const { pid } = (await client.query("select pg_backend_pid() as pid"))
			.rows[0];
		await first(client);
		pending = Promise.allSettled([run()]);
		await waitUntilBlockedBy(pid);
		await last(client);
		await client.query("commit");
		const [result] = await pending;
		if (result.status === "rejected") throw result.reason;
		return result.value;
	} finally {
		await client.query("rollback");
		client.release();
		await pending;
	}
}

const lockMember = (client: PoolClient) =>
	client.query('select id from "user" where id = $1 for update', [MEMBER]);
const lockWorkspace = (client: PoolClient) =>
	client.query("select id from workspace where id = 'a-space' for update");

test("locks the user before the target folder when moving a list", async () => {
	await pool.query(
		"insert into folder (id, workspace_id, name, sort_key) values ('target-folder', 'a-space', 'Target', 'a0')",
	);
	await overlap(
		lockMember,
		(client) =>
			client.query(
				"select id from folder where id = 'target-folder' for update",
			),
		() =>
			zeroNodePg(schema, pool).transaction((tx) =>
				mutators.list.update.fn({
					tx,
					ctx: { id: MEMBER },
					args: { id: "list", folderId: "target-folder" },
				}),
			),
	);
	expect(
		(await pool.query("select folder_id from list where id = 'list'")).rows,
	).toEqual([{ folder_id: "target-folder" }]);
});

test("logging focus and locking the account's workspace and task can finish together", async () => {
	await overlap(
		lockMember,
		async (client) => {
			await lockWorkspace(client);
			await client.query(
				"select id from membership where workspace_id = 'a-space' for update",
			);
			await client.query("select id from list where id = 'list' for update");
			await client.query("select id from task where id = 'task' for update");
		},
		() =>
			zeroNodePg(schema, pool).transaction((tx) =>
				mutators.focus.logSession.fn({
					tx,
					ctx: { id: MEMBER },
					args: {
						taskId: "task",
						kind: "work",
						startedAt: 0,
						endedAt: 1000,
						durationSec: 1,
					},
				}),
			),
	);
	expect(
		(await pool.query("select user_id, task_id from focus_session")).rows,
	).toEqual([{ user_id: MEMBER, task_id: "task" }]);
});

test("a legacy import locks a mapped principal before the target workspace", async () => {
	const document = JSON.parse(await exportPortableJson(pool, OWNER));
	const saved = await overlap(lockMember, lockWorkspace, () =>
		saveImportPlan(
			pool,
			OWNER,
			{ mode: "new", id: randomUUID(), label: "Import" },
			document,
			{
				workspaces: { "a-space": "a-space", "B-space": "a-space" },
				principals: { [OWNER]: OWNER, [MEMBER]: MEMBER },
			},
		),
	);
	expect(saved.id).toBeTruthy();
});

async function saveLegacyAssignmentPlan(actorId: string) {
	const document = JSON.parse(await exportPortableJson(pool, actorId));
	const job = await saveImportPlan(
		pool,
		actorId,
		{ mode: "new", id: randomUUID(), label: "Import" },
		document,
		{
			workspaces: { "a-space": "B-space", "B-space": "B-space" },
			principals: { [OWNER]: OWNER, [MEMBER]: MEMBER },
		},
		{ plannerVersion: 3 },
	);
	expect(job.report.counts.ensure).toBeGreaterThan(0);
	return () =>
		applyImportBatch(pool, actorId, job.id, {
			planDigest: job.planDigest,
			counts: job.report.counts,
		});
}

test("legacy assignment apply locks workspaces before assignee memberships", async () => {
	const apply = await saveLegacyAssignmentPlan(OWNER);
	const result = await overlap(
		(client) =>
			client.query("select id from workspace where id = 'B-space' for update"),
		(client) =>
			client.query(
				"select id from membership where id = 'B-seat-B-space' for update",
			),
		apply,
	);
	expect(result.state).toBe("completed");
});

test("legacy assignment apply locks a lower assignee id before the caller", async () => {
	await pool.query(
		"update membership set role = 'owner' where id = 'B-seat-B-space'",
	);
	await pool.query("update list set owner_id = $1 where id = 'list'", [MEMBER]);
	await pool.query("update task_assignee set user_id = $1 where id = 'pair'", [
		OWNER,
	]);
	const apply = await saveLegacyAssignmentPlan(MEMBER);
	const result = await overlap(
		(client) =>
			client.query('select id from "user" where id = $1 for update', [OWNER]),
		lockMember,
		apply,
	);
	expect(result.state).toBe("completed");
});

const COMMITMENT = "wdkc1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function seedWorkspaceKey() {
	await pool.query(
		"insert into workspace_key (id, workspace_id, version, commitment, minted_by) values ('key', 'a-space', 1, $1, $2)",
		[COMMITMENT, OWNER],
	);
}

test("rotation locks an unenrolled member before their workspace", async () => {
	await seedWorkspaceKey();
	await pool.query(
		"update workspace set rotation_required = true where id = 'a-space'",
	);
	await pool.query(
		"insert into user_key (id, user_id, public_key, state) values ('identity', $1, 'pk', 'ready')",
		[OWNER],
	);
	const result = await overlap(lockMember, lockWorkspace, () =>
		withUserContext(pool, OWNER, (client) =>
			rotateWorkspace(client, OWNER, "a-space", {
				previousVersion: 1,
				commitment: COMMITMENT,
				grants: [
					{
						membershipId: "a-seat-a-space",
						userId: OWNER,
						recipientPublicKey: "pk",
						enc: "enc",
						ciphertext: "wrap",
					},
				],
			}),
		),
	);
	expect(result).toMatchObject({ ok: true, version: 2 });
});

test("submitting a grant locks the workspace before its pending request", async () => {
	await seedWorkspaceKey();
	await pool.query(
		"insert into user_key (id, user_id, public_key, state) values ('identity', $1, 'pk', 'ready')",
		[MEMBER],
	);
	await pool.query(
		`insert into membership_key (id, membership_id, user_id, workspace_id, key_version,
		 enc, ciphertext, recipient_public_key, granted_by)
		 values ('owner-key', 'a-seat-a-space', $1, 'a-space', 1, 'enc', 'wrap', 'owner-pk', $1)`,
		[OWNER],
	);
	await pool.query(
		`insert into key_grant_request (id, membership_id, user_id, workspace_id, requested_version)
		 values ('request', 'B-seat-a-space', $1, 'a-space', 1)`,
		[MEMBER],
	);
	const result = await overlap(
		lockWorkspace,
		(client) =>
			client.query(
				"select id from key_grant_request where id = 'request' for update",
			),
		() =>
			withUserContext(pool, OWNER, (client) =>
				submitGrant(client, OWNER, {
					requestId: "request",
					recipientPublicKey: "pk",
					enc: "enc",
					ciphertext: "wrap",
				}),
			),
	);
	expect(result).toMatchObject({ ok: true, outcome: "granted" });
});

test("requesting a key locks the workspace before the recipient membership", async () => {
	await seedWorkspaceKey();
	const result = await overlap(
		lockWorkspace,
		(client) =>
			client.query(
				"select id from membership where id = 'B-seat-a-space' for update",
			),
		() =>
			withLiveUserContext(pool, MEMBER, (client) =>
				requestWorkspaceKey(client, MEMBER, "a-space"),
			),
	);
	expect(result).toMatchObject({ state: "pending", keyVersion: 1 });
});

const memberGuards: Guards = {
	foreignOrigin: () => false,
	guardedPost:
		(handler) =>
		async ({ request }) =>
			handler(request, { user: { id: MEMBER } } as Session),
	guardedGet:
		(handler) =>
		async ({ request }) =>
			handler(request, { user: { id: MEMBER } } as Session),
};

async function attachmentRequest(path: string, body: unknown) {
	vi.stubEnv("DITERO_E2E_ENABLED", "true");
	try {
		const app = new Elysia().use(
			attachmentRoutes(pool, memberGuards, {
				async get() {
					throw new Error("unexpected blob read");
				},
				async put() {
					throw new Error("unexpected blob write");
				},
				async delete() {},
				async exists() {
					throw new Error("unexpected blob probe");
				},
			}),
		);
		return await app.handle(
			new Request(`http://localhost/api/attachments/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	} finally {
		vi.unstubAllEnvs();
	}
}

async function seedAttachmentGrant() {
	await seedWorkspaceKey();
	await pool.query(
		`insert into membership_key
		 (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		 values ('grant', 'B-seat-a-space', $1, 'a-space', 1, 'enc', 'wrap', 'pk', $2)`,
		[MEMBER, OWNER],
	);
}

test("an attachment reservation locks the uploader before the workspace", async () => {
	await seedAttachmentGrant();
	const response = await overlap(lockMember, lockWorkspace, () =>
		attachmentRequest("reserve", {
			id: "file",
			workspaceId: "a-space",
			parentKind: "task",
			parentId: "task",
			keyVersion: 1,
			filenameCiphertext: "ZmlsZQ",
			contentTypeCiphertext: "dHlwZQ",
			dekWrapped: "d3JhcA",
			declaredBytes: 4,
		}),
	);
	expect(response.status).toBe(200);
});

test.each([
	"upload",
	"finalize",
	"delete",
])("attachment %s and account cleanup lock the workspace or membership before the attachment", async (operation) => {
	await seedAttachmentGrant();
	await pool.query(
		"update workspace set kind = 'personal' where id = 'a-space'",
	);
	const state =
		operation === "upload"
			? "reserved"
			: operation === "finalize"
				? "uploading"
				: "committed";
	await pool.query(
		`insert into attachment (id, workspace_id, parent_kind, parent_id, key_version,
			 state, filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes,
			 observed_bytes, ciphertext_sha256, storage_key, uploaded_by, reservation_expires_at, committed_at)
			 values ('file','a-space','task','task',1,$1::attachment_state,'name','type','wrap',4,
			 case when $1 = 'reserved' then null else 4 end,
			 case when $1 = 'reserved' then null else repeat('a',64) end,
			 'blob',$2,now()+interval '1 hour',case when $1 = 'committed' then now() end)`,
		[state, MEMBER],
	);
	const response = await overlap(
		async (client) => {
			await client.query('select id from "user" where id = $1 for update', [
				OWNER,
			]);
			await lockWorkspace(client);
			await client.query(
				"select id from membership where workspace_id = 'a-space' order by id collate \"C\" for update",
			);
			await client.query("select id from list where id = 'list' for update");
			await client.query("select id from task where id = 'task' for update");
		},
		(client) =>
			client.query(`update attachment set state =
				case when state = 'committed' then 'deleting'::attachment_state else 'aborted'::attachment_state end,
				deleted_at = now() where id = 'file'`),
		() =>
			operation === "upload"
				? attachmentRequest("file/upload", {})
				: attachmentRequest(operation, { id: "file" }),
	);
	expect(response.status).toBe(operation === "delete" ? 200 : 409);
});

test("opening a reminder push locks the task before the outbox row", async () => {
	await pool.query("delete from task_assignee where id = 'pair'");
	await pool.query(
		`insert into session (id, token, user_id, expires_at, created_at, updated_at)
		 values ('session', 'token', $1, now() + interval '1 day', now(), now())`,
		[MEMBER],
	);
	await pool.query(
		"insert into user_device (id, user_id, label) values ('device', $1, 'Push device')",
		[MEMBER],
	);
	await pool.query(
		"insert into native_session_link (session_id, user_id, device_id) values ('session', $1, 'device')",
		[MEMBER],
	);
	await pool.query(
		`insert into native_push_registration
		 (id, session_id, user_id, device_id, provider, config_ciphertext)
		 values ('registration', 'session', $1, 'device', 'fcm', 'config')`,
		[MEMBER],
	);
	await pool.query(
		`insert into reminder_state (id, task_id, occurrence_at, recipient_user_id)
		 values ('reminder', 'task', now(), $1)`,
		[MEMBER],
	);
	await pool.query(
		`insert into notification_outbox
		 (id, reminder_state_id, recipient_user_id, channel_kind, native_registration_id,
		  payload, idempotency_key, status)
		 values ('notification', 'reminder', $1, 'nativepush', 'registration',
		  '{"taskId":"task"}', 'notification', 'sent')`,
		[MEMBER],
	);
	const store = new NativePushStore(pool, null);
	const now = new Date();
	const result = await overlap(
		(client) =>
			client.query("select id from task where id = 'task' for update"),
		(client) => client.query("delete from task where id = 'task'"),
		() =>
			store.open(
				{
					userId: MEMBER,
					sessionId: "session",
					deviceId: "device",
					deviceLabel: "Push device",
					expiresAt: now,
					firstSeenAt: now,
					lastSeenAt: now,
				},
				{ notificationId: "notification", registrationId: "registration" },
			),
	);
	expect(result).toBeNull();
});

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
