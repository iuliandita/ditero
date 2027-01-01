import type { Pool, PoolClient } from "pg";
import { standardIds } from "../../db/standard-ids.ts";
import type {
	FrozenImportItem,
	ImportApplyReport,
} from "../../domain/portability/import-apply-plan.ts";
import type { HistoryPreviewItem } from "../../domain/portability/import-apply-plan-v2.ts";
import { hashImportValue } from "../../domain/portability/import-digest.ts";
import { CONTENT_ADAPTER } from "../../domain/portability/providers/content-common.ts";
import { parseProviderBinding } from "../../domain/portability/providers/input.ts";
import type { PortableJson } from "../../domain/portability/v1.ts";
import { hasPrivateMutationId } from "../../domain/private-id.ts";
import { type Role, WRITE_ROLES } from "../../domain/role.ts";
import {
	assertV4LockedDomain,
	discoverV4ApplyAuthority,
	lockV4ActivationRows,
	lockV4ApplyAuthority,
	publishV4Ready,
	stageV4Task,
	type V4ApplyAuthority,
	V4ApplyConflict,
} from "./import-activation.ts";
import {
	applyHistoricalItems,
	HistoricalApplyConflict,
	isHistoricalItem,
} from "./import-history-apply.ts";
import {
	ImportPlanStoreError,
	importTransaction,
} from "./import-plan-store.ts";
import {
	digestImportTarget,
	IMPORT_TARGETS,
	type ImportTargetCollection,
	taskCreatedAtPresent,
	taskRecurrencePresent,
	visibleImportJobVersion,
} from "./import-target.ts";

export type ImportRunStatus = {
	jobId: string;
	state: "pending" | "running" | "conflict" | "completed";
	nextOrdinal: number;
	appliedCount: number;
	noopCount: number;
	conflictCode: string | null;
	conflictOrdinal: number | null;
};
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const runColumns = `job_id as "jobId", state, next_ordinal as "nextOrdinal", applied_count as "appliedCount", noop_count as "noopCount", conflict_code as "conflictCode", conflict_ordinal as "conflictOrdinal"`;
const itemColumns = `ordinal, collection, source_id as "sourceId", source_key as "sourceKey", item_digest as "itemDigest", target_id as "targetId", disposition, payload, codes, phase, content_digest as "contentDigest", target_precondition as "targetPrecondition", dependency_proof as "dependencyProof"`;
const fail = (code: string, status = 409): never => {
	throw new ImportPlanStoreError(code, status);
};
class BatchConflict extends Error {
	constructor(
		readonly code: string,
		readonly ordinal: number,
	) {
		super(code);
	}
}
type Row = Record<string, unknown>;
type SourceMap = {
	source_key: string;
	collection: string;
	source_row_id: string;
	target_id: string;
	target_workspace_id: string;
	content_digest: string;
	last_target_digest: string;
	last_plan_digest: string;
	version: number;
};
const column = (field: string) =>
	field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const rowKey = (collection: string, id: string) =>
	JSON.stringify([collection, id]);
function collectionOf(item: FrozenImportItem): ImportTargetCollection {
	if (!Object.hasOwn(IMPORT_TARGETS, item.collection))
		throw new BatchConflict("unsupported-collection", item.ordinal);
	return item.collection as ImportTargetCollection;
}
function payloadOf(item: FrozenImportItem): Record<string, PortableJson> {
	if (
		!item.payload ||
		typeof item.payload !== "object" ||
		Array.isArray(item.payload)
	)
		throw new BatchConflict("invalid-plan-evidence", item.ordinal);
	return item.payload;
}
function payloadRow(item: FrozenImportItem): Row {
	return Object.fromEntries(
		Object.entries(payloadOf(item)).map(([key, value]) => [
			column(key),
			item.collection === "tasks" &&
			(key === "dueAt" ||
				key === "completedAt" ||
				key === "createdAt" ||
				key === "recurrenceAnchorAt") &&
			typeof value === "string"
				? new Date(value)
				: value,
		]),
	);
}
async function readRun(client: PoolClient, ownerId: string, jobId: string) {
	return (
		(
			await client.query<ImportRunStatus>(
				`select ${runColumns} from import_run where job_id = $1 and owner_user_id = $2 for update`,
				[jobId, ownerId],
			)
		).rows[0] ?? null
	);
}
export async function getImportRunStatus(
	pool: Pool,
	ownerId: string,
	jobId: string,
): Promise<ImportRunStatus | null> {
	return importTransaction(pool, ownerId, async (client) => {
		const createdTxid = await visibleImportJobVersion(
			pool,
			client,
			ownerId,
			jobId,
		);
		return createdTxid !== null ? readRun(client, ownerId, jobId) : null;
	});
}

export async function applyImportBatch(
	pool: Pool,
	ownerId: string,
	jobId: string,
	confirmation: {
		planDigest: string;
		counts: { ensure: number; ignored: number; blocked: number };
	},
	options: { signal?: AbortSignal; deadline?: number } = {},
): Promise<ImportRunStatus> {
	const deadline = Math.min(
		options.deadline ?? Infinity,
		performance.now() + 15_000,
	);
	const checkpoint = () => {
		if (options.signal?.aborted) fail("import-cancelled", 408);
		if (performance.now() >= deadline) fail("import-timeout", 503);
	};
	let authority: V4ApplyAuthority | undefined;
	let discoveredVersion: number | undefined;
	let createdTxid: string | null;
	const legacyAssigneeScope = new Set([ownerId]);
	return importTransaction(
		pool,
		ownerId,
		async (client, liveUserIds) => {
			const job = (
				await client.query<{
					source_id: string;
					source_schema_version: number;
					source_binding: unknown;
					input_binding: unknown;
					planner_version: number;
					apply_supported: boolean;
					plan_digest: string;
					report: ImportApplyReport;
				}>(
					`select j.source_id, s.schema_version as source_schema_version, s.input_binding as source_binding, j.input_binding, j.planner_version, j.apply_supported, j.plan_digest, j.report from import_source s join import_job j on j.source_id = s.id where j.id = $1 and j.owner_user_id = $2 and s.owner_user_id = $2 and j.created_txid = $3`,
					[jobId, ownerId, createdTxid],
				)
			).rows[0];
			if (!job) fail("plan-not-found", 404);
			let providerLabels = false;
			if (job.input_binding !== null || job.source_binding !== null) {
				try {
					const binding = parseProviderBinding(job.input_binding);
					providerLabels = binding.adapter === CONTENT_ADAPTER;
					if (
						JSON.stringify(binding) !==
							JSON.stringify(parseProviderBinding(job.source_binding)) ||
						job.planner_version !== 4 ||
						job.source_schema_version !== 1
					)
						fail("source-binding-conflict");
				} catch {
					fail("source-binding-conflict");
				}
			}
			if (
				![2, 3, 4, 5].includes(job.planner_version) ||
				job.planner_version !== discoveredVersion ||
				(job.planner_version >= 4 && !authority) ||
				!job.apply_supported ||
				job.report.applySupported !== true ||
				(job.planner_version === 5 && job.source_schema_version !== 2) ||
				job.report.plannerVersion !== job.planner_version
			)
				fail("import-apply-unsupported");
			const v4 = job.planner_version >= 4;
			if (
				confirmation?.planDigest !== job.plan_digest ||
				!confirmation.counts ||
				["ensure", "ignored", "blocked"].some(
					(key) =>
						confirmation.counts[key as keyof typeof confirmation.counts] !==
						job.report.counts[key as keyof typeof confirmation.counts],
				)
			)
				fail("import-confirmation-mismatch");
			let run = await readRun(client, ownerId, jobId);
			if (run?.state === "completed" || run?.state === "conflict") return run;
			const start = run?.nextOrdinal ?? 0;
			const sizes = await client.query<{ ordinal: number; bytes: number }>(
				`select ordinal, octet_length(i::text) as bytes from import_item i where job_id = $1 and ordinal >= $2 order by ordinal limit 100`,
				[jobId, start],
			);
			if (
				sizes.rows.reduce((sum, row) => sum + row.bytes, 0) >
				64 * 1024 * 1024
			)
				fail("import-batch-too-large", 413);
			const storedItems = (
				await client.query<FrozenImportItem | HistoryPreviewItem>(
					`select ${itemColumns} from import_item where job_id = $1 and ordinal >= $2 order by ordinal limit 100`,
					[jobId, start],
				)
			).rows;
			if (storedItems.some((item) => hasPrivateMutationId(item)))
				fail("plan-not-found", 404);
			const historical = storedItems.filter(isHistoricalItem);
			if (historical.length && job.planner_version !== 5)
				fail("invalid-plan-evidence");
			const items = storedItems.filter(
				(item): item is FrozenImportItem => !isHistoricalItem(item),
			);
			if (
				v4 &&
				(!authority ||
					authority.start !== start ||
					authority.next !== start + storedItems.length)
			)
				fail("import-concurrent-retry");
			for (const [index, item] of storedItems.entries()) {
				const { itemDigest, ...evidence } = item;
				if (
					item.ordinal !== start + index ||
					(await hashImportValue(
						`ditero-import-item-v${job.planner_version}`,
						evidence as unknown as PortableJson,
						checkpoint,
					)) !== itemDigest
				)
					fail("invalid-plan-evidence");
			}
			if (v4 && authority) {
				authority.ready = authority.ready.map((ready) => {
					if (ready.ordinal < start) return ready;
					const current = items.find((item) => item.ordinal === ready.ordinal);
					if (!current)
						throw new ImportPlanStoreError("import-concurrent-retry", 409);
					if (
						current.targetId !== ready.targetId ||
						current.collection !== "tasks" ||
						current.dependencyProof?.activation?.kind !== "transition"
					)
						fail("import-concurrent-retry");
					return current;
				});
				for (const item of authority.ready) {
					if (item.ordinal >= start) continue;
					const { itemDigest, ...evidence } = item;
					if (
						(await hashImportValue(
							`ditero-import-item-v${job.planner_version}`,
							evidence as unknown as PortableJson,
							checkpoint,
						)) !== itemDigest
					)
						fail("invalid-plan-evidence");
				}
			}
			const supported = items.filter((item) => item.disposition === "ensure");
			const assignments = supported.filter(
				(item) => item.collection === "assignments",
			);
			for (const item of assignments) {
				const assignee = item.dependencyProof?.assignee;
				const payload = payloadOf(item);
				if (
					![3, 4, 5].includes(job.planner_version) ||
					!assignee ||
					typeof assignee.sourceUserId !== "string" ||
					![
						assignee.targetUserId,
						assignee.workspaceId,
						assignee.membershipId,
					].every((id) => typeof id === "string" && id.length > 0) ||
					assignee.targetUserId !== payload.userId ||
					assignee.workspaceId !== item.dependencyProof?.workspace.targetId ||
					typeof payload.taskId !== "string" ||
					item.targetId !== `${payload.taskId}:${payload.userId}` ||
					payload.id !== item.targetId
				)
					fail("invalid-plan-evidence");
			}
			if (
				!v4 &&
				assignments.some(
					(item) =>
						!legacyAssigneeScope.has(
							item.dependencyProof?.assignee?.targetUserId ?? "",
						),
				)
			)
				fail("import-concurrent-retry");
			const workspaces = [
				...new Set(
					supported.map((item) => item.dependencyProof?.workspace.targetId),
				),
			].sort();
			if (workspaces.includes(undefined)) fail("invalid-plan-evidence");
			const membershipIds = assignments.map(
				(item) => item.dependencyProof?.assignee?.membershipId,
			);
			let legacySeats: {
				id: string;
				user_id: string;
				workspace_id: string;
				role: Role;
			}[] = [];
			if (!v4) {
				const locked = await client.query(
					`select w.id from workspace w where w.id = any($1::text[]) and exists (
					 select 1 from membership where workspace_id = w.id and user_id = $2
					) order by w.id collate "C" for share`,
					[workspaces, ownerId],
				);
				if (locked.rowCount === workspaces.length) {
					legacySeats = (
						await client.query<(typeof legacySeats)[number]>(
							`select id, user_id, workspace_id, role from membership
						 where workspace_id = any($2::text[]) and (user_id = $1 or id = any($3::text[]))
						 order by id collate "C" for share`,
							[ownerId, workspaces, membershipIds],
						)
					).rows;
				}
			}
			let v4Seats: Awaited<ReturnType<typeof lockV4ApplyAuthority>> | undefined;
			if (v4 && authority) {
				try {
					v4Seats = await lockV4ApplyAuthority(client, authority);
				} catch (error) {
					if (!(error instanceof V4ApplyConflict)) throw error;
					if (!run) {
						await client.query(
							"insert into import_run (job_id, owner_user_id) values ($1,$2)",
							[jobId, ownerId],
						);
					}
					await client.query(
						`update import_run set state = 'conflict', conflict_code = $1, conflict_ordinal = $2, updated_at = now() where job_id = $3 and owner_user_id = $4`,
						[error.code, error.ordinal, jobId, ownerId],
					);
					const stopped = await readRun(client, ownerId, jobId);
					if (!stopped) throw new Error("Import run disappeared");
					return stopped;
				}
			}
			const assigneeSeats = new Map(
				v4Seats
					? [...v4Seats.values()].map((seat) => [seat.id, seat] as const)
					: legacySeats.map((row) => [row.id, row] as const),
			);
			const workspaceAuthority = v4
				? workspaces.flatMap((id) =>
						[...(v4Seats?.values() ?? [])]
							.filter(
								(seat) => seat.workspace_id === id && seat.user_id === ownerId,
							)
							.map((seat) => ({ role: seat.role as Role })),
					)
				: legacySeats.filter((seat) => seat.user_id === ownerId);
			if (
				workspaceAuthority.length !== workspaces.length ||
				workspaceAuthority.some((row) => !WRITE_ROLES.has(row.role))
			) {
				if (!run) fail("invalid-workspace-mapping", 403);
				await client.query(
					`update import_run set state = 'conflict', conflict_code = 'invalid-workspace-mapping', conflict_ordinal = $1, updated_at = now() where job_id = $2 and owner_user_id = $3`,
					[start, jobId, ownerId],
				);
				const stopped = await readRun(client, ownerId, jobId);
				if (!stopped) throw new Error("Import run disappeared");
				return stopped;
			}
			if (!run) {
				await client.query(
					`insert into import_run (job_id, owner_user_id) values ($1,$2)`,
					[jobId, ownerId],
				);
				run = await readRun(client, ownerId, jobId);
			}
			if (!run) throw new Error("Import run is missing");
			await client.query("savepoint import_batch");
			let currentOrdinal = start;
			try {
				const sourceKeys = [
					...new Set(
						supported.flatMap((item) => [
							item.sourceKey,
							...(item.dependencyProof?.rows.map((row) => row.sourceKey) ?? []),
						]),
					),
				].sort();
				const maps = new Map(
					(
						await client.query<SourceMap>(
							`select source_key, collection, source_row_id, target_id, target_workspace_id, content_digest, last_target_digest, last_plan_digest, version from import_source_map where source_id = $1 and owner_user_id = $2 and source_key = any($3::text[]) order by source_key collate "C" for update`,
							[job.source_id, ownerId, sourceKeys],
						)
					).rows.map((row) => [row.source_key, row]),
				);
				const sourceWorkspaces = [
					...new Set(
						supported.map((item) => item.dependencyProof?.workspace.sourceId),
					),
				].sort();
				const pins = new Map(
					(
						await client.query<{
							source_workspace_id: string;
							target_workspace_id: string;
						}>(
							`select source_workspace_id, target_workspace_id from import_workspace_map where source_id = $1 and owner_user_id = $2 and source_workspace_id = any($3::text[]) order by source_workspace_id`,
							[job.source_id, ownerId, sourceWorkspaces],
						)
					).rows.map((row) => [
						row.source_workspace_id,
						row.target_workspace_id,
					]),
				);
				const wanted = new Map<ImportTargetCollection, Set<string>>();
				const want = (collection: ImportTargetCollection, id: string) => {
					const ids = wanted.get(collection) ?? new Set<string>();
					ids.add(id);
					wanted.set(collection, ids);
				};
				for (const item of supported) {
					currentOrdinal = item.ordinal;
					const collection = collectionOf(item);
					if (
						!item.targetId ||
						!item.dependencyProof ||
						!item.targetPrecondition
					)
						throw new BatchConflict("invalid-plan-evidence", item.ordinal);
					want(collection, item.targetId);
					for (const proof of item.dependencyProof.rows) {
						want(proof.collection, proof.id);
						if (proof.listId) want("lists", proof.listId);
					}
				}
				if (v4 && authority) {
					for (const id of [...authority.taskIds, ...authority.parentIds])
						want("tasks", id);
					for (const id of authority.listIds) want("lists", id);
					for (const id of authority.pairIds) want("assignments", id);
				}
				const live = new Map<string, Row>();
				let bytes = 0;
				let rawBytes = 0;
				for (const [collection, ids] of [...wanted].sort(([a], [b]) =>
					compare(IMPORT_TARGETS[a].table, IMPORT_TARGETS[b].table),
				)) {
					const { table, fields } = IMPORT_TARGETS[collection];
					const columns = fields.map((field) => `"${column(field)}"`).join(",");
					const rawSize = fields
						.map(
							(field) =>
								`coalesce(octet_length("${column(field)}"::text)::bigint, 0)`,
						)
						.join(" + ");
					const keys = [...ids].sort();
					for (let offset = 0; offset < keys.length; offset += 100) {
						const page = keys.slice(offset, offset + 100);
						const locked = await client.query<{ id: string }>(
							`select id from "${table}" where id = any($1::text[]) order by id collate "C" for ${v4 && collection === "tasks" ? "update" : "share"}`,
							[page],
						);
						const lockedIds = locked.rows.map((row) => row.id);
						// Probe scalar text sizes before allocating an escaped projection.
						const raw = await client.query<{ bytes: string }>(
							`select coalesce(sum(${rawSize}), 0)::text as bytes from "${table}" where id = any($1::text[])`,
							[lockedIds],
						);
						rawBytes += Number(raw.rows[0]?.bytes ?? NaN);
						if (!Number.isFinite(rawBytes) || rawBytes > 64 * 1024 * 1024)
							throw new BatchConflict("import-batch-too-large", currentOrdinal);
						const projected = await client.query<{ bytes: string }>(
							`select coalesce(sum(octet_length(row_to_json(p)::text)), 0)::text as bytes from (select ${columns} from "${table}" where id = any($1::text[])) p`,
							[lockedIds],
						);
						bytes += Number(projected.rows[0]?.bytes ?? NaN);
						if (!Number.isFinite(bytes) || bytes > 64 * 1024 * 1024)
							throw new BatchConflict("import-batch-too-large", currentOrdinal);
						const rows = await client.query<Row>(
							`select ${columns} from "${table}" where id = any($1::text[]) order by id`,
							[lockedIds],
						);
						for (const row of rows.rows)
							live.set(rowKey(collection, String(row.id)), row);
					}
				}
				if (v4 && authority) await assertV4LockedDomain(client, authority);
				const v4State =
					v4 && authority
						? await lockV4ActivationRows(client, authority)
						: undefined;
				const batch = new Map(items.map((item) => [item.ordinal, item]));
				const prepared: {
					item: FrozenImportItem;
					collection: ImportTargetCollection;
					targetDigest: string;
					noop: boolean;
				}[] = [];
				for (const item of supported) {
					currentOrdinal = item.ordinal;
					const conflict: (code: string) => never = (code) => {
						throw new BatchConflict(code, item.ordinal);
					};
					const proof = item.dependencyProof;
					const pre = item.targetPrecondition;
					if (!proof || !pre || !item.targetId)
						conflict("invalid-plan-evidence");
					const collection = collectionOf(item);
					const payload = payloadOf(item);
					if (collection === "assignments") {
						const assignee = proof?.assignee;
						const seat = assignee && assigneeSeats.get(assignee.membershipId);
						if (
							!assignee ||
							!liveUserIds.has(assignee.targetUserId) ||
							!seat ||
							seat.user_id !== assignee.targetUserId ||
							seat.workspace_id !== assignee.workspaceId
						)
							conflict("assignee-membership-conflict");
						if (v4) {
							const guard = v4State?.guards.get(String(payload.taskId));
							const taskItem = items.find(
								(candidate) =>
									candidate.collection === "tasks" &&
									candidate.targetId === payload.taskId,
							);
							const intended =
								taskItem?.dependencyProof?.activation?.generation ??
								guard?.generation;
							const generation = proof?.taskActivationGeneration;
							if (
								generation === undefined
									? pre.kind !== "mapped" ||
										guard !== undefined ||
										taskItem?.dependencyProof?.activation !== undefined
									: intended !== generation
							)
								conflict("activation-generation-conflict");
						}
					}
					if (v4 && collection === "tasks" && payload.fallbackUserId !== null) {
						const fallback = proof?.fallback;
						const seat = fallback && v4Seats?.get(fallback.membershipId);
						if (
							!fallback ||
							!seat ||
							fallback.targetUserId !== payload.fallbackUserId ||
							fallback.workspaceId !== proof?.workspace.targetId ||
							seat.user_id !== fallback.targetUserId ||
							seat.workspace_id !== fallback.workspaceId ||
							!authority?.userIds.has(fallback.targetUserId)
						)
							conflict("fallback-membership-conflict");
					}
					if (
						payload.id !== item.targetId ||
						(collection === "lists" && payload.ownerId !== ownerId)
					)
						conflict("invalid-plan-evidence");
					if (
						collection === "tasks" &&
						(!v4 ||
							(pre.kind === "mapped" &&
								proof?.activation?.precondition.kind === "absent")) &&
						([
							"reminderTime",
							"repeatEveryMin",
							"maxRepeats",
							"fallbackUserId",
						].some((key) => payload[key] !== null) ||
							payload.urgent !== false ||
							(payload.done !== true && payload.dueAt !== null))
					)
						conflict("notification-bearing-task");
					const workspace = proof.workspace.targetId;
					if (
						pins.has(proof.workspace.sourceId) &&
						pins.get(proof.workspace.sourceId) !== workspace
					)
						conflict("workspace-mapping-conflict");
					pins.set(proof.workspace.sourceId, workspace);
					for (const dependency of proof.rows) {
						if (dependency.itemOrdinal >= item.ordinal)
							conflict("dependency-order-conflict");
						const map = maps.get(dependency.sourceKey);
						const earlier = batch.get(dependency.itemOrdinal);
						if (
							(dependency.itemOrdinal < start && !map) ||
							(dependency.itemOrdinal >= start &&
								(earlier?.disposition !== "ensure" ||
									earlier.sourceKey !== dependency.sourceKey ||
									earlier.targetId !== dependency.id ||
									earlier.collection !== dependency.collection ||
									!prepared.some((entry) => entry.item === earlier)))
						)
							conflict("dependency-map-conflict");
						if (
							map &&
							(map.target_id !== dependency.id ||
								map.collection !== dependency.collection ||
								map.target_workspace_id !== dependency.workspaceId)
						)
							conflict("dependency-map-conflict");
						const row = live.get(rowKey(dependency.collection, dependency.id));
						if (!row || dependency.workspaceId !== workspace)
							conflict("dependency-target-conflict");
						if (dependency.collection === "tasks") {
							const list = live.get(rowKey("lists", String(row.list_id)));
							if (
								!list ||
								list.workspace_id !== workspace ||
								row.list_id !== dependency.listId ||
								row.parent_id !== dependency.parentId
							)
								conflict("dependency-target-conflict");
						} else if (row.workspace_id !== workspace)
							conflict("dependency-target-conflict");
					}
					const requireProof = (
						kind: ImportTargetCollection,
						id: PortableJson,
					) => {
						if (
							typeof id !== "string" ||
							!proof.rows.some(
								(row) => row.collection === kind && row.id === id,
							)
						)
							conflict("dependency-proof-conflict");
						return live.get(rowKey(kind, String(id)));
					};
					if (
						["folders", "lists", "labels"].includes(collection) &&
						payload.workspaceId !== workspace
					)
						conflict("dependency-target-conflict");
					if (collection === "lists" && payload.folderId !== null)
						requireProof("folders", payload.folderId);
					if (collection === "tasks") {
						requireProof("lists", payload.listId);
						if (
							payload.parentId !== null &&
							requireProof("tasks", payload.parentId)?.list_id !==
								payload.listId
						)
							conflict("dependency-target-conflict");
					}
					if (collection === "taskLabels") {
						requireProof("tasks", payload.taskId);
						requireProof("labels", payload.labelId);
					}
					if (collection === "assignments")
						requireProof("tasks", payload.taskId);
					const map = maps.get(item.sourceKey);
					const target = live.get(rowKey(collection, item.targetId));
					const targetDigest = await digestImportTarget(
						collection,
						payloadRow(item),
						checkpoint,
						taskCreatedAtPresent(collection, payload),
						taskRecurrencePresent(collection, payload),
					);
					if (pre.kind === "mapped") {
						if (
							!map ||
							!target ||
							map.version !== pre.mapVersion ||
							map.collection !== collection ||
							map.source_row_id !== item.sourceId ||
							map.target_id !== item.targetId ||
							map.target_workspace_id !== workspace ||
							map.content_digest !== item.contentDigest ||
							map.last_target_digest !== pre.targetDigest ||
							targetDigest !== pre.targetDigest ||
							(await digestImportTarget(
								collection,
								target,
								checkpoint,
								taskCreatedAtPresent(collection, payload),
								taskRecurrencePresent(collection, payload),
							)) !== pre.targetDigest
						)
							conflict("mapped-target-conflict");
					} else if (pre.kind === "existing-label") {
						if (
							!providerLabels ||
							collection !== "labels" ||
							map ||
							!target ||
							target.workspace_id !== workspace ||
							target.name !== payload.name ||
							targetDigest !== pre.targetDigest ||
							(await digestImportTarget("labels", target, checkpoint)) !==
								pre.targetDigest
						)
							conflict("existing-label-conflict");
					} else {
						if (map || target) conflict("target-already-exists");
						if (collection === "labels") {
							if (
								pre.naturalKey?.kind !== "label-name" ||
								pre.naturalKey.workspaceId !== workspace ||
								pre.naturalKey.name !== payload.name
							)
								conflict("invalid-plan-evidence");
							if (
								(
									await client.query(
										`select id from label where workspace_id = $1 and name = $2 for share`,
										[workspace, payload.name],
									)
								).rowCount ||
								prepared.some(
									(entry) =>
										entry.collection === collection &&
										payloadOf(entry.item).workspaceId === workspace &&
										payloadOf(entry.item).name === payload.name,
								)
							)
								conflict("natural-key-conflict");
						} else if (collection === "taskLabels") {
							if (
								pre.naturalKey?.kind !== "task-label-pair" ||
								pre.naturalKey.taskId !== payload.taskId ||
								pre.naturalKey.labelId !== payload.labelId
							)
								conflict("invalid-plan-evidence");
							if (
								(
									await client.query(
										`select id from task_label where task_id = $1 and label_id = $2 for share`,
										[payload.taskId, payload.labelId],
									)
								).rowCount ||
								prepared.some(
									(entry) =>
										entry.collection === collection &&
										payloadOf(entry.item).taskId === payload.taskId &&
										payloadOf(entry.item).labelId === payload.labelId,
								)
							)
								conflict("natural-key-conflict");
						} else if (collection === "assignments") {
							if (
								pre.naturalKey?.kind !== "task-assignee-pair" ||
								pre.naturalKey.taskId !== payload.taskId ||
								pre.naturalKey.userId !== payload.userId
							)
								conflict("invalid-plan-evidence");
							if (
								(
									await client.query(
										"select id from task_assignee where task_id = $1 and user_id = $2 for share",
										[payload.taskId, payload.userId],
									)
								).rowCount ||
								prepared.some(
									(entry) =>
										entry.collection === collection &&
										payloadOf(entry.item).taskId === payload.taskId &&
										payloadOf(entry.item).userId === payload.userId,
								)
							)
								conflict("natural-key-conflict");
						} else if (pre.naturalKey !== null)
							conflict("invalid-plan-evidence");
						live.set(rowKey(collection, item.targetId), payloadRow(item));
					}
					prepared.push({
						item,
						collection,
						targetDigest,
						noop: pre.kind !== "absent",
					});
				}
				for (const { item, collection, targetDigest, noop } of prepared) {
					currentOrdinal = item.ordinal;
					const payload = payloadOf(item);
					if (
						v4 &&
						collection === "assignments" &&
						item.dependencyProof?.taskActivationGeneration !== undefined
					) {
						const guard = v4State?.guards.get(String(payload.taskId));
						if (
							!guard ||
							guard.generation !== item.dependencyProof.taskActivationGeneration
						)
							throw new BatchConflict(
								"activation-generation-conflict",
								item.ordinal,
							);
					}
					if (noop && item.targetPrecondition?.kind === "mapped") {
						await client.query(
							`update import_source_map set last_plan_digest = $1, updated_at = now() where source_id = $2 and source_key = $3 and owner_user_id = $4 and last_plan_digest is distinct from $1`,
							[job.plan_digest, job.source_id, item.sourceKey, ownerId],
						);
					} else {
						const { table, fields } = IMPORT_TARGETS[collection];
						if (!noop)
							await client.query(
								`insert into "${table}" (${fields.map((field) => `"${column(field)}"`).join(",")}) values (${fields.map((_, index) => `$${index + 1}`).join(",")})`,
								fields.map((field) => payload[field]),
							);
						await client.query(
							`insert into import_source_map (source_id, source_key, owner_user_id, collection, source_row_id, target_id, target_workspace_id, content_digest, last_target_digest, last_plan_digest) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
							[
								job.source_id,
								item.sourceKey,
								ownerId,
								collection,
								item.sourceId,
								item.targetId,
								item.dependencyProof?.workspace.targetId,
								item.contentDigest,
								targetDigest,
								job.plan_digest,
							],
						);
					}
					if (v4 && collection === "tasks") {
						if (!v4State)
							throw new BatchConflict("invalid-plan-evidence", item.ordinal);
						await stageV4Task(
							client,
							item,
							ownerId,
							job.source_id,
							jobId,
							v4State,
						);
					}
				}
				for (const [source, target] of pins)
					await client.query(
						`insert into import_workspace_map (source_id, source_workspace_id, owner_user_id, target_workspace_id) values ($1,$2,$3,$4) on conflict (source_id, source_workspace_id) do nothing`,
						[job.source_id, source, ownerId, target],
					);
				const historyResult = await applyHistoricalItems(
					client,
					ownerId,
					jobId,
					job.source_id,
					historical,
					checkpoint,
				);
				const quota = (
					await client.query<{ maps: number; pins: number; bytes: string }>(
						`select (select count(*)::int from import_source_map where owner_user_id = $1 and ${standardIds("source_row_id", "target_id", "target_workspace_id")}) as maps, (select count(*)::int from import_workspace_map where owner_user_id = $1 and ${standardIds("source_workspace_id", "target_workspace_id")}) as pins, ((select coalesce(sum(octet_length(m::text)),0) from import_source_map m where owner_user_id = $1 and ${standardIds("m.source_row_id", "m.target_id", "m.target_workspace_id")}) + (select coalesce(sum(octet_length(w::text)),0) from import_workspace_map w where owner_user_id = $1 and ${standardIds("w.source_workspace_id", "w.target_workspace_id")}))::text as bytes`,
						[ownerId],
					)
				).rows[0];
				if (
					!quota ||
					quota.maps > 100_000 ||
					quota.pins > 1000 ||
					Number(quota.bytes) > 64 * 1024 * 1024
				)
					throw new BatchConflict("import-map-quota-exceeded", currentOrdinal);
				const next = start + storedItems.length;
				if (v4 && authority && v4Seats && v4State)
					await publishV4Ready(
						client,
						jobId,
						authority,
						v4Seats,
						v4State,
						checkpoint,
					);
				const remaining = (
					await client.query(
						`select 1 from import_item where job_id = $1 and ordinal >= $2 limit 1`,
						[jobId, next],
					)
				).rowCount;
				await client.query(
					`update import_run set state = $1, next_ordinal = $2, applied_count = applied_count + $3, noop_count = noop_count + $4, updated_at = now(), completed_at = case when $1 = 'completed' then now() else null end where job_id = $5 and owner_user_id = $6`,
					[
						remaining ? "running" : "completed",
						next,
						prepared.filter((entry) => !entry.noop).length +
							historyResult.applied,
						prepared.filter((entry) => entry.noop).length + historyResult.noop,
						jobId,
						ownerId,
					],
				);
				await client.query("release savepoint import_batch");
			} catch (error) {
				const race =
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					["23505", "23503"].includes(String(error.code));
				if (
					!(error instanceof BatchConflict) &&
					!(error instanceof V4ApplyConflict) &&
					!(error instanceof HistoricalApplyConflict) &&
					!race
				)
					throw error;
				await client.query("rollback to savepoint import_batch");
				await client.query(
					`update import_run set state = 'conflict', conflict_code = $1, conflict_ordinal = $2, updated_at = now() where job_id = $3 and owner_user_id = $4`,
					[
						error instanceof BatchConflict ||
						error instanceof V4ApplyConflict ||
						error instanceof HistoricalApplyConflict
							? error.code
							: "target-write-conflict",
						error instanceof BatchConflict ||
						error instanceof V4ApplyConflict ||
						error instanceof HistoricalApplyConflict
							? error.ordinal
							: currentOrdinal,
						jobId,
						ownerId,
					],
				);
			}
			const result = await readRun(client, ownerId, jobId);
			if (!result) throw new Error("Import run disappeared");
			return result;
		},
		options.signal,
		deadline,
		async (client) => {
			// V4 must discover every authority user before the first user lock.
			createdTxid = await visibleImportJobVersion(pool, client, ownerId, jobId);
			if (createdTxid === null) return [];
			discoveredVersion = (
				await client.query<{ planner_version: number }>(
					`select j.planner_version from import_source s join import_job j on j.source_id = s.id
					where j.id = $1 and j.owner_user_id = $2 and s.owner_user_id = $2 and j.created_txid = $3`,
					[jobId, ownerId, createdTxid],
				)
			).rows[0]?.planner_version;
			if (discoveredVersion === 3) {
				// The run may advance before the owner lock. Recheck the next
				// batch's assignees before taking any workspace locks.
				const batch = await client.query<{ user_id: string }>(
					`select dependency_proof->'assignee'->>'targetUserId' as user_id from (
					 select i.collection, i.disposition, i.dependency_proof from import_item i
					 left join import_run r on r.job_id = i.job_id and r.owner_user_id = $2
					 where i.job_id = $1 and i.ordinal >= coalesce(r.next_ordinal, 0)
					 order by i.ordinal limit 100
					) i where collection = 'assignments' and disposition = 'ensure'
					and dependency_proof->'assignee'->>'targetUserId' is not null`,
					[jobId, ownerId],
				);
				for (const { user_id } of batch.rows) legacyAssigneeScope.add(user_id);
				return { optional: [...legacyAssigneeScope] };
			}
			if (discoveredVersion !== 4 && discoveredVersion !== 5) return [];
			authority = await discoverV4ApplyAuthority(client, ownerId, jobId);
			return [...authority.userIds];
		},
	);
}
