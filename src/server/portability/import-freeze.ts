import type { PoolClient } from "pg";
import { standardIds } from "../../db/standard-ids.ts";
import {
	blockV4TasksWithFailedAssignments,
	type ImportApplyCandidate,
} from "../../domain/portability/import-apply.ts";
import {
	digestImportContent,
	type ImportDependencyProof,
	type ImportTargetSnapshot,
} from "../../domain/portability/import-apply-plan.ts";
import {
	type ImportMappings,
	ImportPlanError,
} from "../../domain/portability/import-plan.ts";
import type {
	PortableExportV1,
	PortableJson,
	PortableRows,
} from "../../domain/portability/v1.ts";
import { hasPrivateMutationId, isPrivateId } from "../../domain/private-id.ts";
import {
	freezeV4Activation,
	type V4Authority,
} from "./import-activation-freeze.ts";
import {
	digestImportTarget,
	IMPORT_TARGETS,
	type ImportTargetCollection,
	taskCreatedAtPresent,
	taskRecurrencePresent,
} from "./import-target.ts";

export class ImportFreezeLimitError extends Error {
	readonly code = "import-target-limit";
	readonly status = 413;
	constructor() {
		super("Import target projections exceed the planning limit");
	}
}

type SourceMap = {
	source_key: string;
	collection: string;
	source_row_id: string;
	target_id: string;
	target_workspace_id: string;
	content_digest: string;
	last_target_digest: string;
	version: number;
};
type ObjectPayload = Record<string, PortableJson>;
function payload(item: ImportApplyCandidate): ObjectPayload {
	if (
		!item.payload ||
		typeof item.payload !== "object" ||
		Array.isArray(item.payload)
	)
		throw new ImportPlanError("invalid-graph");
	return item.payload;
}
function textField(row: ObjectPayload, key: string): string {
	if (typeof row[key] !== "string") throw new ImportPlanError("invalid-graph");
	return row[key];
}
const column = (field: string) =>
	field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// The caller owns the bounded transaction and has locked the live owner and
// authorized mappings. This helper never creates target or ledger content.
export async function freezeImportTargets(
	client: PoolClient,
	ownerId: string,
	sourceId: string,
	document: PortableExportV1,
	mappings: ImportMappings,
	candidates: readonly ImportApplyCandidate[],
	options: {
		signal?: AbortSignal;
		deadline?: number;
		plannerVersion?: 2 | 3 | 4;
		v4Authority?: V4Authority | null;
		reuseProviderLabels?: boolean;
	} = {},
): Promise<{
	items: ImportApplyCandidate[];
	snapshots: Map<string, ImportTargetSnapshot>;
}> {
	const deadline = options.deadline ?? performance.now() + 15_000;
	function checkpoint() {
		if (options.signal?.aborted)
			throw new ImportPlanError("planning-cancelled");
		if (performance.now() >= deadline)
			throw new ImportPlanError("planning-timeout");
	}
	checkpoint();
	const items = candidates.map((item) => {
		checkpoint();
		return structuredClone(item);
	});
	const byKey = new Map(items.map((item) => [item.sourceKey, item]));
	if (byKey.size !== items.length) throw new ImportPlanError("invalid-graph");
	const originals = new Map<string, PortableRows[keyof PortableRows]>();
	for (const collection of Object.keys(
		document.data,
	) as (keyof PortableRows)[]) {
		for (const row of document.data[collection]) {
			checkpoint();
			originals.set(
				JSON.stringify([collection, "id" in row ? row.id : row.userId]),
				row,
			);
		}
	}
	function original(item: ImportApplyCandidate): ObjectPayload {
		const row = originals.get(JSON.stringify([item.collection, item.sourceId]));
		if (!row) throw new ImportPlanError("invalid-graph");
		return row as unknown as ObjectPayload;
	}
	const sourceLists = new Map(document.data.lists.map((row) => [row.id, row]));
	const sourceTasks = new Map(document.data.tasks.map((row) => [row.id, row]));
	function sourceWorkspace(item: ImportApplyCandidate): string {
		const row = original(item);
		if (item.collection === "tasks") {
			const list = sourceLists.get(textField(row, "listId"));
			if (!list) throw new ImportPlanError("invalid-graph");
			return list.workspaceId;
		}
		if (item.collection === "taskLabels" || item.collection === "assignments") {
			const task = sourceTasks.get(textField(row, "taskId"));
			const list = task && sourceLists.get(task.listId);
			if (!list) throw new ImportPlanError("invalid-graph");
			return list.workspaceId;
		}
		return textField(row, "workspaceId");
	}
	function targetWorkspace(item: ImportApplyCandidate): string {
		const id = mappings.workspaces[sourceWorkspace(item)];
		if (!id || isPrivateId(id)) throw new ImportPlanError("invalid-mappings");
		return id;
	}
	const assigneeProofs = new Map<
		string,
		NonNullable<ImportDependencyProof["assignee"]>
	>();
	const assignments = items.filter(
		(item) =>
			item.collection === "assignments" && item.disposition === "ensure",
	);
	if (assignments.length) {
		const pairs = assignments.map((item) => ({
			user: textField(payload(item), "userId"),
			workspace: targetWorkspace(item),
		}));
		const seats =
			options.plannerVersion === 4 && options.v4Authority
				? {
						rows: [...options.v4Authority.seats.values()].map((seat) => ({
							id: seat.membershipId,
							user_id: seat.userId,
							workspace_id: seat.workspaceId,
						})),
					}
				: await client.query<{
						id: string;
						user_id: string;
						workspace_id: string;
					}>(
						`select m.id, m.user_id, m.workspace_id from membership m where exists (select 1 from jsonb_to_recordset($1::jsonb) as p("user" text, workspace text) where m.user_id = p."user" and m.workspace_id = p.workspace) and ${standardIds("m.id", "m.workspace_id")} order by m.id collate "C" for share of m`,
						[JSON.stringify(pairs)],
					);
		const byPair = new Map(
			seats.rows.map((row) => [
				JSON.stringify([row.user_id, row.workspace_id]),
				row,
			]),
		);
		for (const item of assignments) {
			checkpoint();
			const userId = textField(payload(item), "userId");
			const workspaceId = targetWorkspace(item);
			const seat = byPair.get(JSON.stringify([userId, workspaceId]));
			if (seat)
				assigneeProofs.set(item.sourceKey, {
					sourceUserId: textField(original(item), "userId"),
					targetUserId: userId,
					workspaceId,
					membershipId: seat.id,
				});
		}
	}
	// Pins are immutable and serialized by the caller's owner lock. A row lock
	// would also require an UPDATE policy and hide these SELECT-only rows.
	const pins = await client.query<{
		source_workspace_id: string;
		target_workspace_id: string;
	}>(
		`select source_workspace_id, target_workspace_id from import_workspace_map where owner_user_id = $1 and source_id = $2 and source_workspace_id = any($3::text[]) order by source_workspace_id`,
		[ownerId, sourceId, Object.keys(mappings.workspaces).sort(compare)],
	);
	for (const pin of pins.rows) {
		checkpoint();
		if (
			mappings.workspaces[pin.source_workspace_id] !== pin.target_workspace_id
		)
			throw new ImportPlanError("invalid-mappings");
	}
	const maps = new Map<string, SourceMap>();
	const keys = items
		.filter((item) => item.disposition === "ensure")
		.map((item) => item.sourceKey)
		.sort(compare);
	for (let offset = 0; offset < keys.length; offset += 256) {
		checkpoint();
		const result = await client.query<SourceMap>(
			`select source_key, collection, source_row_id, target_id, target_workspace_id, content_digest, last_target_digest, version from import_source_map where owner_user_id = $1 and source_id = $2 and source_key = any($3::text[]) order by source_key collate "C" for share`,
			[ownerId, sourceId, keys.slice(offset, offset + 256)],
		);
		for (const map of result.rows) {
			if (hasPrivateMutationId(map))
				throw new ImportPlanError("invalid-mappings");
			maps.set(map.source_key, map);
		}
	}
	const targets = new Map<
		ImportTargetCollection,
		Map<string, Record<string, unknown>>
	>();
	let bytes = 0;
	const maxBytes = 64 * 1024 * 1024;
	// Acquire locks in table/id order, including natural-key collision rows. Only
	// IDs cross the wire until the locked projections have passed the byte cap.
	const collections = (
		Object.keys(IMPORT_TARGETS) as ImportTargetCollection[]
	).sort((a, b) => compare(IMPORT_TARGETS[a].table, IMPORT_TARGETS[b].table));
	for (const collection of collections) {
		checkpoint();
		const selected = items.filter(
			(item) => item.disposition === "ensure" && item.collection === collection,
		);
		const currentTaskIds =
			options.plannerVersion === 4 && collection === "assignments"
				? [
						...new Set(
							items
								.filter(
									(item) =>
										item.collection === "tasks" &&
										item.disposition === "ensure",
								)
								.map((item) => item.targetId)
								.filter((id): id is string => id !== null),
						),
					]
				: [];
		if (!selected.length && !currentTaskIds.length) continue;
		const { table, fields } = IMPORT_TARGETS[collection];
		const ids = selected.flatMap((item) => {
			if (!item.targetId) throw new ImportPlanError("invalid-mappings");
			const mapped = maps.get(item.sourceKey);
			return collection === "labels" && options.reuseProviderLabels && mapped
				? [item.targetId, mapped.target_id]
				: [item.targetId];
		});
		const parameters: unknown[] = [ids];
		let predicate = "r.id = any($1::text[])";
		if (currentTaskIds.length) {
			parameters.push(currentTaskIds);
			predicate += ` or r.task_id = any($${parameters.length}::text[])`;
		}
		if (
			collection === "labels" ||
			collection === "taskLabels" ||
			collection === "assignments"
		) {
			const natural = selected.map((item) => {
				const row = payload(item);
				return collection === "labels"
					? {
							workspace: textField(row, "workspaceId"),
							name: textField(row, "name"),
						}
					: collection === "assignments"
						? {
								task: textField(row, "taskId"),
								user: textField(row, "userId"),
							}
						: {
								task: textField(row, "taskId"),
								label: textField(row, "labelId"),
							};
			});
			parameters.push(JSON.stringify(natural));
			const naturalParameter = parameters.length;
			predicate +=
				collection === "labels"
					? ` or exists (select 1 from jsonb_to_recordset($${naturalParameter}::jsonb) as n(workspace text, name text) where r.workspace_id = n.workspace and r.name = n.name)`
					: collection === "assignments"
						? ` or exists (select 1 from jsonb_to_recordset($${naturalParameter}::jsonb) as n(task text, "user" text) where r.task_id = n.task and r.user_id = n."user")`
						: ` or exists (select 1 from jsonb_to_recordset($${naturalParameter}::jsonb) as n(task text, label text) where r.task_id = n.task and r.label_id = n.label)`;
		}
		if (currentTaskIds.length) {
			const probe = await client.query<{ count: string; bytes: string }>(
				`select count(*)::text as count, coalesce(sum(octet_length(id) + octet_length(user_id)), 0)::text as bytes from task_assignee where task_id = any($1::text[]) and ${standardIds("id", "task_id")}`,
				[currentTaskIds],
			);
			if (
				Number(probe.rows[0]?.count) > 50_000 ||
				Number(probe.rows[0]?.bytes) > maxBytes
			)
				throw new ImportFreezeLimitError();
		}
		const scope =
			collection === "tasks"
				? `${standardIds("r.id", "r.list_id", "r.parent_id")} and not exists (
					select 1 from list l where l.id = r.list_id and not (${standardIds("l.workspace_id", "l.folder_id")})
				)`
				: collection === "lists"
					? standardIds("r.id", "r.workspace_id", "r.folder_id")
					: collection === "folders" || collection === "labels"
						? standardIds("r.id", "r.workspace_id")
						: collection === "taskLabels"
							? standardIds("r.id", "r.task_id", "r.label_id")
							: standardIds("r.id", "r.task_id");
		const found = await client.query<{ id: string }>(
			`select r.id from "${table}" r where (${predicate}) and ${scope} order by r.id collate "C" for share`,
			parameters,
		);
		const rows = new Map<string, Record<string, unknown>>();
		targets.set(collection, rows);
		const columns = fields.map(column);
		const projection = columns.map((field) => `"${field}"`).join(", ");
		const rawSize = columns
			.map((field) => `coalesce(octet_length("${field}"::text)::bigint, 0)`)
			.join(" + ");
		for (let offset = 0; offset < found.rows.length; offset += 256) {
			checkpoint();
			const batch = found.rows.slice(offset, offset + 256).map((row) => row.id);
			// Probe scalar TOAST lengths before asking PostgreSQL to serialize the
			// locked projection. Charge actual JSON bytes, not worst-case escaping.
			const raw = await client.query<{ bytes: string }>(
				`select coalesce(sum(${rawSize}), 0)::text as bytes from "${table}" where id = any($1::text[])`,
				[batch],
			);
			const rawBytes = Number(raw.rows[0]?.bytes ?? Number.NaN);
			if (!Number.isFinite(rawBytes) || bytes + rawBytes > maxBytes)
				throw new ImportFreezeLimitError();
			const size = await client.query<{ bytes: string }>(
				`select coalesce(sum(octet_length(row_to_json(projected)::text)), 0)::text as bytes from (select ${projection} from "${table}" where id = any($1::text[])) projected`,
				[batch],
			);
			bytes += Number(size.rows[0]?.bytes ?? Number.NaN);
			if (!Number.isFinite(bytes) || bytes > maxBytes)
				throw new ImportFreezeLimitError();
			const result = await client.query<Record<string, unknown>>(
				`select ${projection} from "${table}" where id = any($1::text[]) order by id`,
				[batch],
			);
			for (const row of result.rows) rows.set(String(row.id), row);
		}
	}
	const reusedLabels = new Set<string>();
	if (options.reuseProviderLabels) {
		const labels = targets.get("labels");
		const byName = new Map(
			[...(labels?.values() ?? [])].map((row) => [
				JSON.stringify([row.workspace_id, row.name]),
				row,
			]),
		);
		const replacements = new Map<string, string>();
		for (const item of items) {
			checkpoint();
			if (item.collection !== "labels" || item.disposition !== "ensure")
				continue;
			const row = payload(item);
			const map = maps.get(item.sourceKey);
			const existing = map
				? labels?.get(map.target_id)
				: byName.get(JSON.stringify([row.workspaceId, row.name]));
			if (
				!existing ||
				existing.workspace_id !== row.workspaceId ||
				existing.name !== row.name
			)
				continue;
			if (!item.targetId) throw new ImportPlanError("invalid-mappings");
			replacements.set(item.targetId, String(existing.id));
			item.targetId = String(existing.id);
			row.id = item.targetId;
			// Reuse the exact label, including its chosen color; never overwrite it.
			row.color = existing.color as string;
			if (!map) reusedLabels.add(item.sourceKey);
		}
		for (const item of items) {
			if (item.collection !== "taskLabels" || item.disposition !== "ensure")
				continue;
			const row = payload(item);
			const replacement = replacements.get(textField(row, "labelId"));
			if (replacement) row.labelId = replacement;
		}
	}
	const snapshots = new Map<string, ImportTargetSnapshot>();
	const dependents = new Map<string, ImportApplyCandidate[]>();
	for (const item of items) {
		for (const dependency of item.dependencies) {
			const parent = byKey.get(dependency.sourceKey);
			if (
				!parent ||
				parent.collection !== dependency.collection ||
				parent.sourceId !== dependency.sourceId ||
				parent.ordinal >= item.ordinal
			)
				throw new ImportPlanError("invalid-graph");
			const children = dependents.get(parent.sourceKey) ?? [];
			children.push(item);
			dependents.set(parent.sourceKey, children);
		}
	}
	function block(item: ImportApplyCandidate, code: string) {
		item.disposition = "blocked";
		if (!item.codes.includes(code)) item.codes.push(code);
	}
	function proof(item: ImportApplyCandidate): ImportDependencyProof {
		const rows: ImportDependencyProof["rows"] = [];
		const seen = new Set<string>();
		function visit(current: ImportApplyCandidate) {
			for (const dependency of current.dependencies) {
				checkpoint();
				if (seen.has(dependency.sourceKey)) continue;
				seen.add(dependency.sourceKey);
				const parent = byKey.get(dependency.sourceKey);
				if (
					!parent?.targetId ||
					parent.disposition !== "ensure" ||
					!["folders", "lists", "tasks", "labels"].includes(parent.collection)
				)
					throw new ImportPlanError("invalid-graph");
				const row = payload(parent);
				rows.push({
					collection:
						parent.collection as ImportDependencyProof["rows"][number]["collection"],
					sourceKey: parent.sourceKey,
					itemOrdinal: parent.ordinal,
					id: parent.targetId,
					workspaceId: targetWorkspace(parent),
					...(parent.collection === "tasks"
						? {
								listId: textField(row, "listId"),
								parentId: row.parentId as string | null,
							}
						: {}),
				});
				visit(parent);
			}
		}
		visit(item);
		return {
			...snapshots.get(item.sourceKey)?.dependencyProof,
			workspace: {
				sourceId: sourceWorkspace(item),
				targetId: targetWorkspace(item),
			},
			rows,
			...(item.collection === "assignments"
				? { assignee: assigneeProofs.get(item.sourceKey) }
				: {}),
		};
	}
	const labelKeys = new Set(
		[...(targets.get("labels")?.values() ?? [])].map((row) =>
			JSON.stringify([row.workspace_id, row.name]),
		),
	);
	const taskLabelKeys = new Set(
		[...(targets.get("taskLabels")?.values() ?? [])].map((row) =>
			JSON.stringify([row.task_id, row.label_id]),
		),
	);
	const assignmentKeys = new Set(
		[...(targets.get("assignments")?.values() ?? [])].map((row) =>
			JSON.stringify([row.task_id, row.user_id]),
		),
	);
	for (const item of items) {
		checkpoint();
		if (item.disposition !== "ensure") continue;
		if (!Object.hasOwn(IMPORT_TARGETS, item.collection) || !item.targetId)
			throw new ImportPlanError("invalid-mappings");
		if (
			item.collection === "assignments" &&
			!assigneeProofs.has(item.sourceKey)
		) {
			block(item, "invalid-assignee-membership");
			continue;
		}
		const collection = item.collection as ImportTargetCollection;
		const target = targets.get(collection)?.get(item.targetId);
		const map = maps.get(item.sourceKey);
		if (map) {
			if (
				map.collection !== collection ||
				map.source_row_id !== item.sourceId ||
				map.target_id !== item.targetId ||
				map.target_workspace_id !== targetWorkspace(item)
			)
				block(item, "source-mapping-conflict");
			else if (
				map.content_digest !== (await digestImportContent(item, checkpoint))
			)
				block(item, "source-content-changed");
			else if (!target) block(item, "target-missing");
			else if (
				(await digestImportTarget(
					collection,
					target,
					checkpoint,
					taskCreatedAtPresent(collection, item.payload),
					taskRecurrencePresent(collection, item.payload),
				)) !== map.last_target_digest
			)
				block(item, "target-changed");
			else
				snapshots.set(item.sourceKey, {
					targetPrecondition: {
						kind: "mapped",
						mapVersion: map.version,
						targetDigest: map.last_target_digest,
					},
					dependencyProof: {
						workspace: {
							sourceId: sourceWorkspace(item),
							targetId: targetWorkspace(item),
						},
						rows: [],
					},
				});
		} else if (target && reusedLabels.has(item.sourceKey)) {
			snapshots.set(item.sourceKey, {
				targetPrecondition: {
					kind: "existing-label",
					targetDigest: await digestImportTarget("labels", target, checkpoint),
				},
				dependencyProof: {
					workspace: {
						sourceId: sourceWorkspace(item),
						targetId: targetWorkspace(item),
					},
					rows: [],
				},
			});
		} else if (target) block(item, "target-id-collision");
		else {
			const row = payload(item);
			const naturalKey =
				collection === "labels"
					? {
							kind: "label-name" as const,
							workspaceId: textField(row, "workspaceId"),
							name: textField(row, "name"),
						}
					: collection === "taskLabels"
						? {
								kind: "task-label-pair" as const,
								taskId: textField(row, "taskId"),
								labelId: textField(row, "labelId"),
							}
						: collection === "assignments"
							? {
									kind: "task-assignee-pair" as const,
									taskId: textField(row, "taskId"),
									userId: textField(row, "userId"),
								}
							: null;
			if (
				(naturalKey?.kind === "label-name" &&
					labelKeys.has(
						JSON.stringify([naturalKey.workspaceId, naturalKey.name]),
					)) ||
				(naturalKey?.kind === "task-label-pair" &&
					taskLabelKeys.has(
						JSON.stringify([naturalKey.taskId, naturalKey.labelId]),
					)) ||
				(naturalKey?.kind === "task-assignee-pair" &&
					assignmentKeys.has(
						JSON.stringify([naturalKey.taskId, naturalKey.userId]),
					))
			)
				block(item, "target-natural-key-collision");
			else
				snapshots.set(item.sourceKey, {
					targetPrecondition: { kind: "absent", naturalKey },
					dependencyProof: {
						workspace: {
							sourceId: sourceWorkspace(item),
							targetId: targetWorkspace(item),
						},
						rows: [],
					},
				});
		}
	}
	if (options.plannerVersion === 4)
		blockV4TasksWithFailedAssignments(document, items, options);
	function closeBlocked() {
		const queue = items.filter((item) => item.disposition !== "ensure");
		for (let i = 0; i < queue.length; i++) {
			checkpoint();
			for (const child of dependents.get(queue[i].sourceKey) ?? []) {
				if (child.disposition !== "ensure") continue;
				block(child, "blocked-dependency");
				queue.push(child);
			}
		}
	}
	closeBlocked();
	if (options.plannerVersion === 4) {
		if (!options.v4Authority) throw new ImportPlanError("invalid-mappings");
		await freezeV4Activation(
			client,
			ownerId,
			document,
			mappings,
			items,
			snapshots,
			targets,
			options.v4Authority,
			items.length,
			bytes,
			options,
		);
		closeBlocked();
	}
	for (const item of items) {
		checkpoint();
		if (item.disposition === "blocked") {
			snapshots.delete(item.sourceKey);
			item.phase = null;
			item.targetId = null;
			item.payload = structuredClone(original(item));
		} else if (item.disposition === "ensure") {
			const snapshot = snapshots.get(item.sourceKey);
			if (!snapshot) throw new ImportPlanError("invalid-mappings");
			snapshot.dependencyProof = proof(item);
		}
	}
	checkpoint();
	return { items, snapshots };
}
