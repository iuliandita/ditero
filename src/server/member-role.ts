import type { Transaction } from "@rocicorp/zero";
import type { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import type { PoolClient } from "pg";
import { z } from "zod";
import { confirmationRefusal } from "../auth/factor-confirmation.ts";
import { CONTENT_LIMITS } from "../domain/content-limits.ts";
import { rejectPrivateMutationId } from "../domain/private-id.ts";
import { changeMembershipRole } from "../zero/membership-activation.ts";
import type { Schema, schema } from "../zero/schema.gen.ts";
import { withZeroUserContext } from "../zero/task-activation.ts";
import { withQueuedEvents } from "./notifications/events.ts";
import { retryMutations } from "./retry-mutations.ts";

const inputSchema = z.strictObject({
	id: z.string().max(CONTENT_LIMITS.id),
	role: z.enum(["owner", "admin"]),
});

// The rules are shared with the sync mutator, which reports them as messages.
function ruleStatus(error: unknown): number | null {
	if (!(error instanceof Error)) return null;
	if (error.message.startsWith("access denied")) return 403;
	if (error.message === "membership not found") return 404;
	return /^(cannot demote the last owner|personal workspace membership is fixed)$/.test(
		error.message,
	)
		? 409
		: null;
}

export async function raiseMemberRole(
	zdb: ReturnType<typeof zeroNodePg<typeof schema>>,
	input: unknown,
	callerId: string,
	spendProof: (client: PoolClient) => Promise<void>,
): Promise<Response> {
	const parsed = inputSchema.safeParse(input);
	if (!parsed.success) return new Response("Bad Request", { status: 400 });
	const change = parsed.data;
	try {
		rejectPrivateMutationId(change);
		await retryMutations(zdb).transaction(async (tx) => {
			const client = tx.dbTransaction.wrappedTransaction as PoolClient;
			await withQueuedEvents(client, () =>
				withZeroUserContext(tx as Transaction<Schema>, callerId, () =>
					changeMembershipRole(
						tx as Transaction<Schema>,
						callerId,
						change,
						() => spendProof(client),
					),
				),
			);
		});
		return Response.json(change);
	} catch (error) {
		const refusal = confirmationRefusal(error);
		if (refusal) return Response.json(refusal, { status: 403 });
		const status = ruleStatus(error);
		if (status === null) throw error;
		return new Response((error as Error).message, { status });
	}
}
