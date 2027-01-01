// Outbox drain loop. Runs on EVERY replica with no leader lock: the claim is
// mediated by FOR UPDATE SKIP LOCKED, and a dead claimer is recovered by the
// lease reclaim rather than by a lock timeout. Sending itself is injected
// (SendFn) so Task 12 owns the adapters and this module owns only the
// at-least-once bookkeeping.
import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type CrashHook, crashHook } from "../../config/test-crash.ts";
import type { WorkerTiming } from "../../config/worker.ts";
import {
	replicaId as resolveReplicaId,
	workerTiming,
} from "../../config/worker.ts";
import * as tables from "../../db/schema.ts";
import { redactUrlsIn } from "../../domain/notification-channel.ts";
import type {
	ChannelErrorCode,
	ProviderResult,
	RetryDecision,
} from "../../domain/notification-retry.ts";
import {
	channelErrorCode,
	classifyRetry,
	MAX_ATTEMPTS,
} from "../../domain/notification-retry.ts";
import { hasPrivateMutationId, isPrivateId } from "../../domain/private-id.ts";
import { pruneAckCapabilities, pruneRateBuckets } from "./capability.ts";
import { standardOutboxScope } from "./delivery-authority.ts";

type Database = NodePgDatabase<typeof tables>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type ChannelKind = (typeof tables.outboxDeliveryKindEnum.enumValues)[number];

// Written by the reclaim path, which has no ProviderResult to classify: the
// worker never heard back at all. Distinct from "transport" (we tried and the
// network answered) so an operator can tell a hung provider from a refused one.
export const LEASE_EXPIRED = "lease-expired";

export type OutboxRow = {
	id: string;
	reminderStateId: string | null;
	recipientUserId: string;
	channelKind: ChannelKind;
	nativeRegistrationId?: string | null;
	payload: unknown;
	attempts: number;
	// With `attempts`, names this claim: a reclaim changes one or the other.
	claimedBy: string;
};

// The seam Task 12 fills. Shaped by what classifyRetry consumes: a send
// reports a ProviderResult and nothing else, so the worker never learns
// anything channel-specific.
//
// The signal is aborted when the worker stops waiting for this send, so an
// adapter must pass it to fetch: without it a hung endpoint leaks a socket and
// its buffers per timed-out send, per replica, per hanging channel. It is on
// the signature from the start because widening it later means touching every
// adapter Task 12 writes against this type.
export type SendFn = (
	row: OutboxRow,
	signal: AbortSignal,
) => Promise<ProviderResult>;

export type WorkerSummary = {
	reclaimed: number;
	abandoned: number;
	pruned: number;
	// Expired or consumed ack_capability rows. Task 12 mints a fresh capability
	// per attempt, so nothing else bounds that table's growth.
	prunedCapabilities: number;
	// Idle rate_bucket rows. The ack route is unauthenticated, so this is the
	// only bound on a table any anonymous caller can grow.
	prunedRateBuckets: number;
	claimed: number;
	sent: number;
	failed: number;
	retried: number;
	fenced: number;
	// Rows whose outcome could not be recorded at all. Without this a database
	// outage reports an all-zero summary plus a console line.
	errored: number;
};

export type WorkerOptions = {
	send: SendFn;
	// Required, not defaulted: resolving config inside the tick moves a
	// misconfiguration from boot into the tick's try/catch, where it is a log
	// line every second instead of a failed start.
	timing: WorkerTiming;
	// Required for the same reason the fence exists: a per-call fallback would
	// mint a fresh id every tick, and a caller whose claim and completion span
	// two ticks could never fence its own writes.
	replicaId: string;
	// Prune is comparatively expensive and is not needed every tick; startWorker
	// runs it on a coarse cadence.
	prune?: boolean;
	// Process-suicide seam for the durability rig. Absent -- not a no-op closure
	// -- unless the process booted under NODE_ENV=test with
	// DITERO_TEST_CRASH_POINT set (config/test-crash).
	crash?: CrashHook;
};

const ERROR_MAX_LENGTH = 300;

// Redact BEFORE truncating (C15): truncation can cut a URL mid-token so the
// redaction pattern no longer matches, persisting a partial webhook or bot
// token into delivery_attempt.error, which surfaces in the operator view.
function sanitizeError(message: string): string {
	const redacted = redactUrlsIn(message);
	return redacted.length > ERROR_MAX_LENGTH
		? redacted.slice(0, ERROR_MAX_LENGTH)
		: redacted;
}

function interval(ms: number) {
	return sql`make_interval(secs => ${ms / 1000})`;
}

// The row locks are taken in the subplan before the outer update evaluates, so
// two workers never claim the same row; `, id` is only a deterministic
// tiebreak. One statement, therefore its own transaction.
/**
 * `as materialized` is load-bearing, and the shape it replaces was wrong.
 *
 * `where id in (select ... limit N for update skip locked)` does NOT bound the
 * claim. Postgres is free to plan it as a nested-loop semi join with the
 * subquery on the inner side, and then it RESCANS that subquery once per outer
 * row -- each rescan taking a fresh N rows past the ones it already locked. A
 * claim of 5 against ten queued rows returned all ten. Which plan it picks
 * depends on the table's statistics, so the bug is invisible on a small table
 * and appears when the outbox has grown, which is exactly when a worker
 * claiming without bound does the most damage: the batch is the unit the
 * bounded-concurrency drain and the lease timeout are both sized against.
 */
/**
 * Exported so a test can EXPLAIN exactly the statement that ships. Asserting
 * the plan is the only honest guard here: whether the broken shape actually
 * over-claims depends on which join the planner picks, so a behavioural test
 * passes on the days the planner is kind.
 */
export function claimBatchSql(limit: number, replicaId: string) {
	// "is true" keeps the lookup on the primary key. With statistics from an idle
	// queue the planner prefers the status index, which reads every queued row
	// for each candidate.
	const lockCandidate = sql`
		cross join lateral (
			select o.id from notification_outbox o
			where o.id = candidate.id and (o.status = 'queued') is true
				and o.next_attempt_at <= now() and ${standardOutboxScope}
			for update skip locked
		) eligible`;
	// Sort the first candidates with the due index before checking their scope.
	// A tied timestamp can require a sort, but never a lookup for the whole tie.
	// Continue past that first group only when locks or the scope left room.
	return sql`
		with candidates as materialized (
			select id, next_attempt_at from notification_outbox
			where status = 'queued' and next_attempt_at <= now()
			order by next_attempt_at, id
			limit ${limit}
		), first_claims as materialized (
			select eligible.id from candidates candidate ${lockCandidate}
		), claimed as materialized (
			select id from first_claims
			union all
			(
			select eligible.id from (
				select id, next_attempt_at from notification_outbox
				where status = 'queued' and next_attempt_at <= now()
					and (next_attempt_at, id) > (
						select next_attempt_at, id from candidates
						order by next_attempt_at desc, id desc limit 1
					)
				order by next_attempt_at, id
			) candidate ${lockCandidate}
			order by candidate.next_attempt_at, candidate.id
			limit greatest(${limit} - (select count(*) from first_claims), 0)
			)
		)
		update notification_outbox o
		set status = 'sending', claimed_at = now(), claimed_by = ${replicaId}
		from claimed c
		where o.id = c.id
		returning o.id, o.reminder_state_id, o.recipient_user_id, o.channel_kind,
		          o.payload, o.attempts, o.native_registration_id, o.claimed_by
	`;
}

export async function claimBatch(
	database: Database | Transaction,
	limit: number,
	replicaId: string,
): Promise<OutboxRow[]> {
	const { rows } = await database.execute<{
		id: string;
		reminder_state_id: string | null;
		recipient_user_id: string;
		channel_kind: ChannelKind;
		native_registration_id: string | null;
		payload: unknown;
		attempts: number;
		claimed_by: string;
	}>(claimBatchSql(limit, replicaId));
	return rows.map((row) => ({
		id: row.id,
		reminderStateId: row.reminder_state_id,
		recipientUserId: row.recipient_user_id,
		channelKind: row.channel_kind,
		nativeRegistrationId: row.native_registration_id,
		payload: row.payload,
		attempts: row.attempts,
		claimedBy: row.claimed_by,
	}));
}

// The increment is load-bearing (C12): without it, a provider that reliably
// hangs past the lease loops claim -> hang -> reclaim forever, classifyRetry is
// never reached, MAX_ATTEMPTS never applies, and the user is notified once per
// lease interval from a single row.
//
// One data-modifying CTE so the bump and its delivery_attempt row commit
// together: a row that hangs all the way to `abandoned` would otherwise end
// with attempts = MAX_ATTEMPTS and no attempt history at all, leaving the table
// that answers "why did my reminder never arrive" empty in precisely the case
// that most needs answering.
export async function reclaimExpired(
	database: Database,
	leaseMs: number,
	batchSize: number,
): Promise<{ reclaimed: number; abandoned: number }> {
	const { rows } = await database.execute<{ status: string }>(sql`
		with expired as (
			select o.id from notification_outbox o
			where status = 'sending' and claimed_at < now() - ${interval(leaseMs)} and ${standardOutboxScope}
			for update skip locked
			limit ${batchSize}
		),
		bumped as (
			update notification_outbox o
			set status = (case when o.attempts + 1 >= ${MAX_ATTEMPTS} then 'abandoned' else 'queued' end)::outbox_status,
				attempts = o.attempts + 1,
				-- Mirrors the backoff ladder in domain/notification-retry.ts
				-- (1s doubling, capped at 300s, plus up to 25% jitter).
				-- Reclaimed rows would otherwise keep next_attempt_at in the
				-- past and be re-claimable in the same tick with no backoff at
				-- all; without the jitter a mass reclaim gives every row an
				-- identical next_attempt_at and they all come due together.
				next_attempt_at = now() + make_interval(secs =>
					least(power(2, o.attempts)::double precision, 300) * (1 + random() * 0.25)),
				claimed_at = null,
				claimed_by = null
			from expired e
			where o.id = e.id
			returning o.id, o.status, o.attempts
		),
		logged as (
			insert into delivery_attempt (id, outbox_id, attempt_no, provider_status, retry_class, error)
			select gen_random_uuid()::text, b.id, b.attempts, null, ${LEASE_EXPIRED},
				'lease expired before the worker reported a result'
			from bumped b
		)
		select status from bumped
	`);
	const abandoned = rows.filter((row) => row.status === "abandoned").length;
	return { reclaimed: rows.length - abandoned, abandoned };
}

// `failed` belongs here (C14): the permanent-failure branch writes it, and a
// misconfigured channel returning 401 forever is the one genuinely unbounded
// growth case this prune exists to bound. delivery_attempt cascades.
//
// Batched: an unbounded DELETE on the first tick after a busy retention window
// takes the whole backlog in one statement while every other replica blocks on
// its row locks, and each of them delays its own claim behind it. At defaults
// (1000 rows every 60th 1s tick) one replica drains ~1000 rows/minute, so
// ~1.4M/day -- the sizing target if a deployment ever outgrows it.
//
// Keys on created_at rather than on when the row went terminal, which assumes
// rows do not sit queued for a meaningful fraction of the retention window. At
// 30 days against a ~33-minute retry ladder that holds comfortably; if the
// retention window is ever configured near the ladder's span, a long-queued row
// could be pruned in the tick it is sent, taking its attempt history with it.
export async function pruneTerminal(
	database: Database,
	retentionMs: number,
	batchSize: number,
): Promise<number> {
	const { rowCount } = await database.execute(sql`
		delete from notification_outbox
		where ctid in (
			select o.ctid from notification_outbox o
			where status in ('sent', 'abandoned', 'failed')
				and created_at < now() - ${interval(retentionMs)}
				and ${standardOutboxScope}
			limit ${batchSize}
		)
	`);
	return rowCount ?? 0;
}

// Channel health rides the completion transaction so a client never sees an
// outbox row go terminal while the channel still reads healthy (or vice versa).
// The clear is guarded on a non-null code: without the guard every successful
// send writes the row, and each write is a Zero replication event fanned out to
// that user's clients for no state change at all.
async function recordChannelHealth(
	tx: Transaction,
	row: OutboxRow,
	decision: RetryDecision,
	status: number | undefined,
	errorCode: ChannelErrorCode | undefined,
): Promise<void> {
	if (row.channelKind === "nativepush") return;
	const owner = and(
		eq(tables.notificationChannel.userId, row.recipientUserId),
		eq(tables.notificationChannel.kind, row.channelKind),
	);
	if (decision.kind === "done") {
		await tx
			.update(tables.notificationChannel)
			.set({ lastErrorAt: null, lastErrorCode: null, updatedAt: new Date() })
			.where(and(owner, isNotNull(tables.notificationChannel.lastErrorCode)));
		return;
	}
	const code = channelErrorCode(decision, status, errorCode);
	if (!code) return;
	await tx
		.update(tables.notificationChannel)
		.set({
			lastErrorAt: new Date(),
			lastErrorCode: code,
			updatedAt: new Date(),
		})
		.where(owner);
}

// `applied: false` means the row was reclaimed while this worker was sending.
// The fence is what stops a late completion from overwriting `sent` with
// `failed`, resurrecting a terminal row for a third delivery, or clobbering
// `attempts` so the MAX_ATTEMPTS bound stops applying (C11).
export async function completeDelivery(
	database: Database,
	row: OutboxRow,
	result: ProviderResult,
	replicaId: string,
): Promise<{ applied: boolean; decision: RetryDecision }> {
	const attemptNo = row.attempts + 1;
	const decision = classifyRetry(result, attemptNo, Math.random());
	if (
		isPrivateId(row.id) ||
		isPrivateId(row.reminderStateId) ||
		hasPrivateMutationId(row.payload)
	)
		return { applied: false, decision };
	const status =
		decision.kind === "done"
			? "sent"
			: decision.kind === "permanent"
				? "failed"
				: "queued";
	const nextAttemptAt =
		decision.kind === "retry" || decision.kind === "defer"
			? sql`now() + ${interval(decision.delayMs)}`
			: sql`next_attempt_at`;

	return await database.transaction(async (tx) => {
		const { rowCount } = await tx.execute(sql`
			update notification_outbox o
			set status = ${status}::outbox_status,
				attempts = ${decision.kind === "defer" ? row.attempts : attemptNo},
				next_attempt_at = ${nextAttemptAt},
				claimed_at = null,
				claimed_by = null
			where id = ${row.id} and claimed_by = ${replicaId} and status = 'sending'
				and ${standardOutboxScope}
		`);
		if (!rowCount) {
			console.warn(
				`worker: outbox row ${row.id} was reclaimed while ${replicaId} was sending; discarding the result`,
			);
			return { applied: false, decision };
		}
		if (decision.kind !== "defer")
			await tx.insert(tables.deliveryAttempt).values({
				id: randomUUID(),
				outboxId: row.id,
				attemptNo,
				providerStatus: result.status ?? null,
				retryClass: decision.retryClass,
				error: result.ok ? null : sanitizeError(result.error),
			});
		if (result.ok || !result.recipientRetired)
			await recordChannelHealth(
				tx,
				row,
				decision,
				result.status,
				result.ok ? undefined : result.errorCode,
			);
		return { applied: true, decision };
	});
}

// The module that owns the lease owns the timeout. An adapter that never
// settles would otherwise block the tick forever, and croner's `protect` then
// suppresses every subsequent tick: that replica silently stops claiming,
// reclaiming and pruning off a single bad row. Freeing the worker slot is what
// the batch wall-clock bound depends on; aborting the signal is what stops the
// abandoned request from holding its socket open behind us.
async function sendWithDeadline(
	send: SendFn,
	row: OutboxRow,
	deadlineMs: number,
): Promise<ProviderResult> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			send(row, controller.signal),
			new Promise<ProviderResult>((resolve) => {
				timer = setTimeout(
					() => resolve({ ok: false, error: "adapter deadline exceeded" }),
					deadlineMs,
				);
			}),
		]);
	} catch (error) {
		// A throwing adapter is a transport failure, not a reason to strand the
		// row in `sending` until its lease expires.
		return { ok: false, error: String(error) };
	} finally {
		clearTimeout(timer);
		// Safe on the success path too: the adapter has already read everything
		// it needed to build its ProviderResult by the time it resolves.
		controller.abort();
	}
}

// Bounded concurrency, not a serial drain: all rows in a batch share one
// claimed_at, so a serial loop gives the last row an effective deadline of
// batchSize * adapterDeadlineMs and pushes it past the lease. See the
// cross-field check in config/worker.ts.
async function dispatchBatch(
	rows: OutboxRow[],
	concurrency: number,
	run: (row: OutboxRow) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const lanes = Array.from(
		{ length: Math.min(concurrency, rows.length) },
		async () => {
			while (cursor < rows.length) {
				const row = rows[cursor++];
				try {
					await run(row);
				} catch (error) {
					// `run` handles its own failures; this only keeps one unforeseen
					// rejection from tearing down Promise.all with sibling lanes
					// still in flight and their later rejections unhandled.
					console.error(`worker: lane failed on row ${row.id}:`, error);
				}
			}
		},
	);
	await Promise.all(lanes);
}

// What a row is about, for the rig's row-scoped crash points (#186): the task
// AND the notification kind, because one task's reminder and its overdue notice
// are separate rows in the same batch carrying the same taskId. Only evaluated
// when a hook is armed -- `crash?.(...)` does not evaluate its arguments when
// the hook is absent, which is every production send.
function crashSubject(row: OutboxRow): string | null {
	const payload = row.payload;
	if (payload === null || typeof payload !== "object") return null;
	const { kind, taskId } = payload as { kind?: unknown; taskId?: unknown };
	if (typeof kind !== "string" || typeof taskId !== "string") return null;
	return `${kind}:${taskId}`;
}

export async function workerTick(
	database: Database,
	options: WorkerOptions,
): Promise<WorkerSummary> {
	const { timing, replicaId } = options;
	const reclaim = await reclaimExpired(
		database,
		timing.leaseMs,
		timing.batchSize,
	);
	const skipPrune = options.prune === false;
	const pruned = skipPrune
		? 0
		: await pruneTerminal(database, timing.retentionMs, timing.pruneBatchSize);
	const prunedCapabilities = skipPrune
		? 0
		: await pruneAckCapabilities(database, timing.pruneBatchSize);
	let prunedRateBuckets = 0;
	if (!skipPrune) {
		// Email rotation can produce more than one batch between prune ticks.
		let pruned: number;
		do {
			pruned = await pruneRateBuckets(database, timing.pruneBatchSize);
			prunedRateBuckets += pruned;
		} while (pruned === timing.pruneBatchSize);
	}
	const claimed = await claimBatch(database, timing.batchSize, replicaId);
	// Claimed and committed, nothing dispatched: the shape the lease reclaim has
	// to recover.
	if (claimed.length > 0) options.crash?.("mid-claim");

	const summary: WorkerSummary = {
		...reclaim,
		pruned,
		prunedCapabilities,
		prunedRateBuckets,
		claimed: claimed.length,
		sent: 0,
		failed: 0,
		retried: 0,
		fenced: 0,
		errored: 0,
	};

	await dispatchBatch(claimed, timing.sendConcurrency, async (row) => {
		options.crash?.("before-send", crashSubject(row));
		const result = await sendWithDeadline(
			options.send,
			row,
			timing.adapterDeadlineMs,
		);
		// The provider has accepted; the local commit has not happened. This
		// window is sub-millisecond and is exactly where at-least-once stops
		// being exactly-once.
		//
		// Gated on the result (#186). sendWithDeadline also returns for a send
		// that failed or blew the deadline, and nothing reached the provider
		// then, so crashing there simulates a window that does not exist -- and
		// it strands the rig with a claimed row and nothing on the wire, a state
		// no retry of the crash can repair because every retry re-runs the same
		// one-shot send.
		if (result.ok) options.crash?.("after-send", crashSubject(row));
		let outcome: Awaited<ReturnType<typeof completeDelivery>>;
		try {
			outcome = await completeDelivery(database, row, result, replicaId);
		} catch (error) {
			// The row stays `sending` with claimed_by intact, so the lease
			// reclaim recovers it rather than it being lost here.
			summary.errored++;
			console.error(`worker: recording outbox row ${row.id} failed:`, error);
			return;
		}
		if (!outcome.applied) summary.fenced++;
		else if (outcome.decision.kind === "done") summary.sent++;
		else if (
			outcome.decision.kind === "retry" ||
			outcome.decision.kind === "defer"
		)
			summary.retried++;
		else summary.failed++;
	});
	return summary;
}

export function startWorker(
	database: Database,
	send: SendFn,
	env: NodeJS.ProcessEnv = process.env,
	// Accepted so a caller that already resolved the timing (to build the send
	// fn's deadline) does not parse the environment a second time.
	timing: WorkerTiming = workerTiming(env),
): Cron {
	const replicaId = resolveReplicaId(env);
	const crash = crashHook(env);
	let tick = 0;
	return new Cron(
		"* * * * * *",
		{
			interval: Math.max(1, Math.round(timing.tickMs / 1000)),
			protect: () =>
				console.warn("worker: previous tick still running, skipping"),
		},
		async () => {
			try {
				await workerTick(database, {
					send,
					timing,
					replicaId,
					prune: tick++ % timing.pruneCadenceTicks === 0,
					crash,
				});
			} catch (error) {
				console.error("worker: tick failed:", error);
			}
		},
	);
}
