import type { PoolClient } from "pg";
import { attachmentSweepConfig } from "../../config/attachment-sweep.ts";
import { standardIds } from "../../db/standard-ids.ts";
import {
	mayDeleteAttachment,
	quotaWouldExceed,
} from "../../domain/attachment.ts";
import type { RetainedAttachmentQuota } from "../../domain/attachment-quota.ts";
import { isPrivateId } from "../../domain/private-id.ts";
import { type Role, WRITE_ROLES } from "../../domain/role.ts";

export type AttachmentParentKind = "task" | "comment" | "list";

export type AttachmentContext = {
	workspaceId: string;
	parentKind: AttachmentParentKind;
	parentId: string;
	keyVersion: number;
};

export type AttachmentAccessFailure =
	| "not-permitted"
	| "rotation-required"
	| "key-unavailable"
	| "parent-moving"
	| "parent-mismatch";

async function findAttachmentParent(
	client: PoolClient,
	context: AttachmentContext,
) {
	const discovered = await client.query<{
		list_id: string;
		task_id: string | null;
	}>(
		context.parentKind === "list"
			? `select id as list_id, null as task_id from list where id = $1 and workspace_id = $2 and ${standardIds("id", "workspace_id", "folder_id")}`
			: context.parentKind === "task"
				? `select l.id as list_id, t.id as task_id from task t join list l on l.id = t.list_id
				   where t.id = $1 and l.workspace_id = $2 and ${standardIds("t.id", "t.list_id", "t.parent_id", "l.workspace_id", "l.folder_id")}`
				: `select l.id as list_id, t.id as task_id from comment c
				   join task t on t.id = c.task_id
				   join list l on l.id = t.list_id
				   where c.id = $1 and l.workspace_id = $2 and ${standardIds("c.id", "t.id", "t.list_id", "t.parent_id", "l.workspace_id", "l.folder_id")}`,
		[context.parentId, context.workspaceId],
	);
	return discovered.rows[0];
}

async function parentBelongsToWorkspace(
	client: PoolClient,
	context: AttachmentContext,
	lock: boolean,
): Promise<boolean | "parent-moving"> {
	let parent = await findAttachmentParent(client, context);
	if (!parent) return false;
	if (!lock) return true;
	const lockList = (id: string) =>
		client.query(
			"select id from list where id = $1 and workspace_id = $2 for key share",
			[id, context.workspaceId],
		);
	if (parent.task_id === null)
		return (await lockList(parent.list_id)).rowCount === 1;

	await client.query("savepoint attachment_parent");
	let valid: boolean | "parent-moving" = "parent-moving";
	for (let attempt = 0; attempt < 3; attempt++) {
		const list = await lockList(parent.list_id);
		if (list.rowCount === 1) {
			const task = await client.query<{ list_id: string }>(
				"select list_id from task where id = $1 for key share",
				[parent.task_id],
			);
			if (task.rows[0]?.list_id === parent.list_id) {
				valid =
					context.parentKind !== "comment" ||
					(
						await client.query(
							"select id from comment where id = $1 and task_id = $2 for key share",
							[context.parentId, parent.task_id],
						)
					).rowCount === 1;
				break;
			}
		}
		const moved = await findAttachmentParent(client, context);
		if (
			!moved ||
			moved.task_id !== parent.task_id ||
			moved.list_id === parent.list_id
		) {
			valid = false;
			break;
		}
		// Drop the old list lock before entering the lock order for the new list.
		await client.query("rollback to savepoint attachment_parent");
		parent = moved;
	}
	await client.query("release savepoint attachment_parent");
	return valid;
}

export async function validateAttachmentWrite(
	client: PoolClient,
	userId: string,
	context: AttachmentContext,
	options: { lockWorkspace?: boolean; lockContext?: boolean } = {},
): Promise<AttachmentAccessFailure | null> {
	if (isPrivateId(context.parentId)) return "parent-mismatch";
	const lockContext = options.lockContext || options.lockWorkspace;
	const workspaceLock = options.lockWorkspace
		? " for update"
		: lockContext
			? " for key share"
			: "";
	const workspace = await client.query<{ rotation_required: boolean }>(
		`select rotation_required from workspace where id = $1 and ${standardIds("id")} and exists (
		 select 1 from membership where workspace_id = $1 and user_id = $2 and ${standardIds("id")}
		)${workspaceLock}`,
		[context.workspaceId, userId],
	);
	if (!workspace.rows[0]) return "not-permitted";
	const seats = await client.query<{ id: string; role: Role }>(
		`select id, role from membership where workspace_id = $1 and user_id = $2
		 ${lockContext ? "for share" : ""}`,
		[context.workspaceId, userId],
	);
	const seat = seats.rows[0];
	if (!seat || !WRITE_ROLES.has(seat.role)) return "not-permitted";
	if (workspace.rows[0].rotation_required) return "rotation-required";

	// Keep the key-unavailable response ahead of parent errors.
	const parentValid = await parentBelongsToWorkspace(
		client,
		context,
		Boolean(lockContext),
	);

	const key = await client.query(
		`select 1 from workspace_key wk
		 join membership_key mk
		   on mk.workspace_id = wk.workspace_id
		  and mk.key_version = wk.version
		  and mk.membership_id = $2
		  and mk.user_id = $4
		 where wk.workspace_id = $1 and wk.version = $3 and wk.active
		 ${lockContext ? "for key share of wk, mk" : ""}`,
		[context.workspaceId, seat.id, context.keyVersion, userId],
	);
	if (key.rowCount !== 1) return "key-unavailable";
	if (parentValid === "parent-moving") return parentValid;
	return parentValid ? null : "parent-mismatch";
}

export async function hasAttachmentWriteRole(
	client: PoolClient,
	userId: string,
	workspaceId: string,
): Promise<boolean> {
	const membership = await client.query<{ role: Role }>(
		`select role from membership where workspace_id = $1 and user_id = $2 and ${standardIds("id", "workspace_id")}`,
		[workspaceId, userId],
	);
	const role = membership.rows[0]?.role;
	return role !== undefined && WRITE_ROLES.has(role);
}

export async function attachmentDeleteFailure(
	client: PoolClient,
	userId: string,
	context: Pick<AttachmentContext, "workspaceId" | "keyVersion"> & {
		uploadedBy: string;
	},
): Promise<"not-member" | "attachment-delete-forbidden" | null> {
	const found = await client.query<{ role: Role; recoverable: boolean }>(
		`select m.role, exists (
		 select 1 from membership_key mk
		 join membership holder on holder.id = mk.membership_id
		 join user_key uk on uk.user_id = holder.user_id
		  and uk.retired_at is null and uk.state = 'ready'
		 where mk.workspace_id = m.workspace_id and mk.key_version = $3
		 ) as recoverable
		 from membership m where m.workspace_id = $1 and m.user_id = $2 and ${standardIds("m.id", "m.workspace_id")}
		 for share of m`,
		[context.workspaceId, userId, context.keyVersion],
	);
	const seat = found.rows[0];
	if (!seat) return "not-member";
	return mayDeleteAttachment(
		seat.role,
		context.uploadedBy === userId,
		seat.recoverable,
	)
		? null
		: "attachment-delete-forbidden";
}

type QuotaRefusal = { code: "quota-exceeded" } | RetainedAttachmentQuota;

export class AttachmentQuotaError extends Error {
	readonly code: QuotaRefusal["code"];
	readonly status = 409;
	constructor(readonly refusal: QuotaRefusal) {
		super(refusal.code);
		this.code = refusal.code;
	}
}

export async function attachmentQuotaFailure(
	client: PoolClient,
	workspaceId: string,
	incoming: number,
	limit: number,
	now = new Date(),
): Promise<QuotaRefusal | null> {
	if (!(await attachmentQuotaWouldExceed(client, workspaceId, incoming, limit)))
		return null;
	const retained = await client.query<{ bytes: string; latest: Date | null }>(
		`select coalesce(sum(coalesce(observed_bytes, declared_bytes) + coalesce(thumbnail_observed_bytes, thumbnail_declared_bytes, 0)), 0)::text as bytes,
   max(deleted_at) as latest from attachment where workspace_id=$1 and state='deleting' and ${standardIds("id", "parent_id", "workspace_id")}`,
		[workspaceId],
	);
	const row = retained.rows[0];
	if (!row || Number(row.bytes) === 0) return { code: "quota-exceeded" };
	const end = row.latest
		? new Date(
				row.latest.getTime() + attachmentSweepConfig(process.env).retentionMs,
			)
		: null;
	return {
		code: "quota-retained-deleted",
		retainedDeletedBytes: Number(row.bytes),
		restoreWindowEndsAt: end?.toISOString() ?? null,
		gcPending: end === null || end <= now,
	};
}

export async function attachmentQuotaWouldExceed(
	client: PoolClient,
	workspaceId: string,
	incoming: number,
	limit: number,
): Promise<boolean> {
	const usage = await client.query<{
		committed: string;
		reserved: string;
	}>(
		`select
		 coalesce(sum(coalesce(observed_bytes, declared_bytes)
		   + coalesce(thumbnail_observed_bytes, thumbnail_declared_bytes, 0))
		   filter (where state in ('committed', 'deleting')), 0)::text
		   as committed,
		 coalesce(sum(declared_bytes + coalesce(thumbnail_declared_bytes, 0)) filter
		   (where state = any($2::attachment_state[])
         or (state = 'aborted' and left(id, 10) = 'migration_')), 0)::text as reserved
		 from attachment where workspace_id = $1 and ${standardIds("id", "parent_id", "workspace_id")}`,
		[workspaceId, ["reserved", "uploading"]],
	);
	const row = usage.rows[0];
	if (!row) throw new Error("attachment quota query returned no row");
	return quotaWouldExceed({
		committed: Number(row.committed),
		reserved: Number(row.reserved),
		incoming,
		limit,
	});
}
