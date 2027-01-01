import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { standardIds } from "../../db/standard-ids.ts";
import { apiResult, PublicApiError } from "../../domain/public-api.ts";
import { taskStateToken, visibleTaskSnapshot } from "./task-observation.ts";
import type { ApiActor } from "./tokens.ts";

export function canonicalChildRow(row: Record<string, unknown>): string {
	return JSON.stringify(
		Object.fromEntries(
			Object.keys(row)
				.sort()
				.map((key) => [key, row[key]]),
		),
	);
}
const unavailable = () =>
	new PublicApiError(503, "temporarily-unavailable", "Try again shortly");

// Native deletion bypasses the observation for cascades and attachment retirement.
export async function assertStandardDeletionScope(
	client: PoolClient,
	kind: "task" | "list",
	id: string,
) {
	const taskScope = kind === "task" ? "id=$1 or parent_id=$1" : "list_id=$1";
	const listParent =
		kind === "list" ? "or (parent_kind='list' and parent_id=$1)" : "";
	const listDependents =
		kind === "list"
			? `union all select 1 from calendar_feed where list_id=$1 and not (${standardIds("workspace_id")})
			union all select 1 from inbound_webhook where list_id=$1 and not (${standardIds("workspace_id")})`
			: "";
	const hidden = await client.query(
		`with tasks as (select id,list_id,parent_id from task where ${taskScope})
		select 1 from (
			select 1 from tasks t join list l on l.id=t.list_id
				where not (${standardIds("t.id", "t.list_id", "t.parent_id", "l.workspace_id", "l.folder_id")})
			union all select 1 from comment where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from task_assignee where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from task_label e join label l on l.id=e.label_id
				where e.task_id in (select id from tasks) and not (${standardIds("e.id", "e.label_id", "l.workspace_id")})
			union all select 1 from habit_log where habit_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from task_completion_event where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from imported_completion_event where task_id in (select id from tasks) and not (${standardIds("id", "source_row_id")})
			union all select 1 from reminder_state where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from invite where attach_task_id in (select id from tasks) and not (${standardIds("id", "workspace_id")})
			union all select 1 from focus_session where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from karma_event where task_id in (select id from tasks) and not (${standardIds("id")})
			union all select 1 from task_notification_activation where task_id in (select id from tasks) and not (${standardIds("owning_source_id", "owning_job_id", "expected_relationships#>>'{evidence,workspaceId}'")})
			union all select 1 from attachment where not (${standardIds("id", "workspace_id", "parent_id")})
				and ((parent_kind='task' and parent_id in (select id from tasks))
					or (parent_kind='comment' and parent_id in (select id from comment where task_id in (select id from tasks)))
					${listParent})
			${listDependents}
		) dependents limit 1`,
		[id],
	);
	if (hidden.rowCount)
		throw new PublicApiError(404, "not-found", "Resource not found");
}

export async function observeDeletionChildren(
	client: PoolClient,
	taskId: string,
	listId: string,
) {
	const deadline = performance.now() + 5000;
	const check = () => {
		if (performance.now() >= deadline) throw unavailable();
	};
	const hash = createHash("sha256");
	const frame = (value: string) => {
		const bytes = Buffer.from(value);
		hash.update(`${bytes.length}:`);
		hash.update(bytes);
	};
	frame(JSON.stringify(["task.delete.children.v1", taskId, listId]));
	// One cursor snapshot, bounded pages, and every persisted task column. Preserve timestamp microseconds.
	await client.query(
		`declare api_deletion_children no scroll cursor for
 select to_jsonb(t) || jsonb_build_object(
 'due_at',to_char(t.due_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
 'created_at',to_char(t.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
 'completed_at',to_char(t.completed_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
 'recurrence_anchor_at',to_char(t.recurrence_anchor_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) as row
 from task t join list l on l.id=t.list_id
 where t.parent_id=$1 and ${standardIds("t.id", "t.list_id", "t.parent_id", "l.workspace_id", "l.folder_id")}
 order by t.id collate "C"`,
		[taskId],
	);
	let count = 0;
	try {
		for (;;) {
			check();
			await client.query("select set_config('statement_timeout', $1, true)", [
				`${Math.max(1, Math.ceil(deadline - performance.now()))}ms`,
			]);
			const page = await client.query<{ row: Record<string, unknown> }>(
				"fetch forward 256 from api_deletion_children",
			);
			check();
			if (!page.rowCount) break;
			for (const { row } of page.rows) {
				check();
				if (row.list_id !== listId)
					throw new PublicApiError(
						409,
						"task-state-changed",
						"Child task scope changed",
					);
				frame(canonicalChildRow(row));
				count++;
			}
		}
		check();
		frame(JSON.stringify(count));
		return { version: 1 as const, count, token: hash.digest("hex") };
	} finally {
		// On SQL cancellation the transaction is aborted and the outer rollback closes the cursor.
		await client
			.query("close api_deletion_children")
			.catch((error: unknown) => {
				if (
					!(
						error &&
						typeof error === "object" &&
						"code" in error &&
						error.code === "25P02"
					)
				)
					throw error;
			});
	}
}
export async function readApiTaskDeletionObservation(
	client: PoolClient,
	actor: ApiActor,
	taskId: string,
): Promise<Response> {
	const current = await visibleTaskSnapshot(client, actor.userId, taskId);
	if (!current)
		throw new PublicApiError(404, "not-found", "Resource not found");
	const childrenState = await observeDeletionChildren(
		client,
		taskId,
		current.snapshot.listId,
	);
	return apiResult({
		snapshot: current.snapshot,
		stateToken: taskStateToken(current.snapshot),
		childrenState,
	});
}
