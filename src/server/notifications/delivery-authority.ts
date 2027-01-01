import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as tables from "../../db/schema.ts";
import { standardIds } from "../../db/standard-ids.ts";
import type { ProviderResult } from "../../domain/notification-retry.ts";
import type { Transaction } from "./join-transaction.ts";
import type { OutboxRow } from "./worker.ts";

type Database = NodePgDatabase<typeof tables> | Transaction;

export const standardOutboxIds = sql.raw(
	standardIds(
		"o.id",
		"o.reminder_state_id",
		"o.payload->>'taskId'",
		"o.payload->>'workspaceId'",
		"o.payload->>'commentId'",
	),
);

// A retained notification can point to private work through an ordinary task ID.
// Keep the lookup correlated so a bounded claim can walk the due index in order.
export const standardOutboxScope = sql`${standardOutboxIds} and not exists (
		select 1 from task t
		where t.id=o.payload->>'taskId'
		and (
			not (${sql.raw(standardIds("t.id", "t.list_id", "t.parent_id"))})
			or exists (
				select 1 from list l where l.id=t.list_id
				and not (${sql.raw(standardIds("l.workspace_id", "l.folder_id"))})
				offset 0
			)
		)
		offset 0
	)`;

// Null while this worker still holds the claim it took. The row is retryable
// rather than failed otherwise: whoever holds it now decides its outcome, and
// the completion fence discards this one.
export async function claimRefusal(
	database: Database,
	row: OutboxRow,
): Promise<ProviderResult | null> {
	const { rows } = await database.execute(sql`
		select id from notification_outbox
		where id = ${row.id} and status = 'sending'
			and claimed_by = ${row.claimedBy} and attempts = ${row.attempts}`);
	return rows.length === 1
		? null
		: { ok: false, error: "dispatch: the claim on this row is gone" };
}

// The last question before a provider call: is the claim still held, and is the
// recipient still a member of the workspace the notice is about? Membership can
// end between the claim and the send. One statement, so nothing is held while
// the provider answers.
export async function deliveryRefusal(
	database: Database,
	row: OutboxRow,
): Promise<ProviderResult | null> {
	const { rows } = await database.execute<{ member: boolean }>(sql`
		select exists (
			select 1 from membership m join "user" u on u.id = m.user_id
			where m.user_id = o.recipient_user_id and u.deleted_at is null
				and ${sql.raw(standardIds("m.id", "m.workspace_id", "o.payload->>'workspaceId'", "o.payload->>'commentId'", "o.reminder_state_id"))}
				and m.workspace_id = case
					when o.payload->>'taskId' is null then o.payload->>'workspaceId'
					else (
						select l.workspace_id from task t join list l on l.id = t.list_id
						where t.id = o.payload->>'taskId'
						and ${sql.raw(standardIds("t.id", "t.list_id", "t.parent_id", "l.workspace_id", "l.folder_id"))})
				end
		) as member
		from notification_outbox o
		where o.id = ${row.id} and o.status = 'sending'
			and o.claimed_by = ${row.claimedBy} and o.attempts = ${row.attempts}`);
	if (!rows[0])
		return { ok: false, error: "dispatch: the claim on this row is gone" };
	return rows[0].member
		? null
		: {
				ok: false,
				policyRejected: true,
				recipientRetired: true,
				error: "dispatch: the recipient is no longer a member",
			};
}
