import { setTimeout as sleep } from "node:timers/promises";
import type { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import type { schema } from "../zero/schema.gen.ts";

type Provider = Pick<
	ReturnType<typeof zeroNodePg<typeof schema>>,
	"transaction"
>;

const RETRY_DELAYS_MS = [50, 200, 500];

// Serialization failure, deadlock, lock timeout, too many connections, server
// shutdown, crash and startup, and lost connections. Protocol violations
// (08P01) and canceled statements (57014) can repeat forever, so they stay out.
const TRANSIENT_CODE =
	/^(40001|40P01|55P03|53300|57P0[123]|0800[013467]|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE)$/;
// pg reports these without a code.
const TRANSIENT_MESSAGE =
	/^(Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error)/;

export function isTransientDatabaseError(error: unknown): boolean {
	for (
		let current = error, depth = 0;
		current instanceof Error && depth < 5;
		current = current.cause, depth++
	) {
		if (
			"code" in current &&
			typeof current.code === "string" &&
			TRANSIENT_CODE.test(current.code)
		)
			return true;
		if (TRANSIENT_MESSAGE.test(current.message)) return true;
	}
	return false;
}

/** The parts of a database error that never quote a submitted value. */
export function databaseFailure(error: unknown): {
	code: string;
	constraint?: string;
} {
	for (
		let current = error, depth = 0;
		current instanceof Error && depth < 5;
		current = current.cause, depth++
	)
		if ("code" in current && typeof current.code === "string")
			return {
				code: current.code,
				...("constraint" in current && typeof current.constraint === "string"
					? { constraint: current.constraint }
					: {}),
			};
	return { code: "unknown" };
}

// Zero records any failed mutation as refused, and the client then drops the
// edit. This reruns one that hit a temporary database error. If it keeps
// failing, it also fails the transaction that would record the refusal, so the
// push fails as a whole and the client sends the edit again. Use one per push.
export function retryMutations(
	provider: Provider,
	delays: readonly number[] = RETRY_DELAYS_MS,
): Provider {
	let gaveUp: { mutation: string; error: unknown } | undefined;
	return {
		async transaction(callback, input) {
			const mutation = `${input?.clientID}:${input?.mutationID}`;
			if (gaveUp?.mutation === mutation) throw gaveUp.error;
			for (let attempt = 0; ; attempt++) {
				try {
					return await provider.transaction(callback, input);
				} catch (error) {
					if (!isTransientDatabaseError(error)) throw error;
					if (attempt === delays.length) {
						gaveUp = { mutation, error };
						throw error;
					}
					// Jitter, so two mutations that deadlocked do not meet again.
					await sleep(delays[attempt] * (0.5 + Math.random()));
				}
			}
		},
	};
}
