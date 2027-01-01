import { createHash, randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Elysia } from "elysia";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { acceptInvite, previewInvite } from "../../src/auth/invite-accept.ts";
import { emailHasTokenInvite } from "../../src/auth/invite-bypass.ts";
import { createInvite } from "../../src/auth/invite-create.ts";
import { claimFastInvite } from "../../src/auth/invite-fast-path.ts";
import { createManagedAccount } from "../../src/auth/managed-account.ts";
import * as schema from "../../src/db/schema.ts";
import { deriveTextKey, sealText } from "../../src/domain/e2e/text.ts";
import type { PortableExportV1 } from "../../src/domain/portability/v1.ts";
import type { PortableExportV2 } from "../../src/domain/portability/v2.ts";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import { CALENDAR_FEED_PREFIX } from "../../src/domain/public-api-calendar-feed.ts";
import { canonicalApiFolderCreate } from "../../src/domain/public-api-folder.ts";
import { WEBHOOK_PREFIX } from "../../src/domain/public-api-webhook.ts";
import { createFieldKeyRing } from "../../src/security/field-encryption.ts";
import { accountDeletionRoutes } from "../../src/server/account-deletion.ts";
import { attachmentQuotaWouldExceed } from "../../src/server/attachments/quota.ts";
import { attachmentRoutes } from "../../src/server/attachments/routes.ts";
import { attachmentSweep } from "../../src/server/attachments/sweep.ts";
import { lookupUsers } from "../../src/server/discovery.ts";
import { retryGrantNotices } from "../../src/server/e2e/grants.ts";
import { e2eRoutes } from "../../src/server/e2e/routes.ts";
import { makeGuards, type Session } from "../../src/server/guards.ts";
import { sendInviteMail } from "../../src/server/mail/invite-mail.ts";
import { lookupNativeSession } from "../../src/server/native-auth/session.ts";
import { NativePushStore } from "../../src/server/native-push/store.ts";
import {
	hashAckToken,
	redeemAckCapability,
} from "../../src/server/notifications/capability.ts";
import { deliveryRefusal } from "../../src/server/notifications/delivery-authority.ts";
import {
	createSendFn,
	renderPayload,
} from "../../src/server/notifications/dispatch.ts";
import {
	type CollectedEvent,
	overdueSweep,
	withEventCollector,
} from "../../src/server/notifications/events.ts";
import { enqueueOutboxBatch } from "../../src/server/notifications/outbox.ts";
import { scanTick } from "../../src/server/notifications/scheduler.ts";
import {
	claimBatch,
	completeDelivery,
	pruneTerminal,
	reclaimExpired,
} from "../../src/server/notifications/worker.ts";
import { saveImportPlan } from "../../src/server/portability/import-plan-store.ts";
import { importPlanRoutes } from "../../src/server/portability/import-routes.ts";
import { portabilityRoutes } from "../../src/server/portability/routes.ts";
import {
	calendarFeedRoutes,
	publicApiRoutes,
} from "../../src/server/public-api/routes.ts";
import { createPersonalAccessToken } from "../../src/server/public-api/tokens.ts";
import type { BlobStore } from "../../src/server/storage/blob-store.ts";
import { taskHistoryRoutes } from "../../src/server/task-history.ts";
import { collectEvent } from "../../src/zero/event-sink.ts";
import { acceptProof } from "../support/action-proof.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const databaseURL = process.env.DATABASE_URL;
if (
	!databaseURL ||
	process.env.NODE_ENV !== "test" ||
	new URL(databaseURL).pathname !== "/ditero_e2e"
)
	throw new Error("Explicit integration database required");

const role = `private_api_test_${randomUUID().replaceAll("-", "")}`;
const pool = new Pool({ connectionString: databaseURL });
const runtime = new Pool({
	connectionString: databaseURL,
	options: `-c role=${role}`,
});
const db = drizzle(pool, { schema });
const actor = "a2-actor";
const workspace = "a2-workspace";
const list = "a2-list";
const task = "a2-task";
const p = PRIVATE_ID_PREFIX;
const privateWorkspace = newPrivateId();
const privateList = newPrivateId();
const secretText = "hidden-7a3d8e-content";
const incomingText = "rejected-4ec231-content";
const fixedNow = new Date("2026-09-20T12:05:00Z");
const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const feedSecret = CALENDAR_FEED_PREFIX + randomBytes(32).toString("base64url");
const hookSecret = WEBHOOK_PREFIX + randomBytes(32).toString("base64url");
const feed = randomUUID();
const hook = randomUUID();
let token: string;
const apiEvents: CollectedEvent[] = [];
let constraints: { drop: string; restore: string }[] = [];
let previousE2E: string | undefined;
const guards = makeGuards(
	["http://localhost"],
	async () =>
		({
			user: { id: actor, email: "actor@example.test" },
		}) as Session,
);
const storage = {
	get: vi.fn(async () =>
		(async function* () {
			yield Buffer.from("blob");
		})(),
	),
	delete: vi.fn(async () => undefined),
	put: vi.fn<BlobStore["put"]>(),
	exists: vi.fn<BlobStore["exists"]>(),
} satisfies BlobStore;

const app = new Elysia()
	.use(
		publicApiRoutes(
			runtime,
			async () => true,
			async (events) => {
				apiEvents.push(...events);
			},
		),
	)
	.use(calendarFeedRoutes(runtime, guards, async () => true, acceptProof))
	.use(portabilityRoutes(runtime, guards))
	.use(importPlanRoutes(runtime, guards))
	.use(taskHistoryRoutes(runtime, guards))
	.use(attachmentRoutes(runtime, guards, storage))
	.use(accountDeletionRoutes(runtime, guards, acceptProof))
	.use(e2eRoutes(runtime, guards, "/api/e2e"))
	.use(e2eRoutes(runtime, guards, "/api/native/e2e"));

function request(
	path: string,
	method = "GET",
	body?: unknown,
	credential = token,
	key = randomUUID(),
) {
	return app.handle(
		new Request(`http://localhost${path}`, {
			method,
			headers: {
				origin: "http://localhost",
				authorization: `Bearer ${credential}`,
				"idempotency-key": key,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
}

async function clean(response: Response, status: number) {
	const text = await response.text();
	expect(text).not.toContain(secretText);
	expect(text).not.toContain(incomingText);
	expect(response.status, text).toBe(status);
	if (status >= 400) expect(text).not.toContain(p);
	return text;
}

async function data(path: string) {
	const text = await clean(await request(path), 200);
	expect(text).not.toContain(p);
	return JSON.parse(text);
}

beforeAll(async () => {
	previousE2E = process.env.DITERO_E2E_ENABLED;
	process.env.DITERO_E2E_ENABLED = "true";
	await resetAuthFixture(pool);
	await pool.query(`create role "${role}" nosuperuser nobypassrls`);
	await pool.query(`grant usage on schema public to "${role}"`);
	await pool.query(
		`grant select, insert, update, delete on all tables in schema public to "${role}"`,
	);
	expect(
		(await runtime.query("select current_user")).rows[0].current_user,
	).toBe(role);
	const client = await pool.connect();
	try {
		await client.query("begin");
		// Exercise the guards against deliberately mixed and unsupported rows.
		const malformedChecks = [
			"attachment_standard_ids",
			"comment_standard_ids",
			"focus_session_standard_ids",
			"folder_standard_ids",
			"invite_standard_ids",
			"karma_event_scope_ids",
			"label_standard_ids",
			"list_scope_ids",
			"membership_scope_ids",
			"reminder_state_standard_ids",
			"task_scope_ids",
			"task_assignee_standard_ids",
			"task_label_standard_ids",
			"workspace_access_scope_scope_ids",
		];
		const result = await client.query<{ drop: string; restore: string }>(
			`
			select format('alter table %s drop constraint %I', conrelid::regclass, conname) as drop,
				format('alter table %s add constraint %I %s', conrelid::regclass, conname, pg_get_constraintdef(oid)) as restore
			from pg_constraint where connamespace = 'public'::regnamespace and conname = any($1)
		`,
			[malformedChecks],
		);
		expect(result.rowCount).toBe(malformedChecks.length);
		for (const { drop } of result.rows) await client.query(drop);
		const key = await deriveTextKey(new Uint8Array(32), privateWorkspace, 1);
		const sealedName = await sealText(
			secretText,
			key,
			"workspace.name",
			privateWorkspace,
		);
		const sealedList = await sealText(
			secretText,
			key,
			"list.title",
			privateList,
		);
		await client.query(`
			insert into "user" (id, name, email) values
				('${actor}', 'Actor', 'actor@example.test'),
				('a2-peer', 'Both workspaces', 'peer@example.test'),
				('a2-hidden-peer', '${secretText}', 'hidden@example.test');
			insert into workspace (id, kind, owner_id, name) values
				('${workspace}', 'shared', '${actor}', 'Standard workspace'),
				('${privateWorkspace}', 'shared', '${actor}', '${sealedName}');
			insert into membership (id, workspace_id, user_id, role) values
				('a2-seat', '${workspace}', '${actor}', 'owner'),
				('a2-peer-seat', '${workspace}', 'a2-peer', 'member'),
				('${privateWorkspace}', '${privateWorkspace}', '${actor}', 'owner'),
				('a2-hidden-peer-seat', '${privateWorkspace}', 'a2-hidden-peer', 'member');
			insert into folder (id, workspace_id, name, sort_key) values
				('a2-folder', '${workspace}', 'Standard folder', 'a0'),
				('${p}folder', '${privateWorkspace}', '${secretText}', 'a0');
			insert into list (id, workspace_id, owner_id, title, sort_key) values
				('${list}', '${workspace}', '${actor}', 'Standard list', 'a0'),
				('a2-list-two', '${workspace}', '${actor}', 'Second list', 'a1'),
				('${privateList}', '${privateWorkspace}', '${actor}', '${sealedList}', 'a0'),
				('a2-hidden-list', '${privateWorkspace}', '${actor}', '${secretText}', 'a1');
			insert into task (id, list_id, title, sort_key, parent_id, due_at, reminder_time) values
				('${task}', '${list}', 'Standard task', 'a0', null, '2026-09-20T12:00Z', '12:00'),
				('z-a2-task', '${list}', 'Second task', 'a1', null, null, null),
				('${p}task', '${privateList}', '${secretText}', 'a0', null, '2026-09-20T12:00Z', '12:00'),
				('a2-hidden-task', 'a2-hidden-list', '${secretText}', 'a0', null, null, null),
				('a2-active-hidden-task', 'a2-hidden-list', '${secretText}', 'a1', null, null, null),
				('${p}child', '${list}', '${secretText}', 'a0', '${task}', null, null);
			insert into label (id, workspace_id, name) values
				('a2-label', '${workspace}', 'standard'),
				('${p}label', '${workspace}', '${secretText}');
			insert into task_label (id, task_id, label_id) values
				('a2-edge', '${task}', 'a2-label'),
				('a2-hidden-edge', '${task}', '${p}label');
			insert into task_assignee (id, task_id, user_id) values
				('a2-assignee', '${task}', '${actor}'),
				('${p}assignee', '${task}', 'a2-peer');
			insert into comment (id, task_id, author_id, body) values
				('a2-comment', '${task}', '${actor}', 'Standard comment'),
				('${p}comment', '${task}', '${actor}', '${secretText}'),
				('z-a2-comment', '${task}', '${actor}', 'Second comment');
			insert into invite (id, workspace_id, token, created_by, email, max_uses, expires_at) values
				('a2-invite', '${workspace}', 'a2-ordinary-token', '${actor}', 'peer@example.test', 1, now() + interval '10 minute'),
				('a2-hidden-invite', '${privateWorkspace}', 'a2-hidden-token', '${actor}', 'peer@example.test', 1, now() + interval '10 minute');
			insert into focus_session (id, user_id, task_id, kind, started_at, ended_at, duration_sec) values
				('a2-focus', '${actor}', '${task}', 'work', now(), now(), 0),
				('a2-hidden-focus', '${actor}', '${p}task', 'work', now(), now(), 0);
			insert into attachment (id, workspace_id, parent_kind, parent_id, key_version, state,
				filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes, observed_bytes, storage_key, uploaded_by)
			values ('a2-file', '${workspace}', 'task', '${task}', 1, 'committed', 'a', 'b', 'c', 4, 4, 'ordinary-blob', '${actor}'),
				('${p}file', '${workspace}', 'task', '${task}', 1, 'committed', 'a', 'b', 'c', 4, 4, 'reserved-blob', '${actor}'),
				('a2-hidden-file', '${privateWorkspace}', 'task', '${p}task', 1, 'committed', 'a', 'b', 'c', 4, 4, 'private-blob', '${actor}');
			insert into task_notification_activation (task_id, status, generation) values ('a2-hidden-task', 'pending', 1);
		`);
		for (const [table, id, secret] of [
			["calendar_feed", feed, feedSecret],
			["inbound_webhook", hook, hookSecret],
		]) {
			await client.query(
				`insert into ${table}(id,user_id,list_id,workspace_id,name,secret_hash,hint,expires_at)
				values($1,$2,$3,$4,$5,$6,'test',now()+interval '1 day')`,
				[id, actor, privateList, privateWorkspace, secretText, hash(secret)],
			);
		}
		await client.query("commit");
		constraints = result.rows;
	} catch (error) {
		await client.query("rollback");
		throw error;
	} finally {
		client.release();
	}
	token = (
		await createPersonalAccessToken(runtime, actor, {
			name: "test",
			access: "write",
		})
	).token;
}, 20_000);

afterAll(async () => {
	if (previousE2E === undefined) delete process.env.DITERO_E2E_ENABLED;
	else process.env.DITERO_E2E_ENABLED = previousE2E;
	await runtime.end();
	try {
		if (constraints.length) {
			await resetAuthFixture(pool);
			for (const { restore } of constraints) await pool.query(restore);
		}
		await pool.query(`drop owned by "${role}"`);
		await pool.query(`drop role "${role}"`);
	} finally {
		await pool.end();
	}
}, 20_000);

test("public API omits private rows, relations and people before paging or observing them", async () => {
	const first = await data("/api/v1/tasks?limit=1");
	expect(first.data.map((row: { id: string }) => row.id)).toEqual([task]);
	expect(first.data[0]).toMatchObject({
		labelIds: ["a2-label"],
		assigneeIds: [actor],
	});
	expect(first.nextCursor).toBeTruthy();
	const next = await data(`/api/v1/tasks?limit=1&cursor=${first.nextCursor}`);
	expect(next.data.map((row: { id: string }) => row.id)).toEqual(["z-a2-task"]);
	expect(next.nextCursor).toBeNull();
	const commentPage = await data(`/api/v1/tasks/${task}/comments?limit=1`);
	expect(commentPage.data[0].commentId).toBe("a2-comment");
	expect(
		(
			await data(
				`/api/v1/tasks/${task}/comments?limit=1&cursor=${commentPage.nextCursor}`,
			)
		).data[0].commentId,
	).toBe("z-a2-comment");
	expect(
		(await data("/api/v1/people")).data.map((row: { id: string }) => row.id),
	).toEqual([actor, "a2-peer"]);
	expect(
		(await data(`/api/v1/tasks/${task}/relationships`)).data.snapshot.labelIds,
	).toEqual(["a2-label"]);
	expect(
		(await data(`/api/v1/tasks/${task}/deletion-observation`)).data
			.childrenState.count,
	).toBe(0);
	expect(
		(await data(`/api/v1/lists/${list}/deletion-observation`)).data.tasksState
			.count,
	).toBe(2);

	for (const path of [
		`/api/v1/workspaces/${privateWorkspace}`,
		`/api/v1/lists/${privateList}`,
		"/api/v1/lists/a2-hidden-list",
		"/api/v1/tasks/a2-hidden-task",
		`/api/v1/tasks/${p}task/observation`,
		`/api/v1/tasks/${p}task/placement-observation`,
		`/api/v1/tasks/${p}task/comments`,
		`/api/v1/tasks/${task}/comments/${p}comment/observation`,
		`/api/v1/folders/${p}folder/observation`,
		`/api/v1/labels/${p}label`,
	])
		expect(await clean(await request(path), 404)).not.toContain(p);
});

test("writes and dependent deletes refuse reserved IDs before persisting text or reusing a receipt", async () => {
	const placeholder = "0".repeat(64);
	const collectedLogs = vi.spyOn(console, "error");
	try {
		const privatePatch = {
			listId: privateList,
			expectedState: placeholder,
			patch: { title: incomingText },
		};
		const unknownToken = `ditero_pat_${randomBytes(32).toString("base64url")}`;
		await clean(
			await request(
				`/api/v1/tasks/${p}task`,
				"PATCH",
				privatePatch,
				unknownToken,
			),
			401,
		);
		const refused = JSON.parse(
			await clean(
				await request(`/api/v1/tasks/${p}task`, "PATCH", privatePatch),
				404,
			),
		);
		const missing = JSON.parse(
			await clean(
				await request("/api/v1/tasks/a2-unknown-task", "PATCH", {
					...privatePatch,
					listId: list,
				}),
				404,
			),
		);
		expect(refused).toEqual(missing);
		await clean(
			await request("/api/v1/tasks", "POST", {
				listId: privateList,
				title: incomingText,
			}),
			404,
		);
		await clean(
			await request("/api/v1/tasks", "POST", {
				listId: "a2-hidden-list",
				title: incomingText,
			}),
			404,
		);
		await clean(
			await request(`/api/v1/tasks/${task}/relationships`, "PATCH", {
				workspaceId: workspace,
				listId: list,
				expectedState: placeholder,
				assigneeIds: [actor],
				labelIds: [`${p}label`],
			}),
			404,
		);
		const relationships = (await data(`/api/v1/tasks/${task}/relationships`))
			.data;
		await clean(
			await request(`/api/v1/tasks/${task}/relationships`, "PATCH", {
				workspaceId: workspace,
				listId: list,
				expectedState: relationships.stateToken,
				assigneeIds: [actor],
				labelIds: ["a2-label"],
			}),
			404,
		);
		const observed = (await data(`/api/v1/tasks/${task}/deletion-observation`))
			.data;
		await pool.query("update task set parent_id=$1 where id='a2-hidden-task'", [
			task,
		]);
		try {
			const children = (
				await data(`/api/v1/tasks/${task}/deletion-observation`)
			).data.childrenState;
			expect(children).toEqual(observed.childrenState);
		} finally {
			await pool.query(
				"update task set parent_id=null where id='a2-hidden-task'",
			);
		}
		await clean(
			await request(`/api/v1/tasks/${task}/placement`, "PATCH", {
				workspaceId: workspace,
				listId: list,
				expectedState: placeholder,
				targetListId: privateList,
				expectedTargetState: placeholder,
				sortKey: "a0",
				cascadeChildren: true,
				expectedChildrenState: observed.childrenState,
			}),
			404,
		);
		const placement = (
			await data(`/api/v1/tasks/${task}/placement-observation`)
		).data;
		const placementTarget = (
			await data("/api/v1/lists/a2-list-two/observation")
		).data;
		await clean(
			await request(`/api/v1/tasks/${task}/placement`, "PATCH", {
				workspaceId: workspace,
				listId: list,
				expectedState: placement.stateToken,
				targetListId: "a2-list-two",
				expectedTargetState: placementTarget.stateToken,
				sortKey: "a0",
				cascadeChildren: true,
				expectedChildrenState: observed.childrenState,
			}),
			404,
		);
		await clean(
			await request(`/api/v1/tasks/${task}`, "DELETE", {
				listId: list,
				expectedState: observed.stateToken,
				expectedChildrenState: observed.childrenState,
				cascadeChildren: true,
			}),
			404,
		);
		const observedList = (
			await data(`/api/v1/lists/${list}/deletion-observation`)
		).data;
		await clean(
			await request(`/api/v1/lists/${list}`, "DELETE", {
				workspaceId: workspace,
				expectedState: observedList.stateToken,
				expectedTasksState: observedList.tasksState,
				cascadeTasks: true,
			}),
			404,
		);

		// Isolate each foreign-key action from the separate child-task guard.
		const id = `${p}cascade`;
		for (const { seed, clear, args } of [
			{
				seed: "insert into comment (id, task_id, author_id, body) values ($1,'z-a2-task',$2,$3)",
				clear: "delete from comment where id=$1",
				args: [id, actor, secretText],
			},
			{
				seed: "insert into invite (id, workspace_id, token, created_by, attach_task_id, attach_kind) values ($1,$2,'a2-cascade-invite',$3,'z-a2-task','assign')",
				clear: "delete from invite where id=$1",
				args: [id, workspace, actor],
			},
			{
				seed: "insert into focus_session (id, user_id, task_id, kind, started_at, ended_at, duration_sec) values ($1,$2,'z-a2-task','work',now(),now(),0)",
				clear: "delete from focus_session where id=$1",
				args: [id, actor],
			},
			{
				seed: "insert into karma_event (id, user_id, task_id, date, delta, reason) values ($1,$2,'z-a2-task','2026-09-20',1,'task_done')",
				clear: "delete from karma_event where id=$1",
				args: [id, actor],
			},
			{
				seed: "insert into task_notification_activation (task_id, status, generation, owning_source_id) values ('z-a2-task','pending',1,$1)",
				clear:
					"delete from task_notification_activation where owning_source_id=$1",
				args: [id],
			},
		]) {
			await pool.query(seed, args);
			try {
				const observedSecond = (
					await data("/api/v1/tasks/z-a2-task/deletion-observation")
				).data;
				await clean(
					await request("/api/v1/tasks/z-a2-task", "DELETE", {
						listId: list,
						expectedState: observedSecond.stateToken,
						expectedChildrenState: observedSecond.childrenState,
						cascadeChildren: true,
					}),
					404,
				);
			} finally {
				await pool.query(clear, [id]);
			}
		}

		const replayKey = randomUUID();
		const create = { workspaceId: workspace, name: "Retry" };
		await pool.query(
			"insert into public_api_request(user_id,request_id,request_hash,resource_kind,folder_id,folder_snapshot) values($1,$2,$3,'folder',$4,$5)",
			[
				actor,
				replayKey,
				hash(canonicalApiFolderCreate(create)),
				`${p}receipt-folder`,
				{
					id: `${p}receipt-folder`,
					workspaceId: workspace,
					name: secretText,
					sortKey: "a0",
				},
			],
		);
		try {
			await clean(
				await request("/api/v1/folders", "POST", create, token, replayKey),
				404,
			);
		} finally {
			await pool.query(
				"delete from public_api_request where user_id=$1 and request_id=$2",
				[actor, replayKey],
			);
		}
		expect(
			(
				await pool.query(
					"select request_id from public_api_request where user_id=$1",
					[actor],
				)
			).rowCount,
		).toBe(0);
		expect(
			(await pool.query("select id from task where title=$1", [incomingText]))
				.rowCount,
		).toBe(0);
		expect(
			(await pool.query("select id from task where id=$1", [`${p}child`]))
				.rowCount,
		).toBe(1);
		expect(JSON.stringify(collectedLogs.mock.calls)).not.toContain(
			incomingText,
		);
	} finally {
		collectedLogs.mockRestore();
	}
});

test("calendar snapshots, linked calendars and webhooks refuse their private scope", async () => {
	expect(await clean(await request("/api/v1/calendar.ics"), 200)).toContain(
		"SUMMARY:Standard task",
	);
	await clean(await request(`/api/v1/calendar.ics?listId=${privateList}`), 404);
	const ownerLock = await pool.connect();
	try {
		await ownerLock.query("begin");
		await ownerLock.query('select id from "user" where id=$1 for update', [
			actor,
		]);
		// A reserved feed secret must fail before contending for the account row.
		await clean(
			await request(`/api/v1/calendar-feeds/${feedSecret}/calendar.ics`),
			404,
		);
	} finally {
		await ownerLock.query("rollback");
		ownerLock.release();
	}
	for (const path of ["/api/calendar-feeds", "/api/v1/webhooks"]) {
		const records = await data(path);
		expect(records.feeds ?? records.data).toEqual([]);
		await clean(
			await request(path, "POST", { name: incomingText, listId: privateList }),
			404,
		);
	}
	await clean(await request(`/api/calendar-feeds/${feed}`, "DELETE"), 404);
	await clean(await request(`/api/v1/webhooks/${hook}`, "DELETE"), 404);
	await clean(
		await request(
			`/api/v1/webhooks/${hook}/deliveries`,
			"POST",
			{ deliveryId: randomUUID(), title: incomingText },
			hookSecret,
		),
		401,
	);
	expect(
		(await pool.query("select id from task where title=$1", [incomingText]))
			.rowCount,
	).toBe(0);
});

test("both archive versions exclude the graph before projecting text and file selections", async () => {
	await pool.query(
		`insert into imported_completion_event
			(id,task_id,source_namespace,source_row_id,occurred_at,actor_kind,actor_namespace,
			 actor_principal_id,actor_name,origin_kind,origin_label,action,before_due_all_day,
			 before_done,after_done)
			values ('a2-history-event',$1,$2,$3,now(),'source_claim',$2,'a2-history-actor',
				$4,'source_claim',$4,'complete',false,false,true)`,
		[task, randomUUID(), `${p}history-source`, secretText],
	);
	for (const suffix of ["", "?version=2"]) {
		const exported = (await data(`/api/portability/export${suffix}`)).data;
		expect(exported.tasks.map((row: { id: string }) => row.id)).toEqual([
			task,
			"z-a2-task",
		]);
		expect(exported.principals.map((row: { id: string }) => row.id)).toEqual([
			actor,
			"a2-peer",
		]);
		expect(exported.focusSessions.map((row: { id: string }) => row.id)).toEqual(
			["a2-focus"],
		);
		expect(exported.attachments.map((row: { id: string }) => row.id)).toEqual([
			"a2-file",
		]);
	}
	await data(`/api/tasks/history?taskId=${task}&workspaceId=${workspace}`);
	await clean(
		await request(
			`/api/tasks/history?taskId=${p}task&workspaceId=${privateWorkspace}`,
		),
		404,
	);
});

test.each([
	"v1",
	"v2",
])("%s exports round-trip with private references removed from saved surfaces", async (version) => {
	const sourceId = randomUUID();
	const condition = {
		field: "list",
		operator: "in",
		value: [list, privateList],
	};
	const lonePrivate = { field: "folder", operator: "eq", value: `${p}folder` };
	const filter = {
		op: "and",
		conditions: [condition, { op: "or", conditions: [lonePrivate] }],
	};
	const display = {
		layout: "list",
		groupBy: "none",
		sort: { field: "title", dir: "asc" },
		workspaceScope: { mode: "subset", ids: [workspace, privateWorkspace] },
	};
	const focusPanel = {
		id: "ordinary",
		type: "focus",
		size: "m",
		range: "week",
	};
	const panels = [
		{
			id: `${p}panel`,
			type: "focus",
			size: "m",
			range: "week",
			title: secretText,
		},
		{
			id: "private-view",
			type: "tasks",
			size: "m",
			source: { kind: "view", viewId: `${p}view` },
			title: secretText,
		},
		{
			id: "private-habit",
			type: "streak",
			size: "m",
			habitIds: [`${p}habit`],
			title: secretText,
		},
		{
			id: "private-filter",
			type: "counter",
			size: "m",
			source: {
				kind: "inline",
				filter,
				sort: display.sort,
				workspaceScope: display.workspaceScope,
			},
			title: secretText,
		},
		focusPanel,
	];
	const pins = [
		"today",
		`${p}view`,
		`dashboard:${p}dashboard`,
		"dashboard:a2-export-dashboard",
	];
	await pool.query(
		`insert into view (id,owner_id,name,filter,display,sort_key)
		values ('a2-export-view',$1,'Saved view',$2,$3,'a0'),
			('a2-export-view-one',$1,'Single workspace view',$2,$4,'a1')`,
		[
			actor,
			filter,
			display,
			{ ...display, workspaceScope: { mode: "one", id: privateWorkspace } },
		],
	);
	await pool.query(
		`insert into dashboard (id,owner_id,name,panels,sort_key)
		values ('a2-export-dashboard',$1,'Saved dashboard',$2,'a0')`,
		[actor, JSON.stringify(panels)],
	);
	await pool.query(
		`insert into user_pref (id,home_view_ref,pinned_views) values ($1,$2,$3)`,
		[actor, `dashboard:${p}dashboard`, JSON.stringify(pins)],
	);
	try {
		const document = (await data(
			`/api/portability/export${version === "v2" ? "?version=2" : ""}`,
		)) as PortableExportV1 | PortableExportV2;
		expect(document.data.userPrefs[0]).toMatchObject({
			homeViewRef: null,
			pinnedViews: ["today", "dashboard:a2-export-dashboard"],
		});
		expect(document.data.views[0]).toMatchObject({
			filter: {
				op: "and",
				conditions: [
					{ ...condition, value: [list] },
					{
						op: "or",
						conditions: [{ field: "list", operator: "in", value: [] }],
					},
				],
			},
			display: {
				...display,
				workspaceScope: { mode: "subset", ids: [workspace] },
			},
		});
		expect(document.data.views[1]).toMatchObject({
			display: { workspaceScope: { mode: "subset", ids: [] } },
		});
		expect(document.data.dashboards[0].panels).toEqual([focusPanel]);
		for (const resource of ["views", "dashboards"] as const) {
			const id = document.data[resource][0].id;
			await data(`/api/v1/${resource}`);
			await data(`/api/v1/${resource}/${id}`);
		}
		const selection = {
			mode: "new" as const,
			id: sourceId,
			label: "Round trip",
		};
		const mappings = {
			workspaces: { [workspace]: workspace },
			principals: { [actor]: actor, "a2-peer": null },
		};
		await expect(
			saveImportPlan(runtime, actor, selection, document, mappings, {
				plannerVersion: 4,
			}),
		).resolves.toMatchObject({ sourceId });
		const invalid = structuredClone(document);
		invalid.data.userPrefs[0].pinnedViews = pins;
		await expect(
			saveImportPlan(runtime, actor, selection, invalid, mappings),
		).rejects.toMatchObject({ code: "invalid-source" });
	} finally {
		await pool.query("delete from import_source where id=$1", [sourceId]);
		await pool.query("delete from user_pref where id=$1", [actor]);
		await pool.query(
			"delete from view where id in ('a2-export-view','a2-export-view-one')",
		);
		await pool.query("delete from dashboard where id='a2-export-dashboard'");
	}
});

test("import rejects source and destination IDs before saving, and hides an existing private job", async () => {
	const document = JSON.parse(
		await clean(await request("/api/portability/export"), 200),
	) as PortableExportV1;
	const source = {
		mode: "new" as const,
		id: randomUUID(),
		label: incomingText,
	};
	const mappings = {
		workspaces: { [workspace]: privateWorkspace },
		principals: { [actor]: actor, "a2-peer": null },
	};
	await expect(
		saveImportPlan(runtime, actor, source, document, mappings),
	).rejects.toMatchObject({ code: "invalid-workspace-mapping" });
	const invalid = structuredClone(document);
	invalid.data.workspaces[0].id = `${p}source`;
	const ordinaryMappings = {
		...mappings,
		workspaces: { [workspace]: workspace },
	};
	await expect(
		saveImportPlan(runtime, actor, source, invalid, ordinaryMappings),
	).rejects.toMatchObject({ code: "invalid-source" });
	await expect(
		saveImportPlan(runtime, actor, source, document, {
			...ordinaryMappings,
			principals: { ...mappings.principals, "a2-peer": `${p}principal` },
		}),
	).rejects.toMatchObject({ code: "invalid-principal-mapping" });
	expect(
		(
			await pool.query("select id from import_source where owner_user_id=$1", [
				actor,
			])
		).rowCount,
	).toBe(0);

	const plan = await saveImportPlan(
		runtime,
		actor,
		{ ...source, label: "Standard plan" },
		document,
		ordinaryMappings,
		{ plannerVersion: 2 },
	);
	const path = `/api/portability/import/plans/${plan.id}`;
	expect(await clean(await request(path), 200)).toContain("Standard plan");
	expect(await data("/api/portability/import/sources")).toMatchObject({
		sources: [{ id: source.id, jobs: [{ id: plan.id }] }],
	});
	await pool.query(
		"update import_item set target_id=$2 where job_id=$1 and ordinal=(select min(ordinal) from import_item where job_id=$1)",
		[plan.id, `${p}job-target`],
	);
	const apply = () =>
		request(`${path}/apply`, "POST", {
			planDigest: plan.planDigest,
			counts: plan.report.counts,
		});
	// A batch also guards the rows it read even if the scope was checked earlier.
	await clean(await apply(), 404);
	// Model an immutable job re-created with the same digest by another version.
	await pool.query(
		"update import_job set created_txid=txid_current() where id=$1",
		[plan.id],
	);
	await pool.query(
		"insert into import_run (job_id,owner_user_id) values ($1,$2)",
		[plan.id, actor],
	);
	expect(await data("/api/portability/import/sources")).toEqual({
		sources: [],
	});
	await clean(await request(path), 404);
	await clean(
		await request(
			`/api/portability/import/sources/${source.id}/discard`,
			"POST",
		),
		404,
	);
	await clean(await apply(), 404);
	expect(await data(`${path}/run`)).toEqual({ run: null });
	await clean(await request(`${path}/attachment-parents`), 404);
	await clean(
		await request(
			"/api/portability/import/tasks/a2-hidden-task/activation-review",
		),
		404,
	);
	await clean(
		await request(
			"/api/portability/import/tasks/a2-hidden-task/finish",
			"POST",
			{ reviewDigest: "0".repeat(64), confirm: true },
		),
		404,
	);
});

test("invites, mail and managed account creation cannot resolve the private workspace", async () => {
	expect(await previewInvite("a2-ordinary-token", db)).toMatchObject({
		valid: true,
	});
	expect(await previewInvite("a2-hidden-token", db)).toEqual({ valid: false });
	expect(
		await emailHasTokenInvite(
			"peer@example.test",
			"a2-ordinary-token",
			db,
			Date.now(),
		),
	).toBe(true);
	expect(
		await emailHasTokenInvite(
			"peer@example.test",
			"a2-hidden-token",
			db,
			Date.now(),
		),
	).toBe(false);
	await expect(
		acceptInvite("a2-hidden-token", "a2-peer", "peer@example.test", db),
	).rejects.toThrow("invite not found");
	await expect(
		claimFastInvite(pool, "a2-hidden-token", "a2-peer", "peer@example.test"),
	).rejects.toMatchObject({ reason: "not_found" });
	await expect(
		createInvite(
			{ workspaceId: privateWorkspace, role: "member", email: null },
			actor,
			db,
		),
	).rejects.toThrow("not a workspace member");
	await expect(
		createManagedAccount(
			{
				workspaceId: privateWorkspace,
				guardianId: actor,
				displayName: incomingText,
				password: "example-password",
			},
			db,
		),
	).rejects.toThrow("guardian is not a workspace member");
	const send = vi.fn(async () => ({ ok: true as const }));
	expect(
		await sendInviteMail(
			{
				workspaceId: privateWorkspace,
				token: "a2-hidden-token",
				email: "peer@example.test",
				inviterId: actor,
			},
			{
				database: db,
				mailer: { from: "noreply@example.test", send },
				env: { BETTER_AUTH_URL: "https://example.test" },
			},
		),
	).toEqual({ status: "skipped" });
	expect(send).not.toHaveBeenCalled();
});

test("attachments, warnings and workspace key routes guard lookups using the stored scope", async () => {
	expect(
		await clean(await request("/api/attachments/a2-file/download"), 200),
	).toBe("blob");
	await clean(await request("/api/attachments/a2-hidden-file/download"), 404);
	await clean(await request(`/api/attachments/${p}file/download`), 404);
	await clean(
		await request("/api/attachments/delete", "POST", { id: "a2-hidden-file" }),
		404,
	);
	const retainedJob = hash("a2-retained-job");
	await pool.query(
		`insert into attachment_migration
			(id,owner_user_id,import_source_id,source_attachment_id,source_fingerprint,
			source_metadata,origin_job_id,origin_item_ordinal,document_digest,mapping_digest,
			plan_digest,target_workspace_id,target_parent_kind,target_parent_id)
		values ($1,$2,'a2-source',$3,$4,'{}',$4,0,$4,$4,$4,$5,'task',$6)`,
		[
			randomUUID(),
			actor,
			`${p}source-attachment`,
			retainedJob,
			workspace,
			task,
		],
	);
	const reservation = await clean(
		await request(
			`/api/portability/import/plans/${retainedJob}/attachment-reservations?ordinal=0`,
		),
		404,
	);
	expect(reservation).toContain("migration-not-found");
	const guardedCommentFile = `${p}comment-file`;
	await pool.query(
		`insert into attachment (id,workspace_id,parent_kind,parent_id,key_version,state,
			filename_ciphertext,content_type_ciphertext,dek_wrapped,declared_bytes,observed_bytes,storage_key,uploaded_by)
		values ($1,$2,'comment','a2-comment',1,'committed','a','b','c',4,4,'a2-comment-blob',$3)`,
		[guardedCommentFile, workspace, actor],
	);
	try {
		const commentPath = `/api/v1/tasks/${task}/comments/a2-comment`;
		const observedComment = (await data(`${commentPath}/observation`)).data;
		await clean(
			await request(commentPath, "DELETE", {
				workspaceId: workspace,
				listId: list,
				expectedState: observedComment.stateToken,
				deleteScope: "comment-and-attachments",
			}),
			404,
		);
	} finally {
		await pool.query("delete from attachment where id=$1", [
			guardedCommentFile,
		]);
	}
	expect(storage.get).toHaveBeenCalledTimes(1);
	await pool.query(
		"update attachment set state='deleting',deleted_at=$2 where id=$1",
		["a2-hidden-file", new Date("2026-01-01")],
	);
	await attachmentSweep(pool, storage, { now: fixedNow });
	expect(storage.delete).not.toHaveBeenCalledWith("private-blob");
	expect((await data(`/api/e2e/members/${workspace}/keys`)).canRotate).toBe(
		true,
	);
	await clean(await request(`/api/e2e/members/${privateWorkspace}/keys`), 404);
	await clean(
		await request("/api/e2e/grants/request", "POST", {
			workspaceId: privateWorkspace,
		}),
		404,
	);
	expect((await data("/api/e2e/provision/pending")).workspaces).toEqual([
		{ id: workspace, reason: "no-key", version: 1, commitment: null },
	]);
});

test("earlier reserved grant notices leave room for ordinary notices", async () => {
	await pool.query(
		`insert into key_grant_request(id,membership_id,user_id,workspace_id,requested_version)
		select 'a2-hidden-key-request-' || g, '${privateWorkspace}', $1, $2, g
		from generate_series(1,100) g
		union all select 'a2-key-request','a2-peer-seat','a2-peer',$3,1`,
		[actor, privateWorkspace, workspace],
	);
	await pool.query(
		`insert into key_grant_notice(request_id,requester_id,next_attempt_at)
		select id, user_id, now() - case when id = 'a2-key-request' then interval '1 minute' else interval '2 minute' end
		from key_grant_request where id like 'a2-%key-request%'`,
	);
	await retryGrantNotices(drizzle(runtime, { schema }));
	const notices = await pool.query<{ request_id: string }>(
		"select request_id from key_grant_notice order by request_id",
	);
	expect(notices.rows).toHaveLength(100);
	expect(
		notices.rows.every(({ request_id }) =>
			request_id.startsWith("a2-hidden-key-request-"),
		),
	).toBe(true);
});

describe("retained workspace keys", () => {
	const actorKey = Buffer.alloc(32, 1).toString("base64url");
	const otherKey = Buffer.alloc(32, 2).toString("base64url");
	const commitment = `1.${"a".repeat(64)}`;
	const enc = "a2-enc";
	const provisionWorkspaceId = "a2-provision-workspace";

	beforeAll(async () => {
		await pool.query(
			"insert into workspace (id,kind,owner_id,name) values ($1,'shared',$2,'Provisioning fixture')",
			[provisionWorkspaceId, actor],
		);
		await pool.query(
			`insert into membership (id,workspace_id,user_id,role) values ($1,$2,$3,'owner')`,
			[`${p}provision-seat`, provisionWorkspaceId, actor],
		);
		await pool.query(
			`insert into user_key (id,user_id,public_key,state)
			values ('a2-active-key',$1,$2,'ready'),('a2-other-key','a2-hidden-peer',$3,'ready')`,
			[actor, actorKey, otherKey],
		);
		await pool.query(
			`insert into workspace_key (id,workspace_id,version,commitment,minted_by)
			values ('a2-key',$1,101,$4,$3),('a2-private-key',$2,101,$4,$3)`,
			[workspace, privateWorkspace, actor, commitment],
		);
		await pool.query(
			`insert into membership_key (id,membership_id,user_id,workspace_id,key_version,enc,ciphertext,recipient_public_key,granted_by)
			values ('a2-wrap','a2-seat',$1,$2,101,$5,'ordinary wrap',$4,$1),
				('a2-private-wrap','${privateWorkspace}',$1,$3,101,$5,$6,$4,$1)`,
			[actor, workspace, privateWorkspace, actorKey, enc, secretText],
		);
		await pool.query(
			`insert into key_grant_request (id,membership_id,user_id,workspace_id,requested_version)
			values ('a2-other-ordinary-request','a2-peer-seat','a2-peer',$2,101),
				('a2-other-private-request','a2-hidden-peer-seat','a2-hidden-peer',$3,101),
				('a2-my-ordinary-request','a2-seat',$1,$2,101),
				('a2-my-private-request','${privateWorkspace}',$1,$3,102)`,
			[actor, workspace, privateWorkspace],
		);
		await pool.query(
			`insert into key_grant_request (id,membership_id,user_id,workspace_id,requested_version,state,requested_at)
			values ($1,'a2-seat',$2,$3,101,'ready',now()+interval '1 minute')`,
			[`${p}latest-request`, actor, workspace],
		);
	});

	afterAll(async () => {
		await pool.query(
			"delete from key_grant_request where id like 'a2-other-%-request' or id like 'a2-my-%-request'",
		);
		await pool.query("delete from key_grant_request where id=$1", [
			`${p}latest-request`,
		]);
		await pool.query("delete from membership_key where key_version=101");
		await pool.query("delete from workspace_key where version=101");
		await pool.query(
			"delete from user_key where user_id in ($1,'a2-hidden-peer')",
			[actor],
		);
		await pool.query("delete from membership where workspace_id=$1", [
			provisionWorkspaceId,
		]);
		await pool.query("delete from workspace where id=$1", [
			provisionWorkspaceId,
		]);
	});

	test.each([
		{
			path: "keys/mine",
			field: "keys",
			id: "membershipKeyId",
			visible: ["a2-wrap"],
		},
		{
			path: "grants/pending",
			field: "requests",
			id: "requestId",
			visible: ["a2-my-ordinary-request", "a2-other-ordinary-request"],
		},
		{
			path: "grants/mine",
			field: "requests",
			id: "requestId",
			visible: ["a2-my-ordinary-request"],
		},
	])("$path returns only ordinary rows", async ({
		path,
		field,
		id,
		visible,
	}) => {
		const result = await data(`/api/e2e/${path}`);
		expect(
			result[field].map((row: Record<string, unknown>) => row[id]).sort(),
		).toEqual(visible);
		if (path === "keys/mine")
			expect(result.keys[0].requestId).toBe("a2-my-ordinary-request");
	});

	test.each([
		{
			path: `workspaces/${privateWorkspace}/rotate`,
			status: 404,
			body: { previousVersion: 101, commitment, grants: [] },
		},
		{
			path: "provision",
			status: 403,
			body: {
				workspaceId: provisionWorkspaceId,
				commitment,
				recipientPublicKey: actorKey,
				enc,
				ciphertext: incomingText,
			},
		},
		{
			path: "grants",
			status: 404,
			body: {
				requestId: "a2-other-private-request",
				recipientPublicKey: otherKey,
				enc,
				ciphertext: incomingText,
			},
		},
		{
			path: "grants/fail",
			status: 404,
			body: { requestId: "a2-my-private-request", reason: incomingText },
		},
	])("$path refuses reserved scope before writing a key or failure", async ({
		path,
		status,
		body,
	}) => {
		await clean(await request(`/api/e2e/${path}`, "POST", body), status);
		const result = await pool.query(
			`select state,failure_reason from key_grant_request
			where id in ('a2-other-private-request','a2-my-private-request')`,
		);
		expect(result.rows).toEqual([
			{ state: "key_pending", failure_reason: null },
			{ state: "key_pending", failure_reason: null },
		]);
	});

	test.each([
		"/api/e2e",
		"/api/native/e2e",
	])("%s identity replacement reports the private workspace conflict", async (base) => {
		const body = await clean(
			await request(`${base}/identity/rotate`, "POST", {
				previousPublicKey: actorKey,
				publicKey: Buffer.alloc(32, 3).toString("base64url"),
				passphraseWrapped: "wrap",
				recoveryWrapped: "wrap",
				passphraseSalt: "salt",
				recoverySalt: "salt",
				formatVersion: 1,
				rewraps: ["a2-wrap", "a2-private-wrap"].map((membershipKeyId) => ({
					membershipKeyId,
					enc,
					ciphertext: incomingText,
				})),
			}),
			409,
		);
		expect(JSON.parse(body)).toEqual({ code: "private-workspace-present" });
		expect(
			(
				await pool.query(
					"select public_key from user_key where user_id=$1 and retired_at is null",
					[actor],
				)
			).rows,
		).toEqual([{ public_key: actorKey }]);
	});

	test("the account preview leaves a private key's workspace out of its last-holder warning", async () => {
		const attachmentId = "a2-last-holder-file";
		await pool.query(
			`insert into attachment (id,workspace_id,parent_kind,parent_id,key_version,state,
				filename_ciphertext,content_type_ciphertext,dek_wrapped,declared_bytes,
				observed_bytes,storage_key,uploaded_by)
			values ($1,$2,'task','a2-hidden-task',101,'committed','a','b','c',4,4,$1,$3)`,
			[attachmentId, privateWorkspace, actor],
		);
		try {
			const preview = await data("/api/account/deletion-preview");
			expect(preview.lastHolderWorkspaces).toEqual([]);
			expect(preview.privateWorkspacePresent).toBe(true);
		} finally {
			await pool.query("delete from attachment where id=$1", [attachmentId]);
		}
	});
});

test.each([
	"owner",
	"member",
] as const)("account deletion reports a private workspace to its %s without naming it", async (role) => {
	if (role === "member") {
		await pool.query(
			"update workspace set owner_id='a2-hidden-peer' where id=$1",
			[privateWorkspace],
		);
		await pool.query("update membership set role='member' where id=$1", [
			privateWorkspace,
		]);
	}
	try {
		const preview = await data("/api/account/deletion-preview");
		expect(preview).toEqual({
			privateWorkspacePresent: true,
			soleOwnerWorkspaces: [{ id: workspace, name: "Standard workspace" }],
			lastHolderWorkspaces: [],
		});
		const body = await clean(
			await request("/api/account/delete", "POST", {
				acknowledgeKeyLoss: true,
			}),
			409,
		);
		expect(JSON.parse(body)).toEqual({ code: "private-workspace-present" });
	} finally {
		if (role === "member") {
			await pool.query("update workspace set owner_id=$1 where id=$2", [
				actor,
				privateWorkspace,
			]);
			await pool.query("update membership set role='owner' where id=$1", [
				privateWorkspace,
			]);
		}
	}
	expect(
		(
			await pool.query(
				'select id from "user" where id=$1 and deleted_at is null',
				[actor],
			)
		).rowCount,
	).toBe(1);
});

test("notification producers and outbox exclude private work before storing or rendering text", async () => {
	const pending = {
		recipientUserId: actor,
		event: {
			kind: "assign" as const,
			taskId: `${p}task`,
			taskTitle: secretText,
			actorUserId: "a2-peer",
		},
	};
	const events: CollectedEvent[] = [];
	await withEventCollector(events, async () => {
		collectEvent(pending);
		collectEvent({
			...pending,
			event: { ...pending.event, taskId: task, taskTitle: "Standard task" },
		});
	});
	expect(events.map(({ event }) => event.taskId)).toEqual([task]);

	expect((await overdueSweep(db, { now: fixedNow })).scanned).toBe(1);
	await scanTick(db, { now: fixedNow });
	const reminders = await pool.query(
		"select task_id, recipient_user_id from reminder_state order by task_id, recipient_user_id",
	);
	expect(reminders.rows).toEqual([{ task_id: task, recipient_user_id: actor }]);
	const payload = { kind: "assign", taskId: `${p}task`, taskTitle: secretText };
	const outbox = await enqueueOutboxBatch(
		db,
		[
			{
				reminderStateId: null,
				recipientUserId: actor,
				channelKind: "ntfy",
				payload,
				idempotencyKey: "a2-private-test",
				nextAttemptAt: fixedNow,
			},
			{
				reminderStateId: null,
				recipientUserId: actor,
				channelKind: "ntfy",
				payload: { ...payload, taskId: "a2-hidden-task" },
				idempotencyKey: "a2-private-ancestry-test",
				nextAttemptAt: fixedNow,
			},
		],
		{ maxQueuedPerUser: 10, refusedLogged: new Set() },
	);
	expect(outbox).toEqual(["duplicate", "duplicate"]);
	expect(
		(
			await pool.query(
				"select id from notification_outbox where payload->>'taskTitle'=$1",
				[secretText],
			)
		).rowCount,
	).toBe(0);
	expect(renderPayload(payload)).toBeNull();
	expect(
		renderPayload({ ...payload, taskId: task, taskTitle: "Standard task" })
			?.title,
	).toBe("Standard task");
	const dispatch = createSendFn({
		database: db,
		ackBaseUrl: null,
		allowedPrivateCIDRs: [],
		deadlineMs: 1000,
	});
	const dispatched = await dispatch(
		{
			id: randomUUID(),
			reminderStateId: null,
			recipientUserId: actor,
			channelKind: "ntfy",
			payload,
			attempts: 0,
			claimedBy: "test",
		},
		new AbortController().signal,
	);
	expect(dispatched).toMatchObject({
		ok: false,
		error: "dispatch: notification authority unavailable",
	});

	const claimed = {
		id: randomUUID(),
		reminderStateId: null,
		recipientUserId: actor,
		channelKind: "ntfy" as const,
		payload: { ...payload, taskId: "a2-hidden-task" },
		attempts: 0,
		claimedBy: "test",
	};
	await pool.query(
		`insert into notification_outbox
			(id,recipient_user_id,channel_kind,payload,idempotency_key,status,claimed_by)
		values ($1,$2,'ntfy',$3,$1,'sending',$4)`,
		[claimed.id, actor, claimed.payload, claimed.claimedBy],
	);
	const deniedDelivery = {
		ok: false,
		policyRejected: true,
		error: "dispatch: the recipient is no longer a member",
	};
	expect(await deliveryRefusal(db, claimed)).toMatchObject(deniedDelivery);
	// A reserved task within an ordinary list still fails the last delivery check.
	await pool.query("update notification_outbox set payload=$2 where id=$1", [
		claimed.id,
		{ ...claimed.payload, taskId: `${p}child` },
	]);
	expect(await deliveryRefusal(db, claimed)).toMatchObject(deniedDelivery);

	const queued = randomUUID();
	const terminal = randomUUID();
	const ordinary = randomUUID();
	await pool.query(
		`insert into notification_outbox
			(id,recipient_user_id,channel_kind,payload,idempotency_key,status,next_attempt_at,created_at)
		values ($1,$4,'ntfy',$5,$1,'queued','2025-01-01','2025-01-01'),
			($2,$4,'ntfy',$5,$2,'sent','2025-01-01','2025-01-01'),
			($3,$4,'ntfy',$6,$3,'queued','2025-01-02','2025-01-02')`,
		[
			queued,
			terminal,
			ordinary,
			actor,
			claimed.payload,
			{ ...payload, taskId: task },
		],
	);
	await pool.query(
		"update notification_outbox set claimed_at='2025-01-01',payload=$2 where id=$1",
		[claimed.id, claimed.payload],
	);
	expect((await claimBatch(db, 1, "test")).map(({ id }) => id)).toEqual([
		ordinary,
	]);
	expect(await reclaimExpired(db, 60_000, 10)).toEqual({
		reclaimed: 0,
		abandoned: 0,
	});
	expect(await pruneTerminal(db, 60_000, 10)).toBe(0);
});

test.each([
	{
		mode: "private",
		query: "hidden@example.test",
		ordinary: "peer@example.test",
	},
	{ mode: "directory", query: "hidden-", ordinary: "Both" },
])("the $mode user lookup ignores reserved memberships", async ({
	mode,
	query,
	ordinary,
}) => {
	const options = { DITERO_DISCOVERY: mode };
	const extraWorkspace = "a2-lookup-workspace";
	const recipientSeat = `${p}lookup-recipient`;
	await pool.query(
		"insert into workspace (id,kind,owner_id,name) values ($1,'shared','a2-peer','Lookup')",
		[extraWorkspace],
	);
	try {
		await pool.query(
			`insert into membership (id,workspace_id,user_id,role) values
				($1,$2,$3,'member'),
				('a2-lookup-seat',$2,'a2-hidden-peer','member'),
				($4,$5,'a2-hidden-peer','member')`,
			[`${p}lookup-caller`, extraWorkspace, actor, recipientSeat, workspace],
		);
		expect(await lookupUsers(query, actor, db, options)).toEqual([]);
		expect(await lookupUsers(ordinary, actor, db, options)).toEqual([
			{ id: "a2-peer", name: "Both workspaces", image: null },
		]);
	} finally {
		await pool.query("delete from membership where workspace_id=$1 or id=$2", [
			extraWorkspace,
			recipientSeat,
		]);
		await pool.query("delete from workspace where id=$1", [extraWorkspace]);
	}
});

test.each([
	{ mode: "email", mentions: "@peer@example.test @hidden@example.test" },
	{ mode: "name", mentions: "@Both @Hidden" },
])("the public comment API resolves $mode mentions through ordinary memberships", async ({
	mentions,
}) => {
	const seat = `${p}mention-seat`;
	await pool.query(
		"insert into membership (id,workspace_id,user_id,role) values ($1,$2,'a2-hidden-peer','member')",
		[seat, workspace],
	);
	await pool.query(
		"update \"user\" set name='Hidden recipient' where id='a2-hidden-peer'",
	);
	apiEvents.length = 0;
	try {
		const path = `/api/v1/tasks/${task}`;
		const { data: observation } = await data(`${path}/observation`);
		await clean(
			await request(`${path}/comments`, "POST", {
				workspaceId: workspace,
				listId: list,
				expectedTaskState: observation.stateToken,
				body: `Ordinary comment ${mentions}`,
			}),
			200,
		);
		expect(apiEvents.map(({ recipientUserId }) => recipientUserId)).toEqual([
			"a2-peer",
		]);
	} finally {
		await pool.query("delete from membership where id=$1", [seat]);
		await pool.query("update \"user\" set name=$1 where id='a2-hidden-peer'", [
			secretText,
		]);
	}
});

test("the attachment abort and quota paths ignore reserved attachments", async () => {
	const attachmentId = `${p}quota-file`;
	await pool.query(
		`insert into attachment (id,workspace_id,parent_kind,parent_id,key_version,state,
			filename_ciphertext,content_type_ciphertext,dek_wrapped,declared_bytes,storage_key,
			uploaded_by,reservation_expires_at)
		values ($1,$2,'task',$3,1,'reserved','a','b','c',100,'a2-private-reservation',$4,now()+interval '1 hour')`,
		[attachmentId, workspace, task, actor],
	);
	const client = await pool.connect();
	try {
		expect(await attachmentQuotaWouldExceed(client, workspace, 1, 10)).toBe(
			false,
		);
		expect(await attachmentQuotaWouldExceed(client, workspace, 11, 10)).toBe(
			true,
		);
		await clean(
			await request("/api/attachments/abort", "POST", { id: attachmentId }),
			404,
		);
		expect(
			(
				await client.query("select state from attachment where id=$1", [
					attachmentId,
				])
			).rows,
		).toEqual([{ state: "reserved" }]);
		expect(storage.delete).not.toHaveBeenCalledWith("a2-private-reservation");
	} finally {
		await client.query("delete from attachment where id=$1", [attachmentId]);
		client.release();
	}
});

test.each([
	{
		reason: "a reserved reminder ID",
		reminderId: `${p}ack-reminder`,
		taskId: "z-a2-task",
	},
	{
		reason: "a reserved task ancestor",
		reminderId: "a2-ack-reminder",
		taskId: "a2-active-hidden-task",
	},
])("an acknowledgement cannot complete a task through $reason", async ({
	reminderId,
	taskId,
}) => {
	const capabilityId = randomUUID();
	const secret = randomUUID();
	await pool.query(
		`insert into reminder_state (id,task_id,occurrence_at,recipient_user_id,status,fire_count)
		values ($1,$2,$3,$4,'pending',1)`,
		[reminderId, taskId, fixedNow, actor],
	);
	await pool.query(
		`insert into ack_capability (id,token_hash,reminder_state_id,recipient_user_id,action,expires_at)
		values ($1,$2,$3,$4,'complete',now()+interval '1 day')`,
		[capabilityId, hashAckToken(secret), reminderId, actor],
	);
	try {
		expect(await redeemAckCapability(db, secret, "capability")).toBeNull();
		expect(
			(await pool.query("select done from task where id=$1", [taskId])).rows,
		).toEqual([{ done: false }]);
	} finally {
		await pool.query("delete from ack_capability where id=$1", [capabilityId]);
		await pool.query("delete from reminder_state where id=$1", [reminderId]);
	}
});

test.each([
	{ path: "wake", fireCount: 0 },
	{ path: "escalation", fireCount: 1 },
])("the scheduler omits reserved $path rows before acquiring producer authority", async ({
	fireCount,
}) => {
	const ids = [`${p}sweep-reminder`, "a2-sweep-reminder"];
	const transactions = vi.spyOn(db, "transaction");
	try {
		await scanTick(db, { now: fixedNow });
		const ordinaryCalls = transactions.mock.calls.length;
		transactions.mockClear();
		await pool.query(
			`insert into reminder_state (id,task_id,occurrence_at,recipient_user_id,status,fire_count,next_attempt_at)
			values ($1,'z-a2-task',$3,$4,'pending',$5,$3),
				($2,'a2-active-hidden-task',$3,$4,'pending',$5,$3)`,
			[...ids, fixedNow, actor, fireCount],
		);
		await scanTick(db, { now: fixedNow });
		expect(transactions).toHaveBeenCalledTimes(ordinaryCalls);
	} finally {
		transactions.mockRestore();
		await pool.query("delete from reminder_state where id=any($1::text[])", [
			ids,
		]);
	}
});

test("delivery completion rechecks the ancestry stored by the claim", async () => {
	const row = {
		id: randomUUID(),
		reminderStateId: null,
		recipientUserId: actor,
		channelKind: "ntfy" as const,
		payload: {
			kind: "assign",
			taskId: "a2-hidden-task",
			taskTitle: secretText,
		},
		attempts: 0,
		claimedBy: "a2-completion",
	};
	await pool.query(
		`insert into notification_outbox (id,recipient_user_id,channel_kind,payload,idempotency_key,status,claimed_by)
		values ($1,$2,'ntfy',$3,$1,'sending',$4)`,
		[row.id, actor, row.payload, row.claimedBy],
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	try {
		expect(
			await completeDelivery(db, row, { ok: true, status: 200 }, row.claimedBy),
		).toMatchObject({ applied: false });
		expect(
			(
				await pool.query(
					"select status,attempts from notification_outbox where id=$1",
					[row.id],
				)
			).rows,
		).toEqual([{ status: "sending", attempts: 0 }]);
		expect(
			(
				await pool.query("select 1 from delivery_attempt where outbox_id=$1", [
					row.id,
				])
			).rowCount,
		).toBe(0);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(secretText);
	} finally {
		warn.mockRestore();
		await pool.query("delete from notification_outbox where id=$1", [row.id]);
	}
});

test("native push open, poll and receipt check the retained notification scope", async () => {
	const [
		sessionId,
		deviceId,
		secret,
		standardNotice,
		hiddenNotice,
		directNotice,
	] = Array.from({ length: 6 }, () => randomUUID());
	const ids = [standardNotice, hiddenNotice, directNotice];
	await pool.query(
		"insert into session (id,token,user_id,expires_at,created_at,updated_at) values ($1,$2,$3,now()+interval '1 day',now(),now())",
		[sessionId, secret, actor],
	);
	await pool.query(
		"insert into user_device (id,user_id,label) values ($1,$2,'Test')",
		[deviceId, actor],
	);
	await pool.query(
		"insert into native_session_link (session_id,user_id,device_id) values ($1,$2,$3)",
		[sessionId, actor, deviceId],
	);
	try {
		const owner = await lookupNativeSession(runtime, secret);
		if (!owner) throw new Error("Native session fixture missing");
		const store = new NativePushStore(
			runtime,
			createFieldKeyRing({ current: Buffer.alloc(32, 7).toString("base64") }),
		);
		const { registrationId } = await store.register(owner, {
			provider: "desktop",
		});
		await pool.query(
			`insert into notification_outbox (id,recipient_user_id,native_registration_id,channel_kind,payload,idempotency_key,status)
			values ($1,$4,$5,'nativepush',$6,$1,'sent'),
				($2,$4,$5,'nativepush',$7,$2,'sent'),
				($3,$4,$5,'nativepush',$8,$3,'sent')`,
			[
				...ids,
				actor,
				registrationId,
				{ kind: "assign", taskId: task },
				{ kind: "assign", taskId: "a2-hidden-task", taskTitle: secretText },
				{
					kind: "mention",
					taskId: task,
					commentId: `${p}comment`,
					taskTitle: secretText,
				},
			],
		);
		await pool.query(
			`insert into native_desktop_mailbox (notification_id,registration_id,user_id,expires_at)
			select id,$2,$3,now()+interval '1 day' from unnest($1::text[]) as id`,
			[ids, registrationId, actor],
		);
		expect(
			await store.open(owner, {
				registrationId,
				notificationId: standardNotice,
			}),
		).toMatchObject({ kind: "task", taskId: task });
		expect(await store.pollDesktop(owner, registrationId)).toEqual([
			{ version: "1", registrationId, notificationId: standardNotice },
		]);
		for (const notificationId of [hiddenNotice, directNotice]) {
			expect(
				await store.open(owner, { registrationId, notificationId }),
			).toBeNull();
			expect(
				await store.receiptDesktop(owner, { registrationId, notificationId }),
			).toBe(false);
		}
	} finally {
		await pool.query(
			"delete from notification_outbox where id=any($1::text[])",
			[ids],
		);
		await pool.query("delete from session where id=$1", [sessionId]);
		await pool.query("delete from user_device where id=$1", [deviceId]);
	}
});
