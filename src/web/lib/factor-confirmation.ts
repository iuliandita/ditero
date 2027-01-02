import type { FactorAction } from "../../domain/factor-action.ts";
import { m } from "../../paraglide/messages.js";
import { authClient } from "./auth-client.ts";
import { authErrorMessage } from "./auth-messages.ts";

export function confirmSignInFactor(
	action: FactorAction,
	password?: string,
	grantId?: string,
) {
	return authClient.$fetch<{ status: boolean }>("/confirm-sign-in-factor", {
		method: "POST",
		body: { action, password, grantId },
	});
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string"
		? error.code
		: undefined;
}

export const passwordRequired = (error: unknown) =>
	errorCode(error) === "PASSWORD_CONFIRMATION_REQUIRED";

export const signInRequired = (error: unknown) =>
	errorCode(error) === "SESSION_NOT_FRESH";

/** Text for a refused confirmation, or null when the error is something else. */
export function confirmationMessage(error: unknown): string | null {
	const code = errorCode(error);
	if (signInRequired(error) || code === "SIGN_IN_CONFIRMATION_REQUIRED")
		return authErrorMessage({ code }, m.auth_error_session_not_fresh);
	return typeof error === "object" &&
		error !== null &&
		"status" in error &&
		error.status === 429
		? m.security_confirm_factor_rate_limit()
		: null;
}

/** The body of a 403 from an app route, which carries the refusal code. */
export async function confirmationRefusal(response: Response) {
	if (response.status !== 403) return undefined;
	// The caller still reads the text of any other 403.
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => undefined);
	return errorCode(body) ? body : undefined;
}

/** Turns a request that throws its error into the result shape used below. */
export function settle<T>(request: Promise<T>) {
	return request.then(
		(data) => ({ data, error: undefined }),
		(error: unknown) => ({ data: undefined, error }),
	);
}

export async function withRecentSignIn<T extends { error?: unknown }>(
	action: FactorAction,
	run: () => Promise<T>,
	grantId?: string,
	// Stops before the next request. One that was already sent is left alone.
	signal?: AbortSignal,
): Promise<T> {
	const result = await run();
	const error = result.error;
	if (signal?.aborted || errorCode(error) !== "SIGN_IN_CONFIRMATION_REQUIRED")
		return result;
	const confirmed = await confirmSignInFactor(action, undefined, grantId);
	if (signal?.aborted) return result;
	if (confirmed.data?.status === true && !confirmed.error) return run();
	return { ...result, error: confirmed.error ?? error };
}
