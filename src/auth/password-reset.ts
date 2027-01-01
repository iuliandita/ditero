import { AsyncLocalStorage } from "node:async_hooks";
import { APIError } from "better-auth";
import type { drizzleAdapter } from "better-auth/adapters/drizzle";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema.ts";
import {
	credentialWriteAuthorization,
	lockLiveSession,
	rememberSignInAccount,
} from "./credential-write.ts";

type AdapterFactory = ReturnType<typeof drizzleAdapter>;
type Database = Pick<NodePgDatabase<typeof schema>, "transaction" | "execute">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export const RESET_PATH = "/api/auth/reset-password";
export const CHANGE_PATH = "/api/auth/change-password";
export const RESET_CALLBACK_PATH = "/reset-password";

export type ResetRevocation = {
	accessTokens: number;
	calendarFeeds: number;
	passkeys: number;
	linkedAccounts: number;
};

type PasswordUpdateState =
	| { kind: "reset"; userId?: string; revoked?: ResetRevocation }
	| {
			kind: "change";
			session?: { id: string; userId: string };
			completed?: true;
	  };
const passwordUpdate = new AsyncLocalStorage<PasswordUpdateState>();
const authTransactions = new WeakMap<object, Transaction>();

export function requireAuthTransaction(adapter: object): Transaction {
	const tx = authTransactions.get(adapter);
	if (!tx) throw new Error("Missing auth database transaction");
	return tx;
}

// Better Auth builds the mailed link from whatever redirectTo the requesting
// client sent. Pin it to the web page: a native client's redirect target does
// not open in the browser the mail is read in.
export function resetLinkWithWebCallback(rawUrl: string): string {
	const url = new URL(rawUrl);
	url.searchParams.set("callbackURL", RESET_CALLBACK_PATH);
	return url.href;
}

async function revokePendingProofs(
	tx: Pick<Transaction, "execute">,
	userId: string,
): Promise<void> {
	// Verification values mix plain user IDs, OTP counters and JSON payloads.
	// Remove challenge dependents before their parent IDs disappear.
	await tx.execute(sql`
		with owned as materialized (
			select v.identifier from verification v cross join "user" u
			where u.id = ${userId} and (
				v.value = u.id
				or v.identifier in (
					'2fa-otp-' || u.id,
					'sign-in-otp-' || u.email,
					'email-verification-otp-' || u.email,
					'forget-password-otp-' || u.email
				)
				or lower((case when pg_input_is_valid(v.value, 'jsonb') then v.value::jsonb end) ->> 'email') = lower(u.email)
				or (case when pg_input_is_valid(v.value, 'jsonb') then v.value::jsonb end) #>> '{userData,id}' = u.id
				or (case when pg_input_is_valid(v.value, 'jsonb') then v.value::jsonb end) #>> '{link,userId}' = u.id
				or (v.identifier like 'ditero-factor-confirmation:%' and starts_with(v.value, u.id || ':'))
			)
		)
		delete from verification where identifier in (select identifier from owned)
			or identifier in (select '2fa-attempts-' || identifier from owned)
			or identifier in (select '2fa-otp-' || identifier from owned)
	`);
}

async function revokePasswordCredentials(
	tx: Pick<Transaction, "execute">,
	userId: string,
	kind: PasswordUpdateState["kind"],
): Promise<ResetRevocation> {
	// Token and feed rows are row-level secured by the acting user. Creating
	// either locks the user row too, so one that commits first is revoked here.
	await tx.execute(sql`select set_config('ditero.user_id', ${userId}, true)`);
	await revokePendingProofs(tx, userId);
	if (kind === "reset")
		// Redeeming the emailed reset link proves control of the mailbox.
		await tx.execute(
			sql`update "user" set email_verified = true, updated_at = statement_timestamp() where id = ${userId}`,
		);
	const accessTokens = await tx.execute(
		sql`update personal_access_token set revoked_at = statement_timestamp() where user_id = ${userId} and revoked_at is null`,
	);
	const calendarFeeds = await tx.execute(
		sql`update calendar_feed set revoked_at = statement_timestamp() where user_id = ${userId} and revoked_at is null`,
	);
	const passkeys =
		kind === "reset"
			? await tx.execute(sql`delete from passkey where user_id = ${userId}`)
			: undefined;
	const linkedAccounts =
		kind === "reset"
			? await tx.execute(
					sql`delete from account where user_id = ${userId} and provider_id <> 'credential'`,
				)
			: undefined;
	return {
		accessTokens: accessTokens.rowCount ?? 0,
		calendarFeeds: calendarFeeds.rowCount ?? 0,
		passkeys: passkeys?.rowCount ?? 0,
		linkedAccounts: linkedAccounts?.rowCount ?? 0,
	};
}

type AdapterCall = {
	model: string;
	where?: { field: string; value: unknown }[];
	update?: Record<string, unknown>;
	data?: Record<string, unknown>;
};

function credentialOwner(
	property: PropertyKey,
	input: AdapterCall,
	result: unknown,
) {
	if (input.model !== "account") return undefined;
	if (property === "create")
		return input.data?.providerId === "credential" && input.data.password
			? input.data.userId
			: undefined;
	if (
		(property === "update" || property === "updateMany") &&
		input.update &&
		"password" in input.update
	) {
		if (result && typeof result === "object" && "userId" in result)
			return result.userId;
		return input.where?.find((clause) => clause.field === "userId")?.value;
	}
	return undefined;
}

function observePasswordWrite<T extends object>(
	adapter: T,
	onWrite: (userId: string) => void,
	canReplaceSession: (userId: unknown) => boolean,
): T {
	return new Proxy(adapter, {
		get(target, property) {
			const value = Reflect.get(target, property);
			if (typeof value !== "function") return value;
			if (!["create", "update", "updateMany"].includes(String(property)))
				return value.bind(target);
			return async (input: AdapterCall) => {
				if (
					property === "create" &&
					input.model === "session" &&
					!canReplaceSession(input.data?.userId)
				)
					throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED" });
				const result = await Reflect.apply(value, target, [input]);
				const userId = credentialOwner(property, input, result);
				if (typeof userId === "string") {
					if (property === "updateMany" ? result !== 1 : !result)
						throw resetUnavailable();
					onWrite(userId);
				}
				return result;
			};
		},
	});
}

function guardCredentialWrites<T extends object>(
	adapter: T,
	withTransaction: (
		write: (tx: Transaction, target: T) => Promise<unknown>,
	) => Promise<unknown>,
): T {
	return new Proxy(adapter, {
		get(target, property) {
			const method = Reflect.get(target, property);
			if (typeof method !== "function") return method;
			if (
				!["findMany", "create", "update", "delete"].includes(String(property))
			)
				return method.bind(target);
			return async (input: AdapterCall) => {
				const authorize = await credentialWriteAuthorization(property, input);
				const result = authorize
					? await withTransaction(async (tx, transaction) => {
							await authorize(tx);
							const write = Reflect.get(transaction, property);
							if (typeof write !== "function")
								throw new Error("Missing auth adapter write operation");
							return Reflect.apply(write, transaction, [input]);
						})
					: await Reflect.apply(method, target, [input]);
				rememberSignInAccount(property, input.model, result);
				return result;
			};
		},
	});
}

// Extend Better Auth's password transaction with account credential revocation.
export function withAuthTransaction(
	build: (database: Database | Transaction) => AdapterFactory,
	database: Database,
): AdapterFactory {
	const base = build(database);
	return (options) => {
		const adapter = guardCredentialWrites(base(options), (write) =>
			database.transaction((tx) => write(tx, build(tx)(options))),
		);
		return new Proxy(adapter, {
			get(target, property) {
				const value = Reflect.get(target, property);
				if (typeof value !== "function") return value;
				if (property !== "transaction") return value.bind(target);
				return async (callback: (transaction: object) => Promise<unknown>) => {
					const state = passwordUpdate.getStore();
					if (!state) {
						return database.transaction((tx) => {
							const target = build(tx)(options);
							const transaction = guardCredentialWrites(target, (write) =>
								write(tx, target),
							);
							authTransactions.set(transaction, tx);
							return callback(transaction);
						});
					}
					const outcome = await database.transaction(async (tx) => {
						const initiating =
							state.kind === "change" ? state.session : undefined;
						const ownerId =
							state.kind === "reset" ? state.userId : initiating?.userId;
						if (!ownerId) throw resetUnavailable();
						if (initiating) {
							if (!(await lockLiveSession(tx, initiating)))
								throw new APIError("UNAUTHORIZED");
						} else {
							const owner = await tx.execute(
								sql`select id from "user" where id = ${ownerId} for no key update`,
							);
							if (owner.rowCount !== 1) throw resetUnavailable();
						}
						let userId: string | undefined;
						const result = await callback(
							observePasswordWrite(
								build(tx)(options),
								(id) => {
									userId = id;
								},
								(id) =>
									state.kind === "change" &&
									id === ownerId &&
									userId === ownerId,
							),
						);
						if (userId !== ownerId) throw resetUnavailable();
						return {
							result,
							revoked: await revokePasswordCredentials(tx, userId, state.kind),
						};
					});
					if (state.kind === "reset") state.revoked = outcome.revoked;
					else state.completed = true;
					return outcome.result;
				};
			},
		});
	};
}

// A reset that does not pass through runPasswordReset would change the
// password and leave every planted credential working.
export function bindPasswordResetUser(userId?: string): void {
	const state = passwordUpdate.getStore();
	if (state?.kind !== "reset") throw resetUnavailable();
	state.userId = userId;
}

export function bindPasswordChangeSession(session: {
	id: string;
	userId: string;
}): void {
	const state = passwordUpdate.getStore();
	if (state?.kind !== "change") throw resetUnavailable();
	state.session = session;
}

function resetUnavailable(): APIError {
	return new APIError("INTERNAL_SERVER_ERROR", {
		code: "RESET_UNAVAILABLE",
		message: "Password reset is unavailable",
	});
}

export async function runPasswordReset(
	handle: () => Promise<Response>,
): Promise<Response> {
	const state: PasswordUpdateState = { kind: "reset" };
	const response = await passwordUpdate.run(state, handle);
	if (!response.ok) return response;
	if (!state.revoked) return missingPasswordUpdate("reset");
	return Response.json(
		{ status: true, revoked: state.revoked },
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function runPasswordChange(
	handle: () => Promise<Response>,
): Promise<Response> {
	const state: PasswordUpdateState = { kind: "change" };
	const response = await passwordUpdate.run(state, handle);
	if (!response.ok) return response;
	if (!state.completed) return missingPasswordUpdate("change");
	const body: unknown = await response.json();
	if (!body || typeof body !== "object" || Array.isArray(body))
		throw resetUnavailable();
	const safeBody = { ...body } as Record<string, unknown>;
	delete safeBody.token;
	const headers = new Headers(response.headers);
	headers.delete("content-length");
	headers.set("cache-control", "no-store");
	return Response.json(safeBody, { status: response.status, headers });
}

function missingPasswordUpdate(kind: PasswordUpdateState["kind"]): Response {
	console.error(`password ${kind} finished without revoking sessions`);
	return Response.json(
		{ code: "RESET_UNAVAILABLE", message: "Password update is unavailable" },
		{ status: 500 },
	);
}
