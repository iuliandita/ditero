import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { Pool } from "pg";
import { afterAll, expect, test } from "vitest";
import { deriveTextKey, sealText } from "../../src/domain/e2e/text.ts";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import { queries } from "../../src/zero/queries.ts";
import { schema } from "../../src/zero/schema.gen.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: databaseURL });
afterAll(() => pool.end());
const p = PRIVATE_ID_PREFIX;
const privateWorkspace = newPrivateId();
const privateList = newPrivateId();
const privateTask = newPrivateId();
const eventId = "00000000-0000-4000-8000-000000000001";

test("standard sync hides reserved rows and related rows even when the caller belongs to both workspaces", async () => {
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query("set local statement_timeout = '5s'");
		// Keep the read guards exercised against both valid private content and
		// deliberately mixed rows. Roll back the fixture and DDL together.
		const malformedChecks = [
			"attachment_standard_ids",
			"comment_standard_ids",
			"dashboard_standard_ids",
			"focus_session_standard_ids",
			"folder_standard_ids",
			"habit_log_scope_ids",
			"invite_standard_ids",
			"karma_event_scope_ids",
			"label_standard_ids",
			"list_scope_ids",
			"membership_scope_ids",
			"reminder_state_standard_ids",
			"task_scope_ids",
			"task_assignee_standard_ids",
			"task_label_standard_ids",
			"template_standard_ids",
			"view_standard_ids",
			"workspace_access_scope_scope_ids",
		];
		const constraints = await client.query<{ ddl: string }>(
			`
			select format('alter table %s drop constraint %I', conrelid::regclass, conname) as ddl
			from pg_constraint where connamespace = 'public'::regnamespace and conname = any($1)
		`,
			[malformedChecks],
		);
		expect(constraints.rowCount).toBe(malformedChecks.length);
		for (const { ddl } of constraints.rows) await client.query(ddl);
		const key = await deriveTextKey(new Uint8Array(32), privateWorkspace, 1);
		const sealedName = await sealText(
			"Hidden workspace",
			key,
			"workspace.name",
			privateWorkspace,
		);
		const sealedList = await sealText(
			"Hidden list",
			key,
			"list.title",
			privateList,
		);
		const sealedTask = await sealText(
			"Hidden task",
			key,
			"task.title",
			privateTask,
		);
		await client.query(`
			insert into "user" (id, name, email) values
				('a1-actor', 'Actor', 'a1-actor@example.test'),
				('a1-kid', 'Kid', 'a1-kid@example.test'),
				('a1-guardian', 'Guardian', 'a1-guardian@example.test'),
				('a1-other', 'Other', 'a1-other@example.test');
			insert into workspace (id, name, owner_id) values
				('a1-workspace', 'Standard', 'a1-actor'),
				('${privateWorkspace}', '${sealedName}', 'a1-actor'),
				('a1-no-standard-seat', 'Hidden', 'a1-other');
			insert into membership (id, workspace_id, user_id, role) values
				('a1-seat', 'a1-workspace', 'a1-actor', 'owner'),
				('${privateWorkspace}', '${privateWorkspace}', 'a1-actor', 'owner'),
				('a1-kid-seat', '${privateWorkspace}', 'a1-kid', 'member'),
				('${p}seat', 'a1-no-standard-seat', 'a1-actor', 'admin'),
				('${p}other-seat', 'a1-workspace', 'a1-other', 'member');
			insert into managed_account (id, user_id, guardian_id) values
				('a1-managed-kid', 'a1-kid', 'a1-guardian'),
				('a1-managed-other', 'a1-other', 'a1-actor');
			insert into folder (id, workspace_id, name, sort_key) values
				('a1-folder', 'a1-workspace', 'Standard', 'a0'),
				('${p}folder', 'a1-workspace', 'Hidden', 'a1'),
				('a1-hidden-folder', '${privateWorkspace}', 'Hidden', 'a0');
			insert into list (id, workspace_id, folder_id, owner_id, title, sort_key) values
				('a1-list', 'a1-workspace', null, 'a1-actor', 'Standard', 'a0'),
				('${privateList}', '${privateWorkspace}', null, 'a1-actor', '${sealedList}', 'a0'),
				('${p}list', 'a1-workspace', null, 'a1-actor', 'Hidden', 'a1'),
				('a1-hidden-list', '${privateWorkspace}', null, 'a1-actor', 'Hidden', 'a0'),
				('a1-private-folder-list', 'a1-workspace', '${p}folder', 'a1-actor', 'Hidden', 'a2');
			insert into task (id, list_id, title, parent_id, sort_key) values
				('a1-task', 'a1-list', 'Standard', null, 'a0'),
				('${privateTask}', '${privateList}', '${sealedTask}', null, 'a0'),
				('${p}task', 'a1-list', 'Hidden', null, 'a1'),
				('a1-hidden-task', 'a1-hidden-list', 'Hidden', null, 'a0'),
				('a1-private-list-task', '${p}list', 'Hidden', null, 'a0'),
				('${p}child', 'a1-list', 'Hidden', '${p}task', 'a1');
			insert into label (id, workspace_id, name) values
				('a1-label', 'a1-workspace', 'Standard'),
				('${p}label', 'a1-workspace', 'Hidden'),
				('a1-hidden-label', '${privateWorkspace}', 'Hidden');
			insert into task_label (id, task_id, label_id) values
				('a1-edge', 'a1-task', 'a1-label'),
				('a1-hidden-label-edge', 'a1-task', '${p}label'),
				('a1-hidden-task-edge', '${p}task', 'a1-label'),
				('${p}edge', 'a1-task', 'a1-hidden-label');
			insert into task_assignee (id, task_id, user_id) values
				('a1-assignee', 'a1-task', 'a1-actor'),
				('a1-hidden-assignee', '${p}task', 'a1-actor'),
				('${p}assignee', 'a1-task', 'a1-other');
			insert into comment (id, task_id, author_id, body) values
				('a1-comment', 'a1-task', 'a1-actor', 'Standard'),
				('a1-hidden-comment', '${p}task', 'a1-actor', 'Hidden'),
				('${p}comment', 'a1-task', 'a1-actor', 'Hidden');
			insert into template (id, workspace_id, kind, name, content, created_by) values
				('a1-template', 'a1-workspace', 'list', 'Standard', '{}', 'a1-actor'),
				('a1-hidden-template', '${privateWorkspace}', 'list', 'Hidden', '{}', 'a1-actor'),
				('${p}template', 'a1-workspace', 'list', 'Hidden', '{}', 'a1-actor');
			insert into invite (id, workspace_id, token, created_by, attach_task_id) values
				('a1-invite', 'a1-workspace', 'a1-token-a', 'a1-actor', null),
				('a1-hidden-invite', '${privateWorkspace}', 'a1-token-b', 'a1-actor', null),
				('a1-private-task-invite', 'a1-workspace', 'a1-token-c', 'a1-actor', '${p}task'),
				('${p}invite', 'a1-workspace', 'a1-token-d', 'a1-actor', null),
				('a1-private-seat-invite', 'a1-no-standard-seat', 'a1-token-e', 'a1-other', null);
			insert into attachment (id, workspace_id, parent_kind, parent_id, key_version, state,
				filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes, storage_key, uploaded_by)
			select id, workspace_id, 'task', task_id, 1, 'committed', 'a', 'b', 'c', 10, id, 'a1-actor'
			from (values
				('a1-attachment', 'a1-workspace', 'a1-task'),
				('a1-hidden-attachment', '${privateWorkspace}', 'a1-hidden-task'),
				('a1-private-parent-attachment', 'a1-workspace', '${p}task'),
				('${p}attachment', 'a1-workspace', 'a1-task')
			) as fixtures(id, workspace_id, task_id);
			insert into view (id, workspace_id, owner_id, name, filter, display, sort_key, scope) values
				('a1-view', null, 'a1-actor', 'Standard', '{}', '{}', 'a0', 'personal'),
				('a1-shared-view', 'a1-workspace', 'a1-actor', 'Standard', '{}', '{}', 'a1', 'workspace'),
				('a1-hidden-view', '${privateWorkspace}', 'a1-actor', 'Hidden', '{}', '{}', 'a0', 'workspace'),
				('a1-private-scope-view', '${privateWorkspace}', 'a1-actor', 'Hidden', '{}', '{}', 'a1', 'personal'),
				('${p}view', null, 'a1-actor', 'Hidden', '{}', '{}', 'a2', 'personal');
			insert into dashboard (id, workspace_id, owner_id, name, sort_key, scope) values
				('a1-dashboard', null, 'a1-actor', 'Standard', 'a0', 'personal'),
				('a1-shared-dashboard', 'a1-workspace', 'a1-actor', 'Standard', 'a1', 'workspace'),
				('a1-hidden-dashboard', '${privateWorkspace}', 'a1-actor', 'Hidden', 'a0', 'workspace'),
				('a1-private-scope-dashboard', '${privateWorkspace}', 'a1-actor', 'Hidden', 'a1', 'personal'),
				('${p}dashboard', null, 'a1-actor', 'Hidden', 'a2', 'personal');
			insert into habit_log (id, habit_id, date, status, completed_by) values
				('a1-log', 'a1-task', '2026-01-01', 'done', 'a1-actor'),
				('a1-hidden-log', '${p}task', '2026-01-01', 'done', 'a1-actor'),
				('${p}log', 'a1-task', '2026-01-02', 'done', 'a1-actor');
			insert into reminder_state (id, task_id, occurrence_at, recipient_user_id) values
				('a1-reminder', 'a1-task', '2026-01-01', 'a1-actor'),
				('a1-hidden-reminder', '${p}task', '2026-01-01', 'a1-actor'),
				('${p}reminder', 'a1-task', '2026-01-02', 'a1-actor');
			insert into focus_session (id, user_id, task_id, kind, started_at, ended_at, duration_sec) values
				('a1-focus', 'a1-actor', null, 'work', now(), now(), 0),
				('a1-linked-focus', 'a1-actor', 'a1-task', 'work', now(), now(), 0),
				('a1-hidden-focus', 'a1-actor', '${p}task', 'work', now(), now(), 0),
				('${p}focus', 'a1-actor', null, 'work', now(), now(), 0);
			insert into karma_event (id, user_id, task_id, date, reason, delta) values
				('a1-karma', 'a1-actor', 'a1-task', '2026-01-01', 'task_complete', 1),
				('${p}karma', 'a1-actor', '${p}task', '2026-01-01', 'task_complete', 1);
			insert into task_notification_activation (task_id, status, generation) values
				('a1-task', 'pending', 1),
				('${p}task', 'pending', 1);
			insert into task_completion_event (id, task_id, actor_user_id, recorded_at, origin, action,
				before_due_all_day, before_done, after_done) values
				('${eventId}', 'a1-task', 'a1-actor', now(), 'member_mutation', 'complete', false, false, true),
				('00000000-0000-4000-8000-000000000002', '${p}task', 'a1-actor', now(), 'member_mutation', 'complete', false, false, true);
		`);

		const db = zeroNodePg(schema, client);
		const ctx = { id: "a1-actor" };
		const screens = {
			"workspaces.mine": [
				db.run(queries.workspaces.mine.fn({ ctx, args: undefined })),
				["a1-workspace"],
			],
			"lists.mine": [
				db.run(queries.lists.mine.fn({ ctx, args: undefined })),
				["a1-list"],
			],
			"folders.mine": [
				db.run(queries.folders.mine.fn({ ctx, args: undefined })),
				["a1-folder"],
			],
			"tasks.mine": [
				db.run(queries.tasks.mine.fn({ ctx, args: undefined })),
				["a1-task"],
			],
			"labels.mine": [
				db.run(queries.labels.mine.fn({ ctx, args: undefined })),
				["a1-label"],
			],
			"taskLabels.mine": [
				db.run(queries.taskLabels.mine.fn({ ctx, args: undefined })),
				["a1-edge"],
			],
			"assignees.mine": [
				db.run(queries.assignees.mine.fn({ ctx, args: undefined })),
				["a1-assignee"],
			],
			"comments.mine": [
				db.run(queries.comments.mine.fn({ ctx, args: undefined })),
				["a1-comment"],
			],
			"memberships.mine": [
				db.run(queries.memberships.mine.fn({ ctx, args: undefined })),
				["a1-seat"],
			],
			"workspaceAccessScopes.own": [
				db.run(queries.workspaceAccessScopes.own.fn({ ctx, args: undefined })),
				["a1-seat"],
			],
			"managedAccounts.mine": [
				db.run(queries.managedAccounts.mine.fn({ ctx, args: undefined })),
				["a1-managed-other"],
			],
			"invites.forWorkspace": [
				db.run(queries.invites.forWorkspace.fn({ ctx, args: undefined })),
				["a1-invite"],
			],
			"attachments.mine": [
				db.run(queries.attachments.mine.fn({ ctx, args: undefined })),
				["a1-attachment"],
			],
			"templates.mine": [
				db.run(queries.templates.mine.fn({ ctx, args: undefined })),
				["a1-template"],
			],
			"views.mine": [
				db.run(queries.views.mine.fn({ ctx, args: undefined })),
				["a1-shared-view", "a1-view"],
			],
			"dashboards.mine": [
				db.run(queries.dashboards.mine.fn({ ctx, args: undefined })),
				["a1-dashboard", "a1-shared-dashboard"],
			],
			dashboardsSubset: [
				db.run(
					queries.dashboards.mine.fn({
						ctx,
						args: { workspaceIds: [privateWorkspace] },
					}),
				),
				["a1-dashboard"],
			],
			"habitLogs.mine": [
				db.run(queries.habitLogs.mine.fn({ ctx, args: undefined })),
				["a1-log"],
			],
			"karmaEvents.mine": [
				db.run(queries.karmaEvents.mine.fn({ ctx, args: undefined })),
				["a1-karma"],
			],
			"reminderStates.mine": [
				db.run(queries.reminderStates.mine.fn({ ctx, args: undefined })),
				["a1-reminder"],
			],
			"focusSessions.mine": [
				db.run(queries.focusSessions.mine.fn({ ctx, args: undefined })),
				["a1-focus", "a1-linked-focus"],
			],
		} as const;
		// A new query needs a fixture above or a reviewed entry here.
		const checkedBelow = [
			"taskCompletionEvents.latest",
			"taskCompletionEvents.page",
			"taskImportActivations.mine",
		];
		const noContentReference = [
			"accountSetup",
			"focusIntervalStarts",
			"karma",
			"notificationChannels",
			"userPrefs",
		];
		expect(
			// The registry also holds "~" type markers.
			Object.entries(queries)
				.filter(([group]) => group !== "~")
				.flatMap(([group, entries]) =>
					Object.keys(entries).map((name) => `${group}.${name}`),
				)
				.filter(
					(name) =>
						!name.includes("~") &&
						!noContentReference.includes(name.split(".")[0]),
				)
				.sort(),
		).toEqual(
			[...Object.keys(screens), ...checkedBelow]
				.filter((name) => name !== "dashboardsSubset")
				.sort(),
		);
		const rows = await Promise.all(
			Object.entries(screens).map(async ([name, [query, expected]]) => ({
				name,
				actual: (await query).map(({ id }) => id).sort(),
				expected,
			})),
		);
		for (const { name, actual, expected } of rows)
			expect.soft(actual, name).toEqual(expected);

		const activations = await db.run(
			queries.taskImportActivations.mine.fn({ ctx, args: undefined }),
		);
		expect.soft(activations.map(({ taskId }) => taskId)).toEqual(["a1-task"]);
		for (const [taskId, expected] of [
			["a1-task", [eventId]],
			[`${p}task`, []],
		] as const) {
			const latest = await db.run(
				queries.taskCompletionEvents.latest.fn({
					ctx,
					args: { taskId, habitDate: null },
				}),
			);
			const page = await db.run(
				queries.taskCompletionEvents.page.fn({
					ctx,
					args: { taskId, cursor: null },
				}),
			);
			expect.soft(latest.map(({ id }) => id)).toEqual(expected);
			expect.soft(page.map(({ id }) => id)).toEqual(expected);
			if (taskId === "a1-task") expect(latest[0]?.actor?.id).toBe("a1-actor");
		}
	} finally {
		await client.query("rollback");
		client.release();
	}
}, 20_000);
