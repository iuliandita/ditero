import { Cron } from "croner";
import type { Pool, PoolClient } from "pg";
import {
	attachmentSweepConfig,
	DEFAULT_ATTACHMENT_RETENTION_MS,
	DEFAULT_ATTACHMENT_SWEEP_BATCH_SIZE,
	MAX_ATTACHMENT_SWEEP_BATCH_SIZE,
} from "../../config/attachment-sweep.ts";
import { standardIds } from "../../db/standard-ids.ts";
import { withLeaderLock } from "../notifications/scheduler.ts";
import { type BlobStore, storageErrorCode } from "../storage/blob-store.ts";
import { ATTACHMENT_PARENT_EXISTS_SQL, type AttachmentState } from "./state.ts";

type SweepRow = {
	id: string;
	state: AttachmentState;
	storageKey: string;
	thumbnailStorageKey: string | null;
	reservationExpiresAt: Date | null;
	deletedAt: Date | null;
};

export type AttachmentSweepOptions = {
	now?: Date;
	retentionMs?: number;
	batchSize?: number;
	onAfterBlobDelete?: (row: SweepRow) => void | Promise<void>;
	onError?: (error: unknown, row: SweepRow) => void;
};

export type AttachmentSweepSummary = {
	deleted: number;
	failed: number;
};

export const ATTACHMENT_SWEEP_LOCK_KEY = 918_277;
const FAILURE_BACKOFF_MS = 5 * 60_000;

function validateOptions(
	options: AttachmentSweepOptions,
): Required<Pick<AttachmentSweepOptions, "now" | "retentionMs" | "batchSize">> {
	const now = options.now ?? new Date();
	const retentionMs = options.retentionMs ?? DEFAULT_ATTACHMENT_RETENTION_MS;
	const batchSize = options.batchSize ?? DEFAULT_ATTACHMENT_SWEEP_BATCH_SIZE;
	if (Number.isNaN(now.getTime()))
		throw new Error("attachment sweep now is invalid");
	if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
		throw new Error(
			"attachment sweep retention must be a positive safe integer",
		);
	}
	if (
		!Number.isSafeInteger(batchSize) ||
		batchSize <= 0 ||
		batchSize > MAX_ATTACHMENT_SWEEP_BATCH_SIZE
	) {
		throw new Error(
			`attachment sweep batch size must be between 1 and ${MAX_ATTACHMENT_SWEEP_BATCH_SIZE}`,
		);
	}
	return { now, retentionMs, batchSize };
}

function eligible(row: SweepRow, now: Date, deletingBefore: Date): boolean {
	if (row.state === "deleting") {
		return row.deletedAt !== null && row.deletedAt <= deletingBefore;
	}
	return (
		(row.state === "reserved" ||
			row.state === "uploading" ||
			row.state === "aborted") &&
		row.reservationExpiresAt !== null &&
		row.reservationExpiresAt <= now
	);
}

function toSweepRow(row: {
	id: string;
	state: AttachmentState;
	storage_key: string;
	thumbnail_storage_key: string | null;
	reservation_expires_at: Date | null;
	deleted_at: Date | null;
}): SweepRow {
	return {
		id: row.id,
		state: row.state,
		storageKey: row.storage_key,
		thumbnailStorageKey: row.thumbnail_storage_key,
		reservationExpiresAt: row.reservation_expires_at,
		deletedAt: row.deleted_at,
	};
}

async function lockedRow(
	client: PoolClient,
	id: string,
): Promise<SweepRow | null> {
	const result = await client.query<{
		id: string;
		state: AttachmentState;
		storage_key: string;
		thumbnail_storage_key: string | null;
		reservation_expires_at: Date | null;
		deleted_at: Date | null;
	}>(
		`select id, state, storage_key, thumbnail_storage_key,
		 reservation_expires_at, deleted_at
		 from attachment where id = $1 and ${standardIds("id", "workspace_id", "parent_id")} for update`,
		[id],
	);
	return result.rows[0] ? toSweepRow(result.rows[0]) : null;
}

async function deleteBlobs(store: BlobStore, row: SweepRow): Promise<void> {
	await store.delete(row.storageKey);
	if (row.thumbnailStorageKey) await store.delete(row.thumbnailStorageKey);
}

const EMPTY_DELETED_PERSONAL_WORKSPACE = `w.kind = 'personal' and ${standardIds("w.id")}
	and exists (select 1 from "user" u where u.id = w.owner_id and u.deleted_at is not null)
	and not exists (select 1 from attachment a where a.workspace_id = w.id)
	and not exists (select 1 from membership m where m.workspace_id = w.id)`;

async function pruneDeletedWorkspaces(db: Pool | PoolClient): Promise<void> {
	const candidates = await db.query<{ id: string; owner_id: string }>(
		`select w.id, w.owner_id from workspace w
		 where ${EMPTY_DELETED_PERSONAL_WORKSPACE} order by w.id`,
	);
	for (const workspace of candidates.rows) {
		try {
			await db.query(
				`delete from workspace where id = (
				 select w.id from workspace w where w.id = $1
				 and ${EMPTY_DELETED_PERSONAL_WORKSPACE} for update skip locked
				)`,
				[workspace.id],
			);
		} catch (error) {
			console.error("attachments: failed to remove deleted owner's workspace", {
				workspaceId: workspace.id,
				ownerId: workspace.owner_id,
				code: storageErrorCode(error),
			});
		}
	}
}

export async function attachmentSweep(
	pool: Pool,
	store: BlobStore,
	options: AttachmentSweepOptions = {},
	lockClient?: PoolClient,
): Promise<AttachmentSweepSummary> {
	const { now, retentionMs, batchSize } = validateOptions(options);
	const deletingBefore = new Date(now.getTime() - retentionMs);
	if (Number.isNaN(deletingBefore.getTime())) {
		throw new Error("attachment sweep retention produces an invalid cutoff");
	}
	const candidates = await (lockClient ?? pool).query<{ id: string }>(
		`select id from attachment a
		 where ${standardIds("a.id", "a.workspace_id", "a.parent_id")} and (gc_retry_at is null or gc_retry_at <= $2) and ((state = any($1::attachment_state[])
		        and reservation_expires_at <= $2)
		    or (state = 'deleting' and deleted_at <= $3)
		    or (state = 'committed' and not (${ATTACHMENT_PARENT_EXISTS_SQL})))
		 order by gc_retry_at nulls first, id limit $4`,
		[["reserved", "uploading", "aborted"], now, deletingBefore, batchSize],
	);
	const summary: AttachmentSweepSummary = { deleted: 0, failed: 0 };

	try {
		for (const candidate of candidates.rows) {
			const client = lockClient ?? (await pool.connect());
			try {
				await client.query("begin");
				const row = await lockedRow(client, candidate.id);
				if (row?.state === "committed") {
					await client.query(
						`update attachment a set state='deleting', deleted_at=$2
					 where a.id=$1 and a.state='committed'
					 and not (${ATTACHMENT_PARENT_EXISTS_SQL})`,
						[row.id, now],
					);
					await client.query("commit");
					continue;
				}
				if (!row || !eligible(row, now, deletingBefore)) {
					await client.query("commit");
					continue;
				}

				try {
					await deleteBlobs(store, row);
				} catch (error) {
					await client.query(
						"update attachment set gc_retry_at=$2 where id=$1",
						[row.id, new Date(now.getTime() + FAILURE_BACKOFF_MS)],
					);
					await client.query("commit");
					summary.failed++;
					(
						options.onError ??
						((failure) =>
							console.error(
								`attachments: failed to delete blob for ${row.id}:`,
								{ code: storageErrorCode(failure) },
							))
					)(error, row);
					continue;
				}

				await options.onAfterBlobDelete?.(row);
				await client.query("delete from attachment where id = $1", [row.id]);
				await client.query("commit");
				summary.deleted++;
			} catch (error) {
				await client.query("rollback").catch(() => undefined);
				throw error;
			} finally {
				if (!lockClient) client.release();
			}
		}
		// A failed workspace delete cannot roll back a row whose blob is gone.
		await pruneDeletedWorkspaces(lockClient ?? pool);
	} finally {
		const deferred = await (lockClient ?? pool)
			.query<{ count: number }>(
				`select count(*)::int as count from attachment where gc_retry_at > $1 and ${standardIds("id", "workspace_id", "parent_id")}`,
				[now],
			)
			.catch((error: unknown) => {
				console.error("attachments: sweep summary unavailable", {
					code: storageErrorCode(error),
				});
				return null;
			});
		console.info("attachments: garbage-collection sweep", {
			...summary,
			candidates: candidates.rows.length,
			deferred: deferred?.rows[0]?.count ?? null,
			failureBackoffMs: FAILURE_BACKOFF_MS,
		});
	}
	return summary;
}

export async function runAttachmentSweepLeader(
	pool: Pool,
	store: BlobStore,
	options: AttachmentSweepOptions = {},
): Promise<AttachmentSweepSummary | null> {
	return await withLeaderLock(pool, ATTACHMENT_SWEEP_LOCK_KEY, (client) =>
		attachmentSweep(pool, store, options, client),
	);
}

export function startAttachmentSweep(
	pool: Pool,
	store: BlobStore,
	env: NodeJS.ProcessEnv = process.env,
): Cron {
	const config = attachmentSweepConfig(env);
	const seconds = Math.max(1, Math.round(config.intervalMs / 1000));
	return new Cron(
		"* * * * * *",
		{
			interval: seconds,
			protect: () =>
				console.warn(
					"attachments: previous garbage-collection sweep still running, skipping",
				),
		},
		async () => {
			try {
				await runAttachmentSweepLeader(pool, store, config);
			} catch (error) {
				console.error("attachments: garbage-collection sweep failed:", error);
			}
		},
	);
}
