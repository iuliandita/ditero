// Fill side of the outbox. Deliberately separate from worker.ts: the drain
// loop runs on every replica, while the enqueue callers are the leader-locked
// scheduler and (Task 14) request handlers, and neither should import the
// other's module to reach this.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as tables from "../../db/schema.ts";
import { hasPrivateMutationId, isPrivateId } from "../../domain/private-id.ts";
import {
	standardOutboxIds,
	standardOutboxScope,
} from "./delivery-authority.ts";
import { loadNativeTargets } from "./recipients.ts";

type Database = NodePgDatabase<typeof tables>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type ChannelKind = (typeof tables.outboxDeliveryKindEnum.enumValues)[number];

export type OutboxInsert = {
	reminderStateId: string | null;
	recipientUserId: string;
	channelKind: ChannelKind;
	payload: unknown;
	idempotencyKey: string;
	nextAttemptAt: Date;
	nativeRegistrationId?: string;
};

export type EnqueueOptions = {
	maxQueuedPerUser: number;
	// Dedupe for the refusal warning, one entry per user per caller-defined
	// window. Required: a caller that omitted it would get exactly the flood
	// this exists to prevent.
	refusedLogged: Set<string>;
};

export type EnqueueOutcome = "inserted" | "duplicate" | "refused";

// The most useful outcome of a row's native targets speaks for the row.
const OUTCOME_RANK: Record<EnqueueOutcome, number> = {
	duplicate: 0,
	refused: 1,
	inserted: 2,
};

// Bounds a runaway recurrence or an event storm per user rather than letting it
// fill the disk (design §6).
//
// The cap check and the insert are one statement, which counts each recipient's
// queue once however many rows they get, and leaves no round-trip for a
// concurrent enqueue to slip through -- Task 14 enqueues from request handlers,
// which are concurrent by construction. Note this narrows the race rather than
// closing it: under READ COMMITTED both statements still read the same snapshot,
// so simultaneous enqueues can overshoot by a few rows. That is acceptable for a
// disk-growth guard and would need a constraint or an advisory lock to make
// exact.
//
// Returns one outcome per row, in order. A native push row without a target
// becomes one row per live device.
export async function enqueueOutboxBatch(
	database: Database | Transaction,
	rows: OutboxInsert[],
	options: EnqueueOptions,
): Promise<EnqueueOutcome[]> {
	const outcomes = rows.map((): EnqueueOutcome => "duplicate");
	const untargeted = (row: OutboxInsert) =>
		row.channelKind === "nativepush" && !row.nativeRegistrationId;
	const eligible = rows.map(
		(row) =>
			!isPrivateId(row.reminderStateId) && !hasPrivateMutationId(row.payload),
	);
	const targets = await loadNativeTargets(database, [
		...new Set(
			rows
				.filter((row, i) => eligible[i] && untargeted(row))
				.map((row) => row.recipientUserId),
		),
	]);
	const inserts = rows.flatMap((row, source) =>
		!eligible[source]
			? []
			: untargeted(row)
				? (targets.get(row.recipientUserId) ?? []).map((target) => ({
						...row,
						source,
						nativeRegistrationId: target,
						idempotencyKey: `${row.idempotencyKey}:${target}`,
					}))
				: [{ ...row, source }],
	);
	if (inserts.length === 0) return outcomes;
	const input = inserts.map((row, ord) => ({
		ord,
		id: randomUUID(),
		reminder_state_id: row.reminderStateId,
		recipient_user_id: row.recipientUserId,
		channel_kind: row.channelKind,
		payload: row.payload,
		idempotency_key: row.idempotencyKey,
		next_attempt_at: row.nextAttemptAt.toISOString(),
		native_registration_id: row.nativeRegistrationId ?? null,
	}));
	// Key notices can be queued by a role that can read keys and workspaces.
	// Look up task ancestry only when this batch carries task references.
	const scope = input.some(
		({ payload }) =>
			payload !== null && typeof payload === "object" && "taskId" in payload,
	)
		? standardOutboxScope
		: standardOutboxIds;
	// `used` is the recipient's queue plus the new rows up to and including this
	// one. A row that is already queued takes no further room.
	const result = await database.execute<{
		ord: number;
		outcome: EnqueueOutcome;
	}>(sql`
		with input as materialized (
			select o.* from jsonb_to_recordset(${JSON.stringify(input)}::jsonb) as o(
				ord integer, id text, reminder_state_id text, recipient_user_id text,
				channel_kind outbox_delivery_kind, payload jsonb, idempotency_key text,
				next_attempt_at timestamptz, native_registration_id text
			)
			where ${scope}
		),
		cap as materialized (
			select recipient_user_id, count(*)::int as queued
			from notification_outbox o
			where recipient_user_id in (select recipient_user_id from input)
				and status in ('queued', 'sending')
				and ${scope}
			group by recipient_user_id
		),
		known as materialized (
			select i.*, not exists (
				select 1 from notification_outbox o
				where o.idempotency_key = i.idempotency_key
			) as fresh
			from input i
		),
		candidate as materialized (
			select k.*, coalesce(c.queued, 0) + count(*) filter (where k.fresh)
				over (partition by k.recipient_user_id order by k.ord) as used
			from known k left join cap c using (recipient_user_id)
		),
		ins as (
			insert into notification_outbox (
				id, reminder_state_id, recipient_user_id, channel_kind,
				payload, idempotency_key, status, next_attempt_at, native_registration_id
			)
			select id, reminder_state_id, recipient_user_id, channel_kind,
				payload, idempotency_key, 'queued', next_attempt_at, native_registration_id
			from candidate
			where fresh and used <= ${options.maxQueuedPerUser}
			order by ord
			on conflict do nothing
			returning id
		)
		select c.ord, case
			when ins.id is not null then 'inserted'
			when c.used >= ${options.maxQueuedPerUser} + c.fresh::int then 'refused'
			else 'duplicate'
		end as outcome
		from candidate c left join ins using (id)
		order by c.ord
	`);
	for (const { ord, outcome } of result.rows) {
		const { source, recipientUserId } = inserts[ord];
		if (OUTCOME_RANK[outcome] > OUTCOME_RANK[outcomes[source]])
			outcomes[source] = outcome;
		if (outcome === "refused" && !options.refusedLogged.has(recipientUserId)) {
			options.refusedLogged.add(recipientUserId);
			console.warn(
				`outbox: user ${recipientUserId} is at the queue cap (${options.maxQueuedPerUser}); refusing further notifications`,
			);
		}
	}
	return outcomes;
}

export async function enqueueOutbox(
	database: Database | Transaction,
	row: OutboxInsert,
	options: EnqueueOptions,
): Promise<EnqueueOutcome> {
	return (await enqueueOutboxBatch(database, [row], options))[0];
}
