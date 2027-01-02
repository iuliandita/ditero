import { randomUUID } from "node:crypto";
import type { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { Cron } from "croner";
import { Elysia } from "elysia";
import type { Pool, PoolClient } from "pg";
import { privateWorkspacePolicy } from "../config/private-workspaces.ts";
import { UserContextError, withLiveUserContext } from "../db/user-context.ts";
import { E2E_ACCOUNT_HEADER } from "../domain/e2e/wire.ts";
import {
	type ContentLimitUnit,
	mutatorContentLimit,
	mutatorErrorCode,
} from "../domain/mutator-error.ts";
import { hasPrivateMutationId } from "../domain/private-id.ts";
import {
	isPrivateTextMutator,
	PRIVATE_TEXT_MUTATORS,
} from "../domain/private-mutation-input.ts";
import {
	authoredText,
	isKeptMutator,
	keptArgs,
	type PrivateRefusedEditList,
	privateRefusal,
	privateRefusedEditListSchema,
	REFUSED_EDIT_LIMITS,
	type RefusalReason,
	type RefusedEdit,
	type RefusedEditList,
} from "../domain/refused-edit.ts";
import type { schema } from "../zero/schema.gen.ts";
import { lockBrowserSession } from "./e2e/private-workspaces.ts";
import type { Guards, Session } from "./guards.ts";
import { readJsonObject } from "./native-auth/contracts.ts";
import { withLeaderLock } from "./notifications/scheduler.ts";
import {
	databaseFailure,
	isTransientDatabaseError,
} from "./retry-mutations.ts";
import { apiNotFoundResponse } from "./server-error.ts";

type Provider = Pick<
	ReturnType<typeof zeroNodePg<typeof schema>>,
	"transaction"
>;
type Sql = { query(text: string, values?: unknown[]): Promise<unknown> };
type Edit = { name: string; args: unknown };

export const REFUSED_EDIT_SWEEP_LOCK_KEY = 918_278;
const ROLE_MUTATOR = "membership.setRole";
const SWEEP_INTERVAL_SECONDS = 60 * 60;
// Fewer than retryMutations allows, so a fault here never fails the push.
const TRANSIENT_ATTEMPTS = 2;

export function refusalReason(message: string): RefusalReason {
	const code = mutatorErrorCode(message);
	if (
		code === "content_limit" ||
		code === "label_name_taken" ||
		code === "role_confirmation_required"
	)
		return code;
	if (code === "denied" || message.startsWith("access denied")) return "denied";
	if (message.startsWith("Mutator not found:")) return "unsupported";
	if (
		code === "comment_parent_missing" ||
		/^[a-z ]{1,40} not found$/.test(message)
	)
		return "not_found";
	return "other";
}

async function insertRefusal(
	sql: Sql,
	userId: string,
	id: { clientID: string; id: number },
	edit: Edit,
	message: string,
): Promise<void> {
	await sql.query("select set_config('ditero.user_id', $1, true)", [userId]);
	// Serializes one user's refusals, so the limits hold, and waits for an
	// account deletion, so no row outlives it.
	const live = await sql.query(
		'select id from "user" where id = $1 and deleted_at is null for no key update',
		[userId],
	);
	if (Array.from(live as Iterable<unknown>).length !== 1) return;
	const args = edit.args === null ? null : JSON.stringify(edit.args);
	const bytes = args === null ? 0 : Buffer.byteLength(args);
	const limit: { unit: ContentLimitUnit; limit: number } | null =
		mutatorContentLimit(message);
	await sql.query(
		`insert into refused_edit (id, user_id, client_id, mutation_id, mutator,
		   args, args_bytes, reason, limit_unit, limit_count)
		 select $1, $2, $3, $4::bigint, $5,
		   case when fits then $6::json end, case when fits then $7::int else 0 end,
		   $8, $9, $10::int
		 from (
		   select count(*) as total,
		     $6::text is not null and count(args) < $11
		       and coalesce(sum(args_bytes), 0) + $7::int <= $12 as fits
		   from refused_edit where user_id = $2
		     and (mutator = $14::text) = ($5::text = $14::text)
		     and created_at > now() - interval '${REFUSED_EDIT_LIMITS.days} days'
		 ) kept
		 where total < $13
		 on conflict (user_id, client_id, mutation_id) do nothing`,
		[
			randomUUID(),
			userId,
			id.clientID,
			id.id,
			edit.name.slice(0, 128),
			bytes <= REFUSED_EDIT_LIMITS.rowBytes ? args : null,
			bytes,
			refusalReason(message),
			limit?.unit ?? null,
			limit?.limit ?? null,
			REFUSED_EDIT_LIMITS.rows,
			REFUSED_EDIT_LIMITS.userBytes,
			edit.name === ROLE_MUTATOR
				? REFUSED_EDIT_LIMITS.roleRows
				: REFUSED_EDIT_LIMITS.totalRows,
			ROLE_MUTATOR,
		],
	);
}

// Keeps the text of refused edits in the transaction that makes the refusal
// final. Use one per push, inside retryMutations: an edit that is retried and
// then accepted never gets here.
export function refusalRecorder(
	provider: Provider,
	userId: string,
	isMutator: (name: string) => boolean,
	canKeepPrivate: () => boolean,
): {
	provider: Provider;
	note(mutation: {
		clientID: string;
		id: number;
		name: string;
		args: readonly unknown[];
	}): void;
} {
	const edits = new Map<string, Edit>();
	const attempts = new Map<string, number>();
	const key = (id: { clientID: string; id: number }) =>
		`${id.clientID}:${id.id}`;

	async function record(
		sql: Sql,
		id: { clientID: string; id: number },
		message: string,
	) {
		const edit = edits.get(key(id));
		if (
			!edit ||
			(edit.name === ROLE_MUTATOR &&
				refusalReason(message) !== "role_confirmation_required")
		)
			return;
		await sql.query("savepoint refused_edit");
		try {
			await insertRefusal(sql, userId, id, edit, message);
			await sql.query("release savepoint refused_edit");
		} catch (error) {
			await sql.query("rollback to savepoint refused_edit");
			const attempt = (attempts.get(key(id)) ?? 0) + 1;
			attempts.set(key(id), attempt);
			if (isTransientDatabaseError(error) && attempt <= TRANSIENT_ATTEMPTS)
				throw error;
			// The queue has to move on, so the text is lost. Neither it nor the
			// error's own message, which can quote it, belongs in the log.
			console.error("refused edits: could not keep an edit", {
				mutator: isMutator(edit.name) ? edit.name : "unknown",
				code: databaseFailure(error).code,
			});
		}
	}

	return {
		note({ clientID, id, name, args }) {
			if (name.startsWith("private")) {
				if (
					!isPrivateTextMutator(name) ||
					args.length !== 1 ||
					!isMutator(name) ||
					!canKeepPrivate()
				)
					return;
				const kept = privateRefusal(name, args[0]);
				if (kept) edits.set(key({ clientID, id }), { name, args: kept });
				return;
			}
			// It has no text, but a raise queued offline before the upgrade is refused
			// after its page is gone. Only this list can still tell its author.
			if (name === ROLE_MUTATOR && !hasPrivateMutationId(args)) {
				edits.set(key({ clientID, id }), { name, args: null });
				return;
			}
			const known = isMutator(name);
			if (known && !isKeptMutator(name)) return;
			if (hasPrivateMutationId(args, !known)) return;
			const kept = keptArgs(name, args[0]);
			if (authoredText(name, kept).length === 0) return;
			edits.set(key({ clientID, id }), { name, args: kept });
		},
		provider: {
			transaction: (callback, input) =>
				provider.transaction(
					(tx, hooks) =>
						callback(tx, {
							...hooks,
							async writeMutationResult(response) {
								await hooks.writeMutationResult(response);
								const { result } = response;
								if ("error" in result && result.error === "app")
									await record(
										tx.dbTransaction as Sql,
										response.id,
										result.message ?? "",
									);
							},
						}),
					input,
				),
		},
	};
}

type Row = {
	id: string;
	mutator: string;
	args: unknown;
	reason: RefusalReason;
	limit_unit: ContentLimitUnit | null;
	limit_count: number | null;
	created_at: Date;
};

const ACTIVE_REFUSAL = `created_at > now() - interval '${REFUSED_EDIT_LIMITS.days} days'`;
const MINE = `from refused_edit where user_id = $1 and ${ACTIVE_REFUSAL}`;
const LEGACY = "mutator <> all($2::text[])";
const PRIVATE = "mutator = any($2::text[])";

async function readRefusedRows(
	client: PoolClient,
	userId: string,
	known: string | null,
	privateOnly: boolean,
): Promise<{ etag: string; rows: Row[] | null }> {
	const filter = privateOnly ? PRIVATE : LEGACY;
	const values = [userId, PRIVATE_TEXT_MUTATORS];
	// Rows never change, so their ids identify the whole list.
	const version = await client.query<{ hash: string }>(
		`select md5($1 || coalesce(string_agg(id, ',' order by id), '')) as hash
		 ${MINE} and ${filter}`,
		values,
	);
	const etag = `"${privateOnly ? "private-1-" : ""}${version.rows[0].hash}"`;
	if (known === etag) return { etag, rows: null };
	const { rows } = await client.query<Row>(
		`select id, mutator, args, reason, limit_unit, limit_count, created_at
		 ${MINE} and ${filter} order by created_at desc, mutation_id desc, id`,
		values,
	);
	return { etag, rows };
}

function refusalDetails(row: Row): Omit<RefusedEdit, "fields" | "mutator"> {
	return {
		id: row.id,
		reason: row.reason,
		limit:
			row.limit_unit && row.limit_count !== null
				? { unit: row.limit_unit, count: row.limit_count }
				: null,
		createdAt: row.created_at.getTime(),
	};
}

export async function listRefusedEdits(
	pool: Pool,
	userId: string,
	known: string | null,
): Promise<{ etag: string; list: RefusedEditList | null }> {
	return withLiveUserContext(pool, userId, async (client) => {
		await client.query("set local statement_timeout = '5s'");
		const { etag, rows } = await readRefusedRows(client, userId, known, false);
		return {
			etag,
			list: rows && {
				owner: userId,
				edits: rows.map((row) => ({
					...refusalDetails(row),
					mutator: row.mutator,
					fields:
						row.args === null && row.mutator !== ROLE_MUTATOR
							? null
							: authoredText(row.mutator, row.args),
				})),
			},
		};
	});
}

async function listPrivateRefusals(
	pool: Pool,
	session: Session["session"],
	known: string | null,
): Promise<{ etag: string; list: PrivateRefusedEditList | null }> {
	const { userId } = session;
	return withLiveUserContext(pool, userId, async (client) => {
		await client.query("set local statement_timeout = '5s'");
		await lockBrowserSession(client, session);
		const { etag, rows } = await readRefusedRows(client, userId, known, true);
		return {
			etag,
			list:
				rows &&
				privateRefusedEditListSchema.parse({
					owner: userId,
					edits: rows.map((row) => ({
						...refusalDetails(row),
						mutator: row.mutator,
						recovery: row.args,
					})),
				}),
		};
	});
}

export async function dismissRefusedEdit(
	pool: Pool,
	userId: string,
	id: string,
): Promise<boolean> {
	return withLiveUserContext(pool, userId, async (client) => {
		const { rowCount } = await client.query(
			`delete from refused_edit where user_id = $1 and ${LEGACY} and id = $3`,
			[userId, PRIVATE_TEXT_MUTATORS, id],
		);
		return rowCount === 1;
	});
}

async function dismissPrivateRefusal(
	pool: Pool,
	session: Session["session"],
	id: string,
): Promise<boolean> {
	const { userId } = session;
	return withLiveUserContext(pool, userId, async (client) => {
		await lockBrowserSession(client, session);
		const { rowCount } = await client.query(
			`delete from refused_edit where user_id = $1 and ${PRIVATE}
			 and id = $3 and ${ACTIVE_REFUSAL}`,
			[userId, PRIVATE_TEXT_MUTATORS, id],
		);
		return rowCount === 1;
	});
}

const HEADERS = {
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
};
const refuse = (code: string, status: number, headers = {}) =>
	Response.json({ code }, { status, headers: { ...HEADERS, ...headers } });

export function refusedEditRoutes(
	pool: Pool,
	guards: Guards,
	rateLimit: (
		key: string,
		burst: number,
		perSecond: number,
	) => Promise<boolean>,
) {
	async function respond(run: () => Promise<Response>): Promise<Response> {
		try {
			return await run();
		} catch (error) {
			if (error instanceof UserContextError) return refuse("unauthorized", 401);
			console.error("refused edits: request failed", {
				code: databaseFailure(error).code,
			});
			return refuse("refused-edits-failed", 503);
		}
	}
	const limited = () => refuse("rate-limited", 429, { "retry-after": "5" });

	const listResponse = ({
		etag,
		list,
	}: {
		etag: string;
		list: RefusedEditList | PrivateRefusedEditList | null;
	}) => {
		const headers = { ...HEADERS, etag };
		return list
			? Response.json(list, { headers })
			: new Response(null, { status: 304, headers });
	};
	const dismiss = async (
		request: Request,
		userId: string,
		remove: (id: string) => Promise<boolean>,
	) => {
		// Enough to work through a full list without waiting.
		if (!(await rateLimit(`dismiss:${userId}`, 200, 5))) return limited();
		const body = await readJsonObject(request);
		if (!body.ok) return refuse("invalid-request", body.status);
		const { id } = body.value;
		if (typeof id !== "string" || !id || id.length > 64)
			return refuse("invalid-request", 400);
		return Response.json({ dismissed: await remove(id) }, { headers: HEADERS });
	};

	const guardPrivate = (
		guard: Guards["guardedGet"],
		handler: (
			request: Request,
			session: Session["session"],
		) => Promise<Response>,
	) => {
		const guarded = guard(async (request, { session, user }) => {
			if (!session?.id || session.userId !== user.id)
				return refuse("unauthorized", 401);
			if (request.headers.get(E2E_ACCOUNT_HEADER) !== user.id)
				return refuse("forbidden", 403);
			return handler(request, session);
		});
		return (context: { request: Request }) =>
			respond(async () => {
				const { request } = context;
				if (
					request.headers.has("authorization") ||
					!request.headers.has("cookie")
				)
					return refuse("unauthorized", 401);
				const result = await guarded(context);
				if (!(result instanceof Response))
					throw new Error("Expected guarded response");
				if (result.status === 401) return refuse("unauthorized", 401);
				if (result.status === 403) return refuse("forbidden", 403);
				return result;
			});
	};

	const legacyList = guards.guardedGet((request, session) =>
		respond(async () => {
			if (!(await rateLimit(`read:${session.user.id}`, 60, 1)))
				return limited();
			if (new URL(request.url).search) return refuse("invalid-request", 400);
			return listResponse(
				await listRefusedEdits(
					pool,
					session.user.id,
					request.headers.get("if-none-match"),
				),
			);
		}),
	);
	const privateList = guardPrivate(
		guards.guardedGet,
		async (request, session) => {
			if (!(await rateLimit(`read:${session.userId}`, 60, 1))) return limited();
			return listResponse(
				await listPrivateRefusals(
					pool,
					session,
					request.headers.get("if-none-match"),
				),
			);
		},
	);
	const privateDismiss = guardPrivate(guards.guardedPost, (request, session) =>
		dismiss(request, session.userId, (id) =>
			dismissPrivateRefusal(pool, session, id),
		),
	);

	const routes = new Elysia()
		.get("/api/refused-edits", (context) =>
			new URL(context.request.url).search === "?private=1" &&
			privateWorkspacePolicy().open
				? privateList(context)
				: legacyList(context),
		)
		.post(
			"/api/refused-edits/dismiss",
			guards.guardedPost((request, session) =>
				respond(() =>
					dismiss(request, session.user.id, (id) =>
						dismissRefusedEdit(pool, session.user.id, id),
					),
				),
			),
			{ parse: "none" },
		);
	if (privateWorkspacePolicy().open)
		routes.post(
			"/api/refused-edits/private/dismiss",
			(context) =>
				privateWorkspacePolicy().open
					? privateDismiss(context)
					: apiNotFoundResponse(),
			{ parse: "none" },
		);
	return routes;
}

export async function sweepRefusedEdits(client: PoolClient): Promise<number> {
	let total = 0;
	for (;;) {
		const { rows } = await client.query<{ removed: number }>(
			"select public.prune_refused_edits() as removed",
		);
		total += rows[0].removed;
		if (rows[0].removed === 0) return total;
	}
}

export function startRefusedEditSweep(pool: Pool): Cron {
	return new Cron(
		"* * * * * *",
		{ interval: SWEEP_INTERVAL_SECONDS, protect: true },
		async () => {
			try {
				await withLeaderLock(
					pool,
					REFUSED_EDIT_SWEEP_LOCK_KEY,
					sweepRefusedEdits,
				);
			} catch (error) {
				console.error("refused edits: removing expired edits failed", {
					code: databaseFailure(error).code,
				});
			}
		},
	);
}
