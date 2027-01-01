import type { FactorAction } from "../../domain/factor-action.ts";
import { authClient } from "./auth-client.ts";

export function confirmSignInFactor(action: FactorAction, password?: string) {
	return authClient.$fetch<{ status: boolean }>("/confirm-sign-in-factor", {
		method: "POST",
		body: { action, password },
	});
}

export async function withRecentSignIn<T extends { error?: unknown }>(
	action: FactorAction,
	run: () => Promise<T>,
): Promise<T> {
	const result = await run();
	const error = result.error;
	if (
		!error ||
		typeof error !== "object" ||
		!("code" in error) ||
		error.code !== "SIGN_IN_CONFIRMATION_REQUIRED"
	)
		return result;
	const confirmed = await confirmSignInFactor(action);
	if (confirmed.data?.status === true && !confirmed.error) return run();
	return { ...result, error: confirmed.error ?? error };
}
