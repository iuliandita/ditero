import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
	APIError,
	addOAuthServerContext,
	createAuthEndpoint,
	createAuthMiddleware,
	getAuthoritativeSessionFromCtx,
	isAPIError,
	sensitiveSessionMiddleware,
} from "better-auth/api";
import { parseSetCookieHeader } from "better-auth/cookies";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.ts";
import { session as sessions, verification } from "../db/schema.ts";
import { type FactorAction, factorActions } from "../domain/factor-action.ts";
import { rateLimitKey, UNKNOWN_CLIENT_IP } from "../server/client-ip.ts";
import { takeRateToken } from "../server/notifications/capability.ts";
import {
	type AuthSession,
	bindCredentialWrite,
	bindTwoFactorChange,
	credentialWritePaths,
	lockLiveSession,
	secondFactorGrantIdentifier,
	secondFactorPaths,
} from "./credential-write.ts";
import { PASSWORD_MAX_LENGTH } from "./password-policy.ts";
import { samlLinkIntent } from "./saml.ts";

const PROOF_TTL_MS = 5 * 60_000;
const actionPaths = {
	"add-passkey": "/passkey",
	"remove-passkey": "/passkey/delete-passkey",
	"link-social": "/link-social",
	"link-sso": "/sign-in/sso",
	"unlink-provider": "/unlink-account",
} satisfies Record<FactorAction, string>;
const guardedActions = new Map<string, FactorAction>([
	["/passkey/generate-register-options", "add-passkey"],
	["/passkey/verify-registration", "add-passkey"],
	["/passkey/delete-passkey", "remove-passkey"],
	["/link-social", "link-social"],
	["/unlink-account", "unlink-provider"],
]);
const TWO_FACTOR_MANAGEMENT_PATHS = new Set([
	"/two-factor/enable",
	"/two-factor/disable",
	"/two-factor/get-totp-uri",
	"/two-factor/generate-backup-codes",
]);
const SIGN_IN_PATHS = new Set([
	"/sign-in/email",
	"/sign-in/social",
	"/callback/:id",
	"/oauth2/callback/:providerId",
	"/passkey/verify-authentication",
	"/sso/saml2/sp/acs/:providerId",
]);
const REVOKE_PATHS = new Set([
	"/revoke-session",
	"/revoke-sessions",
	"/revoke-other-sessions",
]);

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];
type Proof = { identifier: string; value: string; expiresAt: Date };
const reservedProofs = new WeakMap<
	object,
	{ identifier: string; value: string; reservation: string }
>();

const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");

async function reservePasswordCheck(
	{ id, userId }: AuthSession,
	peer?: string,
) {
	const limits = [
		{ key: `auth:session-password-check:${id}`, capacity: 3, seconds: 180 },
		{ key: `auth:password-check:${userId}`, capacity: 5, seconds: 60 },
	];
	if (peer !== undefined)
		limits.push({
			key: `auth:confirm-password-peer:${userId}:${hash(rateLimitKey(peer))}`,
			capacity: 5,
			seconds: 300,
		});
	await db.transaction(async (tx) => {
		for (const { key, capacity, seconds } of limits) {
			if (!(await takeRateToken(tx, key, capacity, 1 / seconds)))
				throw new APIError(
					"TOO_MANY_REQUESTS",
					{
						code: "TOO_MANY_REQUESTS",
						message: "Too many attempts. Try again later.",
					},
					{ "retry-after": String(seconds) },
				);
		}
	});
	return async () => {
		// Refund one reserved attempt, preserving the caps, clocks and failed guesses.
		await db.transaction(async (tx) => {
			for (const { key, capacity } of limits)
				await tx.execute(sql`
					update rate_bucket set tokens = least(${capacity}, tokens + 1) where key = ${key}
				`);
		});
	};
}

const passwordRefunds = new AsyncLocalStorage<Array<() => Promise<void>>>();

export async function withDeferredPasswordRefunds<T>(
	operation: () => Promise<T>,
) {
	const pending: Array<() => Promise<void>> = [];
	try {
		return await passwordRefunds.run(pending, operation);
	} finally {
		// The password was checked even if the credential change rolled back.
		// Refund after the transaction releases its database connection.
		for (const refund of pending) await refund();
	}
}

export async function limitPasswordChecks(
	ctx: HookContext,
	session: AuthSession,
) {
	const refund = await reservePasswordCheck(session);
	const verify = ctx.context.password.verify;
	let refunded = false;
	return {
		context: {
			password: {
				verify: async (input: Parameters<typeof verify>[0]) => {
					const valid = await verify(input);
					if (valid && !refunded) {
						refunded = true;
						const pending = passwordRefunds.getStore();
						if (pending) pending.push(refund);
						else await refund();
					}
					return valid;
				},
			},
		},
	};
}

function proofIdentifier(
	sessionId: string,
	action: FactorAction | "sign-in",
	password?: string | null,
) {
	// Every stored password has its own random salt, so the salt names this
	// version of it and a later password change ends the proof.
	const salt = password?.split(":", 1)[0];
	if (password && !/^[0-9a-f]{32}$/.test(salt ?? ""))
		throw new Error("Unexpected password hash format");
	return `ditero-factor-confirmation:${sessionId}:${action}:${salt ?? "sign-in"}`;
}

function factorCookie(
	ctx: Pick<HookContext, "context">,
	action: FactorAction | "sign-in",
) {
	return ctx.context.createAuthCookie(`ditero_factor_${action}`, {
		sameSite: "strict",
		httpOnly: true,
		path: `/api/auth${action === "sign-in" ? "" : actionPaths[action]}`,
		maxAge: PROOF_TTL_MS / 1000,
	});
}

async function writeProof(
	ctx: Pick<HookContext, "context" | "setCookie">,
	session: AuthSession,
	action: FactorAction | "sign-in",
	password: string | null | undefined,
	expiresAt: Date,
	passwordSignIn = false,
) {
	const identifier = proofIdentifier(session.id, action, password);
	const secret = randomBytes(32).toString("base64url");
	const proof = {
		value: `${session.userId}:${hash(secret)}${passwordSignIn ? ":password" : ""}`,
		expiresAt,
	};
	await db
		.insert(verification)
		.values({ id: identifier, identifier, ...proof })
		.onConflictDoUpdate({ target: verification.id, set: proof });
	const cookie = factorCookie(ctx, action);
	ctx.setCookie(cookie.name, secret, {
		...cookie.attributes,
		maxAge: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)),
	});
}

function readProof(identifier: string) {
	return db.query.verification.findFirst({
		columns: { value: true, expiresAt: true },
		where: eq(verification.id, identifier),
	});
}

async function browserProof(
	ctx: Pick<HookContext, "context" | "getCookie">,
	session: AuthSession,
	action: FactorAction | "sign-in",
	password?: string | null,
): Promise<Proof | null> {
	const cookie = ctx.getCookie(factorCookie(ctx, action).name);
	if (!cookie || !/^[\w-]{43}$/.test(cookie)) return null;
	const identifier = proofIdentifier(session.id, action, password);
	const proof = await readProof(identifier);
	if (!proof || proof.expiresAt.getTime() <= Date.now()) return null;
	const expected = `${session.userId}:${hash(cookie)}`;
	if (
		proof.value !== expected &&
		!(action === "sign-in" && proof.value === `${expected}:password`)
	)
		return null;
	return { identifier, ...proof };
}

function primaryPasswordMarker(cookie: string) {
	return `ditero-password-primary:${hash(cookie)}`;
}

async function recordSignIn(ctx: HookContext): Promise<void> {
	if (samlLinkIntent.getStore()) return;
	const signedIn = ctx.context.newSession;
	const secondFactor = secondFactorPaths.has(ctx.path ?? "");
	const passwordPath = ctx.path === "/sign-in/email";
	const challenge = ctx.context.createAuthCookie("two_factor").name;
	if (!signedIn) {
		if (!passwordPath) return;
		// Better Auth deletes the provisional session when a second factor is
		// required. Record the primary method against the issued challenge.
		const issued = parseSetCookieHeader(
			ctx.context.responseHeaders?.get("set-cookie") ?? "",
		).get(challenge);
		if (issued?.value && issued["max-age"])
			await ctx.context.internalAdapter.createVerificationValue({
				identifier: primaryPasswordMarker(issued.value),
				value: "password",
				expiresAt: new Date(Date.now() + issued["max-age"] * 1000),
			});
		return;
	}
	// A TOTP enrollment may also replace a session. It is not a sign-in.
	if (secondFactor && ctx.context.session) return;
	const pending = secondFactor ? ctx.getCookie(challenge) : null;
	const passwordSignIn =
		passwordPath ||
		Boolean(
			pending &&
				(await ctx.context.internalAdapter.consumeVerificationValue(
					primaryPasswordMarker(pending),
				)),
		);
	await writeProof(
		ctx,
		signedIn.session,
		"sign-in",
		undefined,
		new Date(signedIn.session.createdAt.getTime() + PROOF_TTL_MS),
		passwordSignIn,
	);
}

function confirmationRequired(hasPassword: boolean): APIError {
	return new APIError(
		"FORBIDDEN",
		hasPassword
			? {
					code: "PASSWORD_CONFIRMATION_REQUIRED",
					message: "Confirm your current password",
				}
			: {
					code: "SESSION_NOT_FRESH",
					message: "Sign in again to confirm this change",
				},
	);
}

async function liveSession(ctx: HookContext) {
	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (!session)
		throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
	return session;
}

export async function requireFactorConfirmation(
	ctx: HookContext,
	action: FactorAction,
	spend = true,
): Promise<AuthSession> {
	const { session, user } = await liveSession(ctx);
	const adapter = ctx.context.internalAdapter;
	const password = (await adapter.findCredentialAccount(user.id))?.password;
	if (!password && !(await browserProof(ctx, session, "sign-in")))
		throw confirmationRequired(false);
	const unavailable = () =>
		password
			? confirmationRequired(true)
			: new APIError("FORBIDDEN", {
					code: "SIGN_IN_CONFIRMATION_REQUIRED",
					message: "Confirm this action using your recent sign-in",
				});
	const proof = await browserProof(ctx, session, action, password);
	if (!proof) throw unavailable();
	if (!spend) return session;

	// Each newly confirmed action gets its own reservation.
	const { identifier, value, expiresAt } = proof;
	const reservation = `${identifier}:in-use:${value}`;
	const [reserved] = await db
		.insert(verification)
		.values({
			id: reservation,
			identifier: reservation,
			value: user.id,
			expiresAt,
		})
		.onConflictDoNothing({ target: verification.id })
		.returning({ id: verification.id });
	if (!reserved) throw unavailable();
	const current = await readProof(identifier);
	if (current?.value !== value || current.expiresAt.getTime() <= Date.now()) {
		await db.delete(verification).where(eq(verification.id, reservation));
		throw unavailable();
	}
	reservedProofs.set(ctx.request ?? ctx.context, {
		identifier,
		value,
		reservation,
	});
	return session;
}

async function finishProof(ctx: HookContext): Promise<void> {
	const key = ctx.request ?? ctx.context;
	const proof = reservedProofs.get(key);
	if (!proof) return;
	reservedProofs.delete(key);
	const result = ctx.context.returned;
	if (result && !isAPIError(result))
		await db
			.delete(verification)
			.where(
				and(
					eq(verification.id, proof.identifier),
					eq(verification.value, proof.value),
				),
			);
	await db.delete(verification).where(eq(verification.id, proof.reservation));
}

async function revokeSessions(ctx: HookContext) {
	const { session, user } = await liveSession(ctx);
	const proof = await browserProof(ctx, session, "sign-in");
	const credential = await ctx.context.internalAdapter.findCredentialAccount(
		user.id,
	);
	if (!proof || (credential?.password && !proof.value.endsWith(":password")))
		throw new APIError("FORBIDDEN", {
			code: "SESSION_REVOCATION_REAUTH_REQUIRED",
			message: "Sign in again to sign out other sessions",
		});

	const token = ctx.body?.token;
	if (ctx.path === "/revoke-session" && typeof token !== "string")
		throw new APIError("BAD_REQUEST", { code: "INVALID_BODY" });
	await db.transaction(async (tx) => {
		if (!(await lockLiveSession(tx, session)))
			throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
		const owner = eq(sessions.userId, user.id);
		const path = ctx.path;
		await tx
			.delete(sessions)
			.where(
				path === "/revoke-session"
					? and(owner, eq(sessions.token, token))
					: path === "/revoke-other-sessions"
						? and(owner, ne(sessions.id, session.id))
						: owner,
			);
	});
	return ctx.json({ status: true });
}

export function factorConfirmation() {
	return {
		id: "ditero-factor-confirmation",
		endpoints: {
			confirmSignInFactor: createAuthEndpoint(
				"/confirm-sign-in-factor",
				{
					method: "POST",
					body: z.object({
						action: z.enum(factorActions),
						password: z.string().max(PASSWORD_MAX_LENGTH).optional(),
					}),
					use: [sensitiveSessionMiddleware],
				},
				async (ctx) => {
					const { session, user } = ctx.context.session;
					const { action, password } = ctx.body;
					const credential =
						await ctx.context.internalAdapter.findCredentialAccount(user.id);
					let expiresAt: Date;
					if (credential?.password) {
						if (password === undefined) throw confirmationRequired(true);
						const refund = await reservePasswordCheck(
							session,
							ctx.headers?.get("x-ditero-client-ip") ?? UNKNOWN_CLIENT_IP,
						);
						if (
							!(await ctx.context.password.verify({
								hash: credential.password,
								password,
							}))
						)
							throw new APIError("BAD_REQUEST", {
								code: "INVALID_PASSWORD",
								message: "Invalid password",
							});
						await refund();
						expiresAt = new Date(Date.now() + PROOF_TTL_MS);
					} else {
						const proof = await browserProof(ctx, session, "sign-in");
						if (!proof) throw confirmationRequired(false);
						expiresAt = proof.expiresAt;
					}
					await writeProof(
						ctx,
						session,
						action,
						credential?.password,
						expiresAt,
					);
					ctx.setHeader("cache-control", "no-store");
					return ctx.json({ status: true });
				},
			),
		},
		hooks: {
			before: [
				{
					matcher: ({ path = "" }) => guardedActions.has(path),
					handler: createAuthMiddleware(async (ctx) => {
						const path = ctx.path ?? "";
						const action = guardedActions.get(path);
						if (!action) return;
						const session = await requireFactorConfirmation(
							ctx,
							action,
							credentialWritePaths.has(path),
						);
						if (credentialWritePaths.has(path))
							bindCredentialWrite(session, path);
						if (path === "/link-social")
							await addOAuthServerContext({ diteroLinkSessionId: session.id });
					}),
				},
				{
					matcher: ({ path = "" }) => TWO_FACTOR_MANAGEMENT_PATHS.has(path),
					handler: createAuthMiddleware(async (ctx) => {
						const { session, user } = await liveSession(ctx);
						bindTwoFactorChange(session);
						const password = (
							await ctx.context.internalAdapter.findCredentialAccount(user.id)
						)?.password;
						if (password)
							return ctx.body?.password
								? { context: await limitPasswordChecks(ctx, session) }
								: undefined;
						if (!(await browserProof(ctx, session, "sign-in")))
							throw confirmationRequired(false);
					}),
				},
				{
					matcher: ({ path = "" }) => secondFactorPaths.has(path),
					handler: createAuthMiddleware(async (ctx) => {
						const current = await getAuthoritativeSessionFromCtx(ctx);
						const cookie = ctx.context.createAuthCookie("two_factor").name;
						const pending = ctx.getCookie(cookie);
						if (!current) {
							const grant =
								pending &&
								(await db.query.verification.findFirst({
									columns: { id: true },
									where: and(
										eq(
											verification.identifier,
											secondFactorGrantIdentifier(pending),
										),
										sql`${verification.expiresAt} > (statement_timestamp() at time zone 'UTC')`,
									),
								}));
							if (!grant)
								throw new APIError("UNAUTHORIZED", {
									code: "INVALID_TWO_FACTOR_COOKIE",
								});
						}
						bindTwoFactorChange(current?.session, pending ?? undefined);
					}),
				},
				{
					matcher: ({ path = "" }) => REVOKE_PATHS.has(path),
					handler: createAuthMiddleware(revokeSessions),
				},
			],
			after: [
				{
					matcher: ({ path = "" }) =>
						path === "/sign-in/sso" || credentialWritePaths.has(path),
					handler: createAuthMiddleware(finishProof),
				},
				{
					matcher: ({ path = "" }) =>
						SIGN_IN_PATHS.has(path) || secondFactorPaths.has(path),
					handler: createAuthMiddleware(recordSignIn),
				},
			],
		},
	} satisfies BetterAuthPlugin;
}
