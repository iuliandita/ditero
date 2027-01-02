import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { APIError, getOAuthState } from "better-auth/api";
import { sql } from "drizzle-orm";
import type { db } from "../db/client.ts";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type AuthSession = { id: string; userId: string };

export const credentialWritePaths = new Map([
	["/passkey/verify-registration", "passkey"],
	["/passkey/delete-passkey", "passkey"],
	["/link-social", "account"],
	["/unlink-account", "account"],
]);

export const secondFactorPaths = new Set([
	"/two-factor/verify-totp",
	"/two-factor/verify-backup-code",
]);
export const twoFactorChangePaths = new Set([
	"/two-factor/enable",
	"/two-factor/disable",
	...secondFactorPaths,
]);

type WriteScope = {
	path: string;
	baseURL: string;
	model?: string;
	oauthCallback: boolean;
	federated: boolean;
	session?: AuthSession;
	passwordHash?: string;
	passkeyId?: string;
	account?: { id: string; userId: string };
	secondFactorGrant?: string;
};
const writes = new AsyncLocalStorage<WriteScope>();
const nativeExchange = new AsyncLocalStorage<string>();

export function withNativeExchangeSession<T>(
	userId: string,
	mint: () => Promise<T>,
): Promise<T> {
	return nativeExchange.run(userId, mint);
}

export function withCredentialWriteScope(
	request: Request,
	baseURL: string,
	handle: (request: Request) => Promise<Response>,
): Promise<Response> {
	const path = new URL(request.url).pathname
		.replace(/^\/api\/auth/, "")
		.replace(/\/+$/, "");
	const model = credentialWritePaths.get(path);
	const oauthCallback =
		path.startsWith("/callback/") || path.startsWith("/oauth2/callback/");
	const federated =
		oauthCallback ||
		path.startsWith("/sso/saml2/sp/acs/") ||
		path === "/sign-in/social";
	if (
		model ||
		federated ||
		twoFactorChangePaths.has(path) ||
		path === "/sign-in/email" ||
		path === "/passkey/verify-authentication"
	)
		return writes.run(
			{
				path,
				baseURL,
				model: oauthCallback ? "account" : model,
				oauthCallback,
				federated,
			},
			() => handle(request),
		);
	return handle(request);
}

export function bindCredentialWrite(session: AuthSession, path: string): void {
	const scope = writes.getStore();
	if (
		!scope ||
		scope.oauthCallback ||
		scope.model !== credentialWritePaths.get(path)
	)
		throw new APIError("FORBIDDEN", { code: "SESSION_REQUIRED" });
	scope.session = session;
}

export function bindVerifiedPassword(hash: string) {
	const scope = writes.getStore();
	if (scope?.path === "/sign-in/email") scope.passwordHash = hash;
}

export function bindSignInPasskey(id: unknown) {
	const scope = writes.getStore();
	if (
		scope?.path === "/passkey/verify-authentication" &&
		typeof id === "string"
	)
		scope.passkeyId = id;
}

export function secondFactorGrantIdentifier(cookie: string) {
	return `ditero-2fa-grant:${createHash("sha256").update(cookie).digest("hex")}`;
}

export function bindTwoFactorChange(
	session: AuthSession | undefined,
	cookie?: string,
) {
	const scope = writes.getStore();
	if (!scope || !twoFactorChangePaths.has(scope.path)) return;
	scope.session = session;
	if (cookie && secondFactorPaths.has(scope.path))
		scope.secondFactorGrant = secondFactorGrantIdentifier(cookie);
}

export function twoFactorChangeSession() {
	const scope = writes.getStore();
	return scope && twoFactorChangePaths.has(scope.path)
		? scope.session
		: undefined;
}

export function rememberSignInAccount(
	property: PropertyKey,
	model: string,
	result: unknown,
) {
	const scope = writes.getStore();
	if (!scope?.federated || model !== "account") return;
	const account =
		property === "create"
			? result
			: property === "findMany" &&
					Array.isArray(result) &&
					result.length === 1 &&
					result[0]?.user
				? result[0]
				: undefined;
	if (
		account &&
		typeof account === "object" &&
		"id" in account &&
		typeof account.id === "string" &&
		"userId" in account &&
		typeof account.userId === "string"
	)
		scope.account = { id: account.id, userId: account.userId };
}

// Password reset, credential writes and session revocation acquire these locks
// in the same order. Keep the session locked through the dependent write.
export async function lockAuthUser(tx: Transaction, userId: string) {
	const owner = await tx.execute(sql`
		select id from "user" where id = ${userId} and deleted_at is null for no key update
	`);
	return owner.rowCount === 1;
}

export async function lockLiveSession(tx: Transaction, session: AuthSession) {
	if (!(await lockAuthUser(tx, session.userId))) return false;
	return liveSessionLocked(tx, session);
}

// The caller must already hold the user row lock.
export async function liveSessionLocked(
	tx: Pick<Transaction, "execute">,
	session: AuthSession,
) {
	const live = await tx.execute(sql`
		select id from session where id = ${session.id}
			and user_id = ${session.userId}
			and expires_at > (statement_timestamp() at time zone 'UTC') for share
	`);
	return live.rowCount === 1;
}

function sessionRequired() {
	return new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
}

type AuthorizeWrite = (tx: Transaction) => Promise<void>;

async function linkedAccountExists(
	tx: Transaction,
	userId: string,
	id?: string,
) {
	const result = await tx.execute(sql`
		select id from account where user_id = ${userId} and id = ${id ?? null}
			and provider_id <> 'credential'
	`);
	return result.rowCount === 1;
}

async function authorizeSessionCreation(
	tx: Transaction,
	scope: WriteScope,
	userId: string,
) {
	if (!(await lockAuthUser(tx, userId))) throw sessionRequired();
	if (scope.path === "/sign-in/email") {
		const credential = await tx.execute<{ password: string | null }>(sql`
			select password from account where user_id = ${userId} and provider_id = 'credential'
				and account_id = ${userId}
		`);
		if (
			scope.passwordHash &&
			credential.rows[0]?.password === scope.passwordHash
		)
			return;
		throw new APIError("UNAUTHORIZED", { code: "INVALID_EMAIL_OR_PASSWORD" });
	}
	if (scope.path === "/passkey/verify-authentication") {
		const credential = await tx.execute(sql`
			select id from passkey where user_id = ${userId} and credential_id = ${scope.passkeyId ?? null}
		`);
		if (credential.rowCount === 1) return;
	} else if (scope.federated) {
		if (await linkedAccountExists(tx, userId, scope.account?.id)) return;
	} else if (twoFactorChangePaths.has(scope.path)) {
		if (scope.session?.userId === userId) {
			if (await liveSessionLocked(tx, scope.session)) return;
			throw sessionRequired();
		}
		if (!secondFactorPaths.has(scope.path)) throw sessionRequired();
		const grant = await tx.execute(sql`
			delete from verification where identifier = ${scope.secondFactorGrant ?? null}
				and value = ${userId} and expires_at > (statement_timestamp() at time zone 'UTC')
		`);
		if (grant.rowCount === 1) return;
		throw new APIError("UNAUTHORIZED", { code: "INVALID_TWO_FACTOR_COOKIE" });
	}
	throw sessionRequired();
}

export async function credentialWriteAuthorization(
	property: PropertyKey,
	input: { model: string; data?: Record<string, unknown> },
): Promise<AuthorizeWrite | undefined> {
	const scope = writes.getStore();
	if (input.model === "session" && property === "create") {
		const userId = input.data?.userId;
		if (typeof userId !== "string") throw sessionRequired();
		if (!scope) {
			// NativeGrantStore rechecks its approving session before exposing the token.
			if (nativeExchange.getStore() === userId) return undefined;
			throw sessionRequired();
		}
		if (
			scope.path === "/passkey/verify-registration" &&
			scope.session?.userId === userId
		) {
			const { session } = scope;
			return async (tx) => {
				if (!(await lockLiveSession(tx, session))) throw sessionRequired();
			};
		}
		return (tx) => authorizeSessionCreation(tx, scope, userId);
	}
	if (!scope) return undefined;
	if (
		scope.oauthCallback &&
		input.model === "account" &&
		["create", "update"].includes(String(property))
	) {
		const state = await getOAuthState();
		if (state?.link) {
			const id = state.serverContext?.diteroLinkSessionId;
			const userId = state.link.userId;
			const expired = () => {
				const url = new URL(
					state.errorURL || "/settings/security",
					scope.baseURL,
				);
				url.searchParams.set("error", "SESSION_EXPIRED");
				return new APIError("FOUND", undefined, { location: url.href });
			};
			if (
				typeof id !== "string" ||
				(property === "create" && input.data?.userId !== userId)
			)
				throw expired();
			return async (tx) => {
				if (!(await lockLiveSession(tx, { id, userId }))) throw expired();
			};
		}
	}
	if (scope.federated && input.model === "account" && property === "update") {
		const account = scope.account;
		if (!account) throw sessionRequired();
		// SAML refreshes the account and opens the session in one transaction.
		// Take the user lock before the refresh can lock the account row.
		return async (tx) => {
			if (
				!(await lockAuthUser(tx, account.userId)) ||
				!(await linkedAccountExists(tx, account.userId, account.id))
			)
				throw sessionRequired();
		};
	}
	if (
		scope.oauthCallback ||
		scope.model !== input.model ||
		!["create", "update", "delete"].includes(String(property))
	)
		return undefined;
	const { session } = scope;
	if (
		!session ||
		(property === "create" && input.data?.userId !== session.userId)
	)
		throw new APIError("FORBIDDEN", { code: "SESSION_REQUIRED" });
	return async (tx) => {
		if (!(await lockLiveSession(tx, session))) throw sessionRequired();
	};
}
