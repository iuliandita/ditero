import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as tables from "../../db/schema.ts";
import { takeRateToken } from "./capability.ts";

type Database = NodePgDatabase<typeof tables>;

// Shared by verification and scheduled mail, across replicas and address changes.
export const EMAIL_SEND_CAPACITY = 20;
export const EMAIL_SEND_REFILL_PER_SEC = 1 / 60;

export function emailBudgetKey(userId: string): string {
	return `notification-email:${userId}`;
}

export class EmailBudgetExhausted extends Error {}

// Commit the reservation before preparing or sending mail so competing sends
// cannot spend it. Refund failures without holding a connection across SMTP.
export async function withEmailBudget<T extends { ok: boolean }>(
	database: Database,
	userId: string,
	send: () => Promise<T>,
): Promise<T> {
	const key = emailBudgetKey(userId);
	const reserved = await takeRateToken(
		database,
		key,
		EMAIL_SEND_CAPACITY,
		EMAIL_SEND_REFILL_PER_SEC,
	);
	if (!reserved)
		throw new EmailBudgetExhausted("notification mail budget exhausted");
	let accepted = false;
	try {
		const result = await send();
		accepted = result.ok;
		return result;
	} finally {
		if (!accepted) {
			try {
				await database.execute(sql`
					update rate_bucket set tokens = least(${EMAIL_SEND_CAPACITY}, tokens + 1)
					where key = ${key}
				`);
			} catch {
				console.error("notifications: failed to refund an email send token");
			}
		}
	}
}
