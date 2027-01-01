import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie, parseSetCookieHeader } from "better-auth/cookies";
import { twoFactor } from "better-auth/plugins";
import {
	lockLiveSession,
	secondFactorGrantIdentifier,
	twoFactorChangeSession,
} from "./credential-write.ts";
import { withDeferredPasswordRefunds } from "./factor-confirmation.ts";
import { requireAuthTransaction } from "./password-reset.ts";

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

const scrubSessionCookies = createAuthMiddleware(async (context) => {
	deleteSessionCookie(context);
});

function withTwoFactorChange<T extends (input: never) => Promise<unknown>>(
	endpoint: T,
): T {
	return Object.assign(async (input: Parameters<T>[0]) => {
		const session = twoFactorChangeSession();
		if (!session) return endpoint(input);
		const { context } = input as Pick<HookContext, "context">;
		return withDeferredPasswordRefunds(() =>
			runWithTransaction(context.adapter, async () => {
				const adapter = await getCurrentAdapter(context.adapter);
				if (!(await lockLiveSession(requireAuthTransaction(adapter), session)))
					throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
				return endpoint({
					...(input as object),
					context: { ...context, adapter },
				} as Parameters<T>[0]);
			}),
		);
	}, endpoint) as T;
}

export function signInTwoFactor() {
	const plugin = twoFactor({
		issuer: "Ditero",
		allowPasswordless: true,
		accountLockout: {
			enabled: true,
			maxFailedAttempts: 5,
			durationSeconds: 15 * 60,
		},
	});
	plugin.endpoints.enableTwoFactor = withTwoFactorChange(
		plugin.endpoints.enableTwoFactor,
	);
	plugin.endpoints.disableTwoFactor = withTwoFactorChange(
		plugin.endpoints.disableTwoFactor,
	);
	plugin.endpoints.verifyTOTP = withTwoFactorChange(
		plugin.endpoints.verifyTOTP,
	);
	const challenge = plugin.hooks.after[0];
	const handler = challenge.handler;
	challenge.handler = Object.assign(
		async (context: HookContext) => {
			const headers = new Headers(context.headers ?? context.request?.headers);
			const trusted = context.context.createAuthCookie("trust_device").name;
			// A remembered device must not bypass the enrolled local factor.
			headers.set(
				"cookie",
				(headers.get("cookie") ?? "")
					.split(";")
					.filter((cookie) => cookie.trim().split("=", 1)[0] !== trusted)
					.join(";"),
			);
			const input = { ...context, headers };
			const signIn = context.context.newSession;
			if (!signIn?.user.twoFactorEnabled) return handler(input);
			try {
				return await runWithTransaction(context.context.adapter, async () => {
					const adapter = await getCurrentAdapter(context.context.adapter);
					if (
						!(await lockLiveSession(
							requireAuthTransaction(adapter),
							signIn.session,
						))
					)
						throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
					const challengeInput = {
						...input,
						context: { ...context.context, adapter },
					};
					const result = await handler({
						...challengeInput,
						returnHeaders: true,
					});
					if (
						!result ||
						!("headers" in result) ||
						!(result.headers instanceof Headers)
					)
						throw new Error("Missing two-factor challenge headers");
					const cookie = context.context.createAuthCookie("two_factor").name;
					const issued = parseSetCookieHeader(
						result.headers.get("set-cookie") ?? "",
					).get(cookie);
					if (!issued?.value || !issued["max-age"])
						throw new Error("Missing two-factor challenge cookie");
					// Password reset can revoke this grant even after Better Auth
					// has consumed its own challenge and is about to mint a session.
					await context.context.internalAdapter.createVerificationValue({
						identifier: secondFactorGrantIdentifier(issued.value),
						value: signIn.user.id,
						expiresAt: new Date(Date.now() + issued["max-age"] * 1000),
					});
					return result;
				});
			} catch (error) {
				await scrubSessionCookies(input);
				// The first-factor sign-in committed before the challenge transaction.
				await context.context.internalAdapter.deleteSession(
					signIn.session.token,
				);
				throw error;
			} finally {
				context.context.setNewSession(null);
			}
		},
		{ options: handler.options },
	) as typeof handler;
	const federated = (path = "") =>
		path.startsWith("/callback/") ||
		path.startsWith("/oauth2/callback/") ||
		path.startsWith("/sso/callback") ||
		path.startsWith("/sso/saml2/sp/acs/") ||
		path === "/sign-in/social" ||
		path === "/passkey/verify-authentication";
	const passwordMatcher = challenge.matcher;
	challenge.matcher = (context) =>
		passwordMatcher(context) || federated(context.path);
	// Retain the plugin's session deletion, challenge storage and attempt limits.
	plugin.hooks.after.push({
		matcher: (context) => federated(context.path),
		handler: createAuthMiddleware(async (context) => {
			const returned = context.context.returned as
				| { twoFactorRedirect?: boolean }
				| undefined;
			if (!returned?.twoFactorRedirect) return undefined;
			const location = context.context.responseHeaders?.get("location");
			if (!location) return undefined;
			const origin = new URL(context.context.baseURL).origin;
			const destination = new URL(location, origin);
			const page = new URL("/two-factor", origin);
			// Extra trusted auth origins must not become browser return destinations.
			if (
				destination.origin === origin &&
				destination.pathname !== page.pathname
			)
				page.searchParams.set(
					"callbackURL",
					destination.pathname + destination.search + destination.hash,
				);
			throw context.redirect(page.href);
		}),
	});
	return plugin;
}
