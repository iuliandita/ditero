import type { Pool, PoolClient } from "pg";
import { standardIds } from "../../db/standard-ids.ts";
import { hashImportValue } from "../../domain/portability/import-digest.ts";
import type { PortableJson } from "../../domain/portability/v1.ts";
import { isPrivateId } from "../../domain/private-id.ts";

// Keep target fingerprints on the portable fields, not database bookkeeping.
export const IMPORT_TARGETS = {
	folders: {
		table: "folder",
		fields: ["id", "workspaceId", "name", "sortKey"],
	},
	lists: {
		table: "list",
		fields: [
			"id",
			"workspaceId",
			"ownerId",
			"title",
			"kind",
			"icon",
			"folderId",
			"sortKey",
			"completedDisplay",
		],
	},
	labels: {
		table: "label",
		fields: ["id", "workspaceId", "name", "color"],
	},
	tasks: {
		table: "task",
		fields: [
			"id",
			"listId",
			"title",
			"done",
			"notes",
			"dueAt",
			"dueAllDay",
			"priority",
			"completedAt",
			"createdAt",
			"sortKey",
			"parentId",
			"quantity",
			"unit",
			"category",
			"rrule",
			"recurrenceRelative",
			"recurrenceAnchorAt",
			"recurrenceConsumed",
			"reminderTime",
			"repeatEveryMin",
			"maxRepeats",
			"fallbackUserId",
			"urgent",
		],
	},
	taskLabels: {
		table: "task_label",
		fields: ["id", "taskId", "labelId"],
	},
	assignments: {
		table: "task_assignee",
		fields: ["id", "taskId", "userId"],
	},
} as const;

export type ImportTargetCollection = keyof typeof IMPORT_TARGETS;

export function taskCreatedAtPresent(
	collection: ImportTargetCollection,
	payload: unknown,
): boolean {
	return (
		collection === "tasks" &&
		payload !== null &&
		typeof payload === "object" &&
		!Array.isArray(payload) &&
		Object.hasOwn(payload, "createdAt")
	);
}

export function taskRecurrencePresent(
	collection: ImportTargetCollection,
	payload: unknown,
): boolean {
	return (
		collection === "tasks" &&
		payload !== null &&
		typeof payload === "object" &&
		!Array.isArray(payload) &&
		(Object.hasOwn(payload, "recurrenceAnchorAt") ||
			Object.hasOwn(payload, "recurrenceConsumed"))
	);
}

export function importTargetProjection(
	collection: ImportTargetCollection,
	row: Record<string, unknown>,
	withTaskCreatedAt = false,
	withTaskRecurrence = false,
): Record<string, PortableJson> {
	const projection: Record<string, PortableJson> = {};
	for (const field of IMPORT_TARGETS[collection].fields) {
		// Legacy saved plans and source maps retain their exact v1 projection.
		if (field === "createdAt" && !withTaskCreatedAt) continue;
		if (
			(field === "recurrenceAnchorAt" || field === "recurrenceConsumed") &&
			!withTaskRecurrence
		)
			continue;
		const column = field.replace(
			/[A-Z]/g,
			(letter) => `_${letter.toLowerCase()}`,
		);
		const value = row[column];
		if (
			collection === "tasks" &&
			(field === "dueAt" ||
				field === "completedAt" ||
				field === "createdAt" ||
				field === "recurrenceAnchorAt")
		) {
			if (value === null) projection[field] = null;
			else if (value instanceof Date && Number.isFinite(value.getTime()))
				projection[field] = value.toISOString();
			else throw new Error("Invalid import target timestamp");
		} else if (
			value === null ||
			typeof value === "string" ||
			typeof value === "boolean" ||
			(typeof value === "number" && Number.isFinite(value))
		) {
			projection[field] = value;
		} else throw new Error("Invalid import target field");
	}
	return projection;
}

export function digestImportTarget(
	collection: ImportTargetCollection,
	row: Record<string, unknown>,
	checkpoint: () => void,
	withTaskCreatedAt = false,
	withTaskRecurrence = false,
) {
	return hashImportValue(
		collection === "tasks" && withTaskRecurrence
			? "ditero-import-target-v3"
			: collection === "tasks" && withTaskCreatedAt
				? "ditero-import-target-v2"
				: "ditero-import-target-v1",
		[
			collection,
			importTargetProjection(
				collection,
				row,
				withTaskCreatedAt,
				withTaskRecurrence,
			),
		],
		checkpoint,
	);
}

// A legacy job is atomic with respect to the namespace. Skipping individual
// ordinals would change its digest, accounting and resume semantics.
export function standardImportJob(job: string): string {
	return `${standardIds(`${job}.id`, `${job}.source_id`)} and not exists (
		select 1 from import_item pi where pi.job_id = ${job}.id and not (${standardIds(
			"pi.source_id",
			"pi.target_id",
			"pi.dependency_proof->'workspace'->>'sourceId'",
			"pi.dependency_proof->'workspace'->>'targetId'",
			"pi.dependency_proof->'assignee'->>'membershipId'",
			"pi.dependency_proof->'fallback'->>'membershipId'",
			"pi.dependency_proof#>>'{activation,expectedRelationships,evidence,workspaceId}'",
			"pi.dependency_proof->'parent'->>'id'",
			"pi.dependency_proof->'parent'->>'workspaceId'",
			"pi.dependency_proof->'parent'->>'listId'",
			"pi.dependency_proof->'parent'->>'membershipId'",
			"pi.dependency_proof->'ledger'->>'targetParentId'",
			"pi.target_precondition->'naturalKey'->>'workspaceId'",
			"pi.target_precondition->'naturalKey'->>'taskId'",
			"pi.target_precondition->'naturalKey'->>'labelId'",
			"pi.payload->>'workspaceId'",
			"pi.payload->>'listId'",
			"pi.payload->>'taskId'",
			"pi.payload->>'parentId'",
			"pi.payload->>'folderId'",
			"pi.payload->>'labelId'",
			"pi.payload->>'habitId'",
			"pi.payload->'ledger'->>'targetParentId'",
		)})
	)`;
}

const jobScopeCache = new WeakMap<Pool, Map<string, boolean>>();

export async function visibleImportJobVersion(
	pool: Pool,
	client: PoolClient,
	ownerId: string,
	jobId: string,
): Promise<string | null> {
	const {
		rows: [job],
	} = await client.query<{ created_txid: string }>(
		`select created_txid from import_job where id=$1 and owner_user_id=$2 and ${standardIds("id", "source_id")}`,
		[jobId, ownerId],
	);
	if (!job) return null;
	return (await isStandardImportJobVersion(
		pool,
		client,
		ownerId,
		jobId,
		job.created_txid,
	))
		? job.created_txid
		: null;
}

export async function isStandardImportJobVersion(
	pool: Pool,
	client: PoolClient,
	ownerId: string,
	jobId: string,
	createdTxid: string,
): Promise<boolean> {
	if (isPrivateId(jobId)) return false;
	let cache = jobScopeCache.get(pool);
	if (!cache) {
		cache = new Map();
		jobScopeCache.set(pool, cache);
	}
	// The ledger policies allow items to be inserted only in the job's creation
	// transaction. A discarded and re-created job gets a different transaction ID.
	const key = `${jobId}:${createdTxid}`;
	let standard = cache.get(key);
	if (standard === undefined) {
		const result = await client.query(
			`select 1 from import_job j where j.id=$1 and j.owner_user_id=$2 and j.created_txid=$3 and ${standardImportJob("j")}`,
			[jobId, ownerId, createdTxid],
		);
		standard = result.rowCount === 1;
		const oldest = cache.keys().next();
		if (cache.size >= 256 && !oldest.done) cache.delete(oldest.value);
		cache.set(key, standard);
	}
	return standard;
}

export function standardImportSourceMappings(sourceId: string): string {
	return `${standardIds(sourceId)} and not exists (
		select 1 from import_workspace_map m where m.source_id = ${sourceId}
			and not (${standardIds("m.source_workspace_id", "m.target_workspace_id")})
	) and not exists (
		select 1 from import_source_map m where m.source_id = ${sourceId}
			and not (${standardIds("m.source_row_id", "m.target_id", "m.target_workspace_id")})
	)`;
}

// Source-wide operations also touch retained mappings and can cascade to jobs.
export function standardImportSource(sourceId: string): string {
	return `${standardImportSourceMappings(sourceId)} and not exists (
		select 1 from import_job j where j.source_id = ${sourceId} and not (${standardImportJob("j")})
	)`;
}
