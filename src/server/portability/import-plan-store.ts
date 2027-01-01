import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { projectImportApply } from "../../domain/portability/import-apply.ts";
import {
	type ImportApplyReport,
	sealImportApplyPlan,
} from "../../domain/portability/import-apply-plan.ts";
import {
	type HistoryApplyReport,
	type HistoryPreviewReport,
	sealHistoryPreviewPlan,
} from "../../domain/portability/import-apply-plan-v2.ts";
import { hashImportValue } from "../../domain/portability/import-digest.ts";
import { ordinaryArchiveContent } from "../../domain/portability/import-document.ts";
import {
	buildImportPlan,
	type ImportMappings,
	ImportPlanError,
} from "../../domain/portability/import-plan.ts";
import {
	buildHistoricalImportPlan,
	HistoricalImportPlanError,
} from "../../domain/portability/import-plan-v2.ts";
import { validateProviderConversion } from "../../domain/portability/providers/common.ts";
import {
	CONTENT_ADAPTER,
	validateContentConversion,
} from "../../domain/portability/providers/content-common.ts";
import {
	type ProviderInputBinding,
	parseProviderBinding,
	providerDocumentDigest,
} from "../../domain/portability/providers/input.ts";
import type { PortableExportV1 } from "../../domain/portability/v1.ts";
import type { PortableExportV2 } from "../../domain/portability/v2.ts";
import { hasPrivateMutationId, isPrivateId } from "../../domain/private-id.ts";
import { type Role, WRITE_ROLES } from "../../domain/role.ts";
import { acquirePortabilityConnection } from "./admission.ts";
import {
	discoverV4Authority,
	ImportActivationLimitError,
	lockV4Authority,
	type V4Authority,
} from "./import-activation-freeze.ts";
import {
	freezeImportTargets,
	ImportFreezeLimitError,
} from "./import-freeze.ts";
import {
	freezeHistoricalTargets,
	HistoricalTargetError,
} from "./import-history-target.ts";
import {
	isStandardImportJobVersion,
	standardImportJob,
	standardImportSource,
	standardImportSourceMappings,
	visibleImportJobVersion,
} from "./import-target.ts";

export type ImportSourceSelection =
	| { mode: "new"; id: string; label: string }
	| { mode: "existing"; id: string };
export type ImportPlanStatus = {
	id: string;
	sourceId: string;
	sourceLabel: string;
	inputBinding: ProviderInputBinding | null;
	createdAt: string;
	documentDigest: string;
	mappingDigest: string;
	planDigest: string;
	report:
		| Awaited<ReturnType<typeof buildImportPlan>>["report"]
		| ImportApplyReport
		| HistoryPreviewReport
		| HistoryApplyReport;
};
export type ImportSourceStatus = {
	id: string;
	label: string;
	format: string;
	schemaVersion: number;
	sourceUserId: string;
	inputBinding: ProviderInputBinding | null;
	createdAt: string;
	jobs: ImportPlanStatus[];
};
export class ImportPlanStoreError extends Error {
	constructor(
		readonly code: string,
		readonly status: number,
	) {
		super("Import request could not be completed");
		this.name = "ImportPlanStoreError";
	}
}
function fail(code: string, status = 409): never {
	throw new ImportPlanStoreError(code, status);
}
const sourceSchema = z.discriminatedUnion("mode", [
	z
		.object({
			mode: z.literal("new"),
			id: z.uuid(),
			label: z.string().trim().min(1).max(100),
		})
		.strict(),
	z.object({ mode: z.literal("existing"), id: z.uuid() }).strict(),
]);

export async function importTransaction<T>(
	pool: Pool,
	ownerId: string,
	run: (client: PoolClient, liveUserIds: ReadonlySet<string>) => Promise<T>,
	signal?: AbortSignal,
	deadline = performance.now() + 15_000,
	beforeOwnerLock?: (
		client: PoolClient,
	) => Promise<readonly string[] | { optional: readonly string[] }>,
): Promise<T> {
	const acquisitionBudget = Math.ceil(deadline - performance.now());
	if (signal?.aborted) fail("import-cancelled", 408);
	if (acquisitionBudget <= 0) fail("import-timeout", 503);
	// Retain this lease for an abandoned pool waiter until its connection arrives.
	const releaseConnection = acquirePortabilityConnection(pool, ownerId);
	if (!releaseConnection) fail("import-busy", 429);
	let expired = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancelAcquisition: (() => void) | undefined;
	const acquisition = pool.connect().then(
		(client) => {
			if (expired) {
				client.release();
				releaseConnection();
			}
			return client;
		},
		(error: unknown) => {
			releaseConnection();
			throw error;
		},
	);
	let client: PoolClient;
	try {
		client = await Promise.race([
			acquisition,
			new Promise<never>((_, reject) => {
				cancelAcquisition = () => {
					expired = true;
					reject(new ImportPlanStoreError("import-cancelled", 408));
				};
				signal?.addEventListener("abort", cancelAcquisition, { once: true });
				if (signal?.aborted) cancelAcquisition();
				timer = setTimeout(() => {
					expired = true;
					reject(new ImportPlanStoreError("import-timeout", 503));
				}, acquisitionBudget);
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (cancelAcquisition)
			signal?.removeEventListener("abort", cancelAcquisition);
	}
	let broken = false;
	let released = false;
	let interruption: ImportPlanStoreError | null = null;
	const interrupt = (error: ImportPlanStoreError) => {
		if (released) return;
		interruption = error;
		released = true;
		// pg destroys an active query's socket, rejecting it before admission is freed.
		client.release(true);
	};
	const cancelTransaction = () =>
		interrupt(new ImportPlanStoreError("import-cancelled", 408));
	const transactionTimer = setTimeout(
		() => interrupt(new ImportPlanStoreError("import-timeout", 503)),
		Math.max(0, deadline - performance.now()),
	);
	signal?.addEventListener("abort", cancelTransaction, { once: true });
	if (signal?.aborted) cancelTransaction();
	try {
		if (interruption) throw interruption;
		await client.query("begin");
		await client.query(
			"select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '15000', true), set_config('ditero.user_id', $1, true)",
			[ownerId],
		);
		const bounded = new Proxy(client, {
			get(target, key) {
				if (key !== "query") return Reflect.get(target, key);
				return async (sql: string, parameters?: unknown[]) => {
					const remaining = Math.ceil(deadline - performance.now());
					if (remaining <= 0) fail("import-timeout", 503);
					if (signal?.aborted) fail("import-cancelled", 408);
					await target.query(
						"select set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)",
						[String(remaining)],
					);
					return target.query(sql, parameters);
				};
			},
		});
		const discovered = (await beforeOwnerLock?.(bounded)) ?? [];
		const mayBeInactive = "optional" in discovered;
		const ids = [
			...new Set(mayBeInactive ? discovered.optional : discovered),
		].sort();
		const liveUserIds = new Set([ownerId]);
		async function lockOthers(userIds: string[]) {
			for (let offset = 0; offset < userIds.length; offset += 256) {
				const batch = userIds.slice(offset, offset + 256);
				const live = await bounded.query<{ id: string }>(
					'select id from "user" where id = any($1::text[]) and deleted_at is null order by id collate "C" for share',
					[batch],
				);
				if (!mayBeInactive && live.rowCount !== batch.length)
					fail("invalid-principal-mapping", 403);
				for (const { id } of live.rows) liveUserIds.add(id);
			}
		}
		await lockOthers(ids.filter((id) => id < ownerId));
		const live = await bounded.query(
			'select id from "user" where id = $1 and deleted_at is null for update',
			[ownerId],
		);
		if (live.rowCount !== 1) fail("inactive-user", 403);
		await lockOthers(ids.filter((id) => id > ownerId));
		const result = await run(bounded, liveUserIds);
		await bounded.query("commit");
		return result;
	} catch (error) {
		try {
			if (!released) await client.query("rollback");
		} catch {
			broken = true;
		}
		if (interruption) throw interruption;
		if (error instanceof ImportPlanStoreError) throw error;
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			["57014", "55P03", "40P01"].includes(String(error.code))
		)
			fail("import-timeout", 503);
		throw error;
	} finally {
		clearTimeout(transactionTimer);
		signal?.removeEventListener("abort", cancelTransaction);
		if (!released) client.release(broken);
		releaseConnection();
	}
}

const statusProjection = `j.id, j.source_id as "sourceId", s.label as "sourceLabel", j.created_at as "createdAt", j.document_digest as "documentDigest", j.mapping_digest as "mappingDigest", j.plan_digest as "planDigest", j.report, j.input_binding as "inputBinding"`;
type StatusRow = Omit<ImportPlanStatus, "createdAt"> & { createdAt: Date };
const status = (row: StatusRow): ImportPlanStatus => ({
	...row,
	createdAt: row.createdAt.toISOString(),
});
async function findStatus(
	pool: Pool,
	client: PoolClient,
	ownerId: string,
	id: string,
) {
	const createdTxid = await visibleImportJobVersion(pool, client, ownerId, id);
	if (createdTxid === null) return null;
	const rows = await client.query<StatusRow>(
		`select ${statusProjection} from import_job j join import_source s on s.id = j.source_id where j.id = $1 and j.owner_user_id = $2 and j.created_txid = $3`,
		[id, ownerId, createdTxid],
	);
	return rows.rows[0] ? status(rows.rows[0]) : null;
}

async function authorizeMappings(
	client: PoolClient,
	ownerId: string,
	document: PortableExportV1,
	mappings: ImportMappings,
	v4 = false,
) {
	if (mappings.principals[document.sourceUserId] !== ownerId)
		fail("invalid-principal-mapping", 400);
	const workspaceIds = [...new Set(Object.values(mappings.workspaces))].sort();
	if (!v4) {
		const locked = await client.query(
			`select w.id from workspace w where w.id = any($1::text[]) and exists (
			 select 1 from membership where workspace_id = w.id and user_id = $2
			) order by w.id collate "C" for share`,
			[workspaceIds, ownerId],
		);
		if (locked.rowCount !== workspaceIds.length)
			fail("invalid-workspace-mapping", 403);
	}
	const principals = [
		...new Set(
			Object.values(mappings.principals).filter(
				(value): value is string => value !== null,
			),
		),
	].sort();
	const live = await client.query(
		'select id from "user" where id = any($1::text[]) and deleted_at is null',
		[principals],
	);
	if (live.rowCount !== principals.length)
		fail("invalid-principal-mapping", 403);
	const seats = await client.query<{
		user_id: string;
		workspace_id: string;
		role: Role;
	}>(
		`select user_id, workspace_id, role from membership where user_id = any($1::text[]) and workspace_id = any($2::text[]) order by id collate "C" ${v4 ? "" : "for share"}`,
		[principals, workspaceIds],
	);
	const callers = seats.rows.filter((row) => row.user_id === ownerId);
	if (
		callers.length !== workspaceIds.length ||
		callers.some((row) => !WRITE_ROLES.has(row.role))
	)
		fail("invalid-workspace-mapping", 403);
	const existing = new Set(
		seats.rows.map((row) => JSON.stringify([row.user_id, row.workspace_id])),
	);
	const lists = new Map(
		document.data.lists.map((row) => [row.id, row.workspaceId]),
	);
	const tasks = new Map(
		document.data.tasks.map((row) => [row.id, lists.get(row.listId)]),
	);
	const required = (
		principal: string | null,
		workspace: string | null | undefined,
	) => {
		if (!principal || !workspace) return;
		const targetPrincipal = mappings.principals[principal];
		const targetWorkspace = mappings.workspaces[workspace];
		if (
			targetPrincipal &&
			targetWorkspace &&
			!existing.has(JSON.stringify([targetPrincipal, targetWorkspace]))
		)
			fail("invalid-principal-mapping", 403);
	};
	for (const row of document.data.memberships)
		required(row.userId, row.workspaceId);
	for (const row of document.data.workspaces) required(row.ownerId, row.id);
	for (const row of document.data.lists) required(row.ownerId, row.workspaceId);
	for (const row of document.data.templates)
		required(row.createdBy, row.workspaceId);
	for (const row of document.data.assignments)
		required(row.userId, tasks.get(row.taskId));
	for (const row of document.data.tasks)
		required(row.fallbackUserId, lists.get(row.listId));
	for (const row of document.data.comments)
		required(row.authorId, tasks.get(row.taskId));
	for (const row of document.data.attachments)
		required(row.uploadedBy, row.workspaceId);
	for (const row of [...document.data.views, ...document.data.dashboards])
		required(row.ownerId, row.workspaceId);
}

export async function saveImportPlan(
	pool: Pool,
	ownerId: string,
	sourceSelection: ImportSourceSelection,
	input: PortableExportV1 | PortableExportV2,
	mappings: ImportMappings,
	options: {
		signal?: AbortSignal;
		deadline?: number;
		plannerVersion?: 1 | 2 | 3 | 4;
		historyApply?: boolean;
		inputBinding?: ProviderInputBinding;
	} = {},
): Promise<ImportPlanStatus> {
	if (
		Object.entries(mappings.workspaces).some(
			([source, target]) => isPrivateId(source) || isPrivateId(target),
		)
	)
		fail("invalid-workspace-mapping", 403);
	if (
		Object.entries(mappings.principals).some(
			([source, target]) => isPrivateId(source) || isPrivateId(target),
		)
	)
		fail("invalid-principal-mapping", 403);
	if (
		isPrivateId(sourceSelection.id) ||
		isPrivateId(input.sourceUserId) ||
		hasPrivateMutationId(input.data)
	)
		fail("invalid-source", 400);
	const binding = options.inputBinding
		? parseProviderBinding(options.inputBinding, options)
		: null;
	if (binding) {
		if (
			input.schemaVersion !== 1 ||
			options.plannerVersion !== 4 ||
			options.historyApply
		)
			fail("invalid-provider-plan", 400);
		if (binding.adapter === CONTENT_ADAPTER)
			validateContentConversion({ ...binding, document: input }, options);
		else
			validateProviderConversion(
				{
					adapter: binding.adapter,
					adapterVersion: binding.adapterVersion,
					sourceNamespace: binding.sourceNamespace,
					identityMode: binding.identityMode,
					document: input,
					findings: [
						{ code: "untrusted-migration-owner", path: "sourceUserId" },
					],
					...(binding.adapter === "todoist-project-csv"
						? {
								snapshotSha256: binding.snapshotSha256,
								projectFolderName: binding.projectFolderName,
								unsectionedListName: binding.unsectionedListName,
							}
						: binding.adapter === "trello-board-json"
							? {
									snapshotSha256: binding.snapshotSha256,
									boardIdSha256: binding.boardIdSha256,
								}
							: {}),
				},
				options,
			);
	}
	const sourceFormat =
		binding?.adapter === CONTENT_ADAPTER
			? `${CONTENT_ADAPTER}:${binding.provider}`
			: (binding?.adapter ?? input.format);
	const archive = input.schemaVersion === 2 ? input : null;
	const document = archive
		? ordinaryArchiveContent(archive)
		: (input as PortableExportV1);
	if (archive && options.plannerVersion !== 4)
		fail("history-preview-requires-current-planner", 400);
	const deadline = Math.min(
		options.deadline ?? Number.POSITIVE_INFINITY,
		performance.now() + 15_000,
	);
	const parsed = sourceSchema.safeParse(sourceSelection);
	if (!parsed.success) fail("invalid-source", 400);
	const selection = parsed.data;
	const basePlan = await buildImportPlan(document, {
		ownerUserId: ownerId,
		sourceId: selection.id,
		mappings,
		signal: options.signal,
		deadline,
	}).catch((error: unknown) => {
		if (error instanceof ImportPlanError && error.code === "planning-timeout")
			fail("import-timeout", 503);
		if (error instanceof ImportPlanError && error.code === "planning-cancelled")
			fail("import-cancelled", 408);
		throw error;
	});
	const documentDigest = binding
		? await providerDocumentDigest(binding, basePlan.documentDigest, {
				signal: options.signal,
				deadline,
			})
		: basePlan.documentDigest;
	const v4Candidates =
		options.plannerVersion === 4
			? projectImportApply(document, basePlan.items, {
					plannerVersion: 4,
					signal: options.signal,
					deadline,
				}).items
			: null;
	let v4Authority: V4Authority | null = null;
	return importTransaction(
		pool,
		ownerId,
		async (client) => {
			if (v4Authority) await lockV4Authority(client, v4Authority);
			await authorizeMappings(
				client,
				ownerId,
				document,
				mappings,
				options.plannerVersion === 4,
			);
			const sources = await client.query<{
				label: string;
				format: string;
				schema_version: number;
				source_user_id: string;
				input_binding: ProviderInputBinding | null;
			}>(
				`select label, format, schema_version, source_user_id, input_binding from import_source where id = $1 and owner_user_id = $2 and ${standardImportSource("import_source.id")}`,
				[selection.id, ownerId],
			);
			const source = sources.rows[0];
			if (!source && selection.mode === "existing")
				fail("source-not-found", 404);
			if (
				source &&
				(source.format !== sourceFormat ||
					JSON.stringify(
						source.input_binding && parseProviderBinding(source.input_binding),
					) !== JSON.stringify(binding) ||
					source.schema_version !== input.schemaVersion ||
					source.source_user_id !== input.sourceUserId ||
					(selection.mode === "new" && source.label !== selection.label))
			)
				fail("source-binding-conflict");
			let plan:
				| typeof basePlan
				| Awaited<ReturnType<typeof sealImportApplyPlan>>
				| Awaited<ReturnType<typeof sealHistoryPreviewPlan>> = basePlan;
			if (
				options.plannerVersion === 2 ||
				options.plannerVersion === 3 ||
				options.plannerVersion === 4
			) {
				const candidates = v4Candidates
					? { items: v4Candidates }
					: projectImportApply(document, basePlan.items, {
							plannerVersion: options.plannerVersion,
							signal: options.signal,
							deadline,
						});
				const frozen = await freezeImportTargets(
					client,
					ownerId,
					selection.id,
					document,
					mappings,
					candidates.items,
					{
						signal: options.signal,
						deadline,
						plannerVersion: options.plannerVersion,
						v4Authority,
						reuseProviderLabels: binding?.adapter === CONTENT_ADAPTER,
					},
				);
				plan = await sealImportApplyPlan(frozen.items, frozen.snapshots, {
					plannerVersion: options.plannerVersion,
					ownerUserId: ownerId,
					sourceId: selection.id,
					documentDigest,
					mappingDigest: basePlan.mappingDigest,
					signal: options.signal,
					deadline,
				});
				if (archive) {
					const checkpoint = () => {
						if (options.signal?.aborted)
							throw new ImportPlanError("planning-cancelled");
						if (performance.now() >= deadline)
							throw new ImportPlanError("planning-timeout");
					};
					const taskParents = new Map<string, string>();
					for (const task of archive.data.tasks)
						taskParents.set(
							task.id,
							await hashImportValue(
								"ditero-import-target-id-v1",
								[ownerId, selection.id, "tasks", task.id],
								checkpoint,
							),
						);
					const history = await buildHistoricalImportPlan(
						archive,
						{
							tasks: taskParents,
							workspaces: new Map(Object.entries(mappings.workspaces)),
						},
						{ signal: options.signal, deadline },
					);
					const tasks = new Map(
						plan.items
							.filter((item) => item.collection === "tasks")
							.map((item) => [item.sourceId, item]),
					);
					const eligible = history.filter(
						(item) =>
							item.parentKind === "workspace" ||
							tasks.get(item.archiveParentId)?.disposition === "ensure",
					);
					const plannedTasks = new Map(
						plan.items
							.filter(
								(item) =>
									item.collection === "tasks" &&
									item.disposition === "ensure" &&
									item.targetId &&
									item.targetPrecondition?.kind === "absent",
							)
							.map((item) => [
								item.targetId as string,
								{
									workspaceId: item.dependencyProof?.workspace.targetId ?? "",
									dependencySourceKey: item.sourceKey,
								},
							]),
					);
					const historicalSnapshots = await freezeHistoricalTargets(
						client,
						ownerId,
						eligible,
						{ signal: options.signal, deadline, plannedTasks },
					);
					const documentDigest = await hashImportValue(
						"ditero-import-document-v5",
						{
							ordinaryDocumentDigest: basePlan.documentDigest,
							sourceNamespace: archive.sourceNamespace.toLowerCase(),
							historicalContent: history.map((item) => item.semanticDigest),
						},
						checkpoint,
					);
					plan = await sealHistoryPreviewPlan(
						plan.items,
						history,
						historicalSnapshots,
						{
							ownerUserId: ownerId,
							sourceId: selection.id,
							documentDigest,
							mappingDigest: basePlan.mappingDigest,
							signal: options.signal,
							deadline,
							historyApply: options.historyApply,
						},
					);
				}
			}
			const duplicate = await findStatus(
				pool,
				client,
				ownerId,
				plan.planDigest,
			);
			if (duplicate) return duplicate;
			const serialized = JSON.stringify(plan.items);
			const payloadBytes =
				Buffer.byteLength(serialized) +
				Buffer.byteLength(JSON.stringify(plan.report));
			const quota = await client.query<{
				sources: number;
				jobs: number;
				bytes: string;
			}>(
				`select (select count(*)::int from import_source where owner_user_id = $1 and ${standardImportSource("import_source.id")}) as sources, count(*)::int as jobs, coalesce(sum(payload_bytes), 0)::text as bytes from import_job where owner_user_id = $1 and ${standardImportJob("import_job")}`,
				[ownerId],
			);
			const usage = quota.rows[0];
			if (
				!usage ||
				(!source && usage.sources >= 10) ||
				usage.jobs >= 10 ||
				Number(usage.bytes) + payloadBytes > 64 * 1024 * 1024
			)
				fail("import-quota-exceeded", 413);
			if (!source && selection.mode === "new") {
				const created = await client.query(
					`insert into import_source (id, owner_user_id, label, format, schema_version, source_user_id, input_binding) values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict do nothing returning id`,
					[
						selection.id,
						ownerId,
						selection.label,
						sourceFormat,
						input.schemaVersion,
						input.sourceUserId,
						binding ? JSON.stringify(binding) : null,
					],
				);
				if (created.rowCount !== 1) fail("source-binding-conflict");
			}
			await client.query(
				`insert into import_job (id, source_id, owner_user_id, document_digest, mapping_digest, plan_digest, report, payload_bytes, planner_version, apply_supported, input_binding) values ($1,$2,$3,$4,$5,$1,$6::jsonb,$7,$8,$9,$10::jsonb)`,
				[
					plan.planDigest,
					selection.id,
					ownerId,
					plan.documentDigest,
					plan.mappingDigest,
					JSON.stringify(plan.report),
					payloadBytes,
					plan.report.plannerVersion,
					plan.report.applySupported,
					binding ? JSON.stringify(binding) : null,
				],
			);
			await client.query(
				`insert into import_item (job_id, ordinal, collection, source_id, source_key, item_digest, target_id, disposition, payload, codes, phase, content_digest, target_precondition, dependency_proof) select $1, ordinal, collection, "sourceId", "sourceKey", "itemDigest", "targetId", disposition, payload, codes, phase, "contentDigest", "targetPrecondition", "dependencyProof" from jsonb_to_recordset($2::jsonb) as i(ordinal integer, collection text, "sourceId" text, "sourceKey" text, "itemDigest" text, "targetId" text, disposition text, payload jsonb, codes jsonb, phase text, "contentDigest" text, "targetPrecondition" jsonb, "dependencyProof" jsonb)`,
				[plan.planDigest, serialized],
			);
			const saved = await findStatus(pool, client, ownerId, plan.planDigest);
			if (!saved) throw new Error("Saved import job is missing");
			return saved;
		},
		options.signal,
		deadline,
		v4Candidates
			? async (client) => {
					v4Authority = await discoverV4Authority(
						client,
						ownerId,
						document,
						mappings,
						v4Candidates,
						{
							signal: options.signal,
							deadline,
						},
					);
					return v4Authority.userIds;
				}
			: async () =>
					Object.values(mappings.principals).filter(
						(id): id is string => id !== null,
					),
	).catch((error: unknown) => {
		if (error instanceof HistoricalTargetError)
			fail(
				error.code,
				error.code === "historical-parent-unavailable"
					? 403
					: error.code === "import-target-limit"
						? 413
						: error.code === "planning-timeout"
							? 503
							: error.code === "planning-cancelled"
								? 408
								: 400,
			);
		if (error instanceof HistoricalImportPlanError)
			fail(
				error.code,
				error.code === "planning-timeout"
					? 503
					: error.code === "planning-cancelled"
						? 408
						: 400,
			);
		if (error instanceof ImportFreezeLimitError) fail(error.code, error.status);
		if (error instanceof ImportActivationLimitError)
			fail(error.code, error.status);
		if (error instanceof ImportPlanError && error.code === "planning-timeout")
			fail("import-timeout", 503);
		if (error instanceof ImportPlanError && error.code === "planning-cancelled")
			fail("import-cancelled", 408);
		throw error;
	});
}

export async function listCompletedAttachmentImportJobs(
	pool: Pool,
	ownerId: string,
	query: { afterJobId?: string; limit: number },
	signal?: AbortSignal,
) {
	const parsed = z
		.strictObject({
			afterJobId: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
			limit: z.number().int().min(1).max(64),
		})
		.safeParse(query);
	if (!parsed.success) fail("invalid-migration-jobs", 400);
	return importTransaction(
		pool,
		ownerId,
		async (client) => {
			const found = await client.query<{
				ownerId: string;
				jobId: string;
				sourceId: string;
				documentDigest: string;
				mappingDigest: string;
				planDigest: string;
				label: string;
			}>(
				`select j.owner_user_id as "ownerId",j.id as "jobId",j.source_id as "sourceId",j.document_digest as "documentDigest",j.mapping_digest as "mappingDigest",j.plan_digest as "planDigest",s.label from import_job j join import_source s on s.id=j.source_id and s.owner_user_id=j.owner_user_id join import_run r on r.job_id=j.id and r.owner_user_id=j.owner_user_id where j.owner_user_id=$1 and r.state='completed' and j.apply_supported and j.planner_version in (2,3,4,5) and j.id=j.plan_digest and ($2::text is null or j.id>$2) and ${standardImportJob("j")} order by j.id limit $3`,
				[ownerId, parsed.data.afterJobId ?? null, parsed.data.limit + 1],
			);
			const items = found.rows.slice(0, parsed.data.limit);
			for (const row of items) {
				if (
					row.ownerId !== ownerId ||
					![
						row.jobId,
						row.documentDigest,
						row.mappingDigest,
						row.planDigest,
					].every((v) => /^[a-f0-9]{64}$/.test(v)) ||
					row.sourceId.length > 128 ||
					row.label.length > 100 ||
					row.label.includes("\0") ||
					!row.label.isWellFormed()
				)
					fail("invalid-plan-evidence");
			}
			const page = {
				items,
				nextAfterJobId:
					found.rows.length > parsed.data.limit
						? (items.at(-1)?.jobId ?? null)
						: null,
			};
			if (Buffer.byteLength(JSON.stringify(page)) > 65536)
				fail("migration-jobs-limit", 413);
			return page;
		},
		signal,
	);
}

export async function listImportSources(
	pool: Pool,
	ownerId: string,
): Promise<ImportSourceStatus[]> {
	return importTransaction(pool, ownerId, async (client) => {
		const sources = await client.query<
			Omit<ImportSourceStatus, "createdAt" | "jobs"> & { createdAt: Date }
		>(
			`select id, label, format, schema_version as "schemaVersion", source_user_id as "sourceUserId", input_binding as "inputBinding", created_at as "createdAt" from import_source where owner_user_id = $1 and ${standardImportSourceMappings("import_source.id")} order by created_at, id`,
			[ownerId],
		);
		if (!sources.rows.length) return [];
		const candidates = await client.query<{
			id: string;
			source_id: string;
			created_txid: string;
		}>(
			"select id, source_id, created_txid from import_job where owner_user_id=$1 and source_id=any($2::text[])",
			[ownerId, sources.rows.map((source) => source.id)],
		);
		const hidden = new Set<string>();
		for (const job of candidates.rows) {
			if (hidden.has(job.source_id)) continue;
			if (
				!(await isStandardImportJobVersion(
					pool,
					client,
					ownerId,
					job.id,
					job.created_txid,
				))
			)
				hidden.add(job.source_id);
		}
		const visible = sources.rows.filter((source) => !hidden.has(source.id));
		if (!visible.length) return [];
		const jobs = await client.query<StatusRow>(
			`select ${statusProjection} from import_job j join import_source s on s.id = j.source_id where j.owner_user_id = $1 and j.source_id=any($2::text[]) order by j.created_at, j.id`,
			[ownerId, visible.map((source) => source.id)],
		);
		return visible.map((source) => ({
			...source,
			createdAt: source.createdAt.toISOString(),
			jobs: jobs.rows.filter((job) => job.sourceId === source.id).map(status),
		}));
	});
}
export async function getImportPlanStatus(
	pool: Pool,
	ownerId: string,
	jobId: string,
): Promise<ImportPlanStatus | null> {
	return importTransaction(pool, ownerId, (client) =>
		findStatus(pool, client, ownerId, jobId),
	);
}
export async function discardImportSource(
	pool: Pool,
	ownerId: string,
	sourceId: string,
): Promise<boolean> {
	return importTransaction(pool, ownerId, async (client) => {
		const source = await client.query(
			`select id from import_source where id = $1 and owner_user_id = $2 and ${standardImportSource("import_source.id")}`,
			[sourceId, ownerId],
		);
		if (source.rowCount !== 1) return false;
		const retained = await client.query<{ mapped: boolean; active: boolean }>(
			`select exists(select 1 from import_source_map where source_id = $1) or exists(select 1 from import_workspace_map where source_id = $1) as mapped,
				exists(select 1 from import_run r join import_job j on j.id = r.job_id where j.source_id = $1 and r.state in ('pending', 'running')) as active`,
			[sourceId],
		);
		if (retained.rows[0]?.mapped) fail("import-source-retained");
		if (retained.rows[0]?.active) fail("import-run-incomplete");
		return (
			(
				await client.query(
					"delete from import_source where id = $1 and owner_user_id = $2 returning id",
					[sourceId, ownerId],
				)
			).rowCount === 1
		);
	});
}
export async function discardImportPlan(
	pool: Pool,
	ownerId: string,
	jobId: string,
): Promise<boolean> {
	return importTransaction(pool, ownerId, async (client) => {
		const job = await client.query<{ source_id: string }>(
			`select source_id from import_job where id = $1 and owner_user_id = $2 and ${standardImportJob("import_job")}`,
			[jobId, ownerId],
		);
		if (!job.rows[0]) return false;
		await client.query(
			"select id from import_source where id = $1 and owner_user_id = $2",
			[job.rows[0].source_id, ownerId],
		);
		const run = await client.query<{ state: string }>(
			"select state from import_run where job_id = $1 and owner_user_id = $2 for update",
			[jobId, ownerId],
		);
		if (run.rows[0] && ["pending", "running"].includes(run.rows[0].state))
			fail("import-run-incomplete");
		return (
			(
				await client.query(
					"delete from import_job where id = $1 and owner_user_id = $2 returning id",
					[jobId, ownerId],
				)
			).rowCount === 1
		);
	});
}
