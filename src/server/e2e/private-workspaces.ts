import { Elysia } from "elysia";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { privateWorkspacePolicy } from "../../config/private-workspaces.ts";
import {
	UserContextError,
	withLiveUserContext,
} from "../../db/user-context.ts";
import { isWellFormedCommitment } from "../../domain/e2e/wdk-commitment.ts";
import { E2E_ACCOUNT_HEADER } from "../../domain/e2e/wire.ts";
import { PRIVATE_ID_PATTERN } from "../../domain/private-id.ts";
import {
	PRIVATE_WORKSPACE_CREATE_MAX_BYTES,
	privateField,
	privateId,
} from "../../domain/private-workspace.ts";
import { readJsonObject } from "../native-auth/contracts.ts";
import { apiNotFoundResponse, serverErrorResponse } from "../server-error.ts";
import type { OwnWorkspaceKey } from "./grants.ts";
import { lockIdentityShared } from "./identity-rotation.ts";
import type { E2EGuards, E2EPrincipal } from "./routes.ts";

const PATH = "/api/e2e/private-workspaces";
const NO_STORE = { "cache-control": "no-store" };

function base64url(bytes: number) {
	return z
		.string()
		.length(Math.ceil((bytes * 4) / 3))
		.refine((value) => {
			const decoded = Buffer.from(value, "base64url");
			return (
				decoded.length === bytes && decoded.toString("base64url") === value
			);
		});
}

const createBody = z.strictObject({
	workspaceId: z.string().refine(privateId),
	name: z.string().refine((value) => privateField("workspace.name", value, 1)),
	keyVersion: z.literal(1),
	recipientPublicKey: base64url(32),
	commitment: z.string().startsWith("1.").refine(isWellFormedCommitment),
	enc: base64url(32),
	ciphertext: base64url(48),
});
type CreateInput = z.infer<typeof createBody>;
type BrowserSession = NonNullable<E2EPrincipal["session"]>;
type Policy = () => ReturnType<typeof privateWorkspacePolicy>;

class PrivateWorkspaceConflict extends Error {}

export async function lockBrowserSession(
	client: PoolClient,
	session: BrowserSession,
) {
	const live = await client.query(
		"select id from session where id = $1 and user_id = $2 for update",
		[session.id, session.userId],
	);
	if (live.rowCount !== 1) throw new UserContextError();
	// The session lock prevents a native-link FK check from completing. Use a
	// fresh snapshot in case a link committed while we waited for that lock.
	const browser = await client.query(
		`select 1 from session s where s.id = $1
		 and s.expires_at > (clock_timestamp() at time zone 'UTC')
		 and not exists (select 1 from native_session_link l where l.session_id = s.id)`,
		[session.id],
	);
	if (browser.rowCount !== 1) throw new UserContextError();
}

export async function readPrivateKeys(
	client: PoolClient,
	userId: string,
	replay?: CreateInput,
): Promise<OwnWorkspaceKey[]> {
	const result = await client.query<OwnWorkspaceKey>(
		`select mk.id as "membershipKeyId", w.id as "workspaceId",
		        wk.version as "keyVersion", mk.enc, mk.ciphertext,
		        mk.recipient_public_key as "recipientPublicKey", wk.commitment,
		        wk.active, null as "requestId"
		 from workspace w
		 join membership m on m.id = w.id and m.workspace_id = w.id
		   and m.user_id = w.owner_id and m.role = 'owner'
		 join membership_key mk on mk.membership_id = m.id
		   and mk.user_id = m.user_id and mk.workspace_id = w.id
		 join workspace_key wk on wk.workspace_id = w.id and wk.version = mk.key_version
		 where w.owner_id = $1 and w.kind = 'shared' and w.id like $2
		   and not exists (select 1 from membership other where other.workspace_id = w.id and other.id <> m.id)
		 ${
				replay
					? `
		   and w.id = $3 and w.name = $4 and not w.rotation_required
		   and wk.version = 1 and wk.active and wk.retired_at is null
		   and wk.commitment = $5 and wk.minted_by = $1 and mk.granted_by = $1
		   and mk.recipient_public_key = $6 and mk.enc = $7 and mk.ciphertext = $8
		   and not exists (select 1 from workspace_key other where other.workspace_id = w.id
		                  and other.active and other.version <> wk.version)
		   and exists (select 1 from workspace_access_scope s where s.id = m.id
		               and s.workspace_id = w.id and s.user_id = $1)`
					: ""
}
		 order by w.id, wk.version`,
		replay
			? [
					userId,
					PRIVATE_ID_PATTERN,
					replay.workspaceId,
					replay.name,
					replay.commitment,
					replay.recipientPublicKey,
					replay.enc,
					replay.ciphertext,
				]
			: [userId, PRIVATE_ID_PATTERN],
	);
	return result.rows;
}

export async function createPrivateWorkspace(
	pool: Pool,
	session: BrowserSession,
	input: CreateInput,
	canCreate: boolean,
): Promise<{ created: boolean; wrap: OwnWorkspaceKey }> {
	const { userId } = session;
	const {
		workspaceId,
		name,
		keyVersion,
		recipientPublicKey,
		commitment,
		enc,
		ciphertext,
	} = input;
	// Take the account lock at full strength before anything rotation or
	// deletion can wait on. Upgrading a key-share lock can deadlock.
	return withLiveUserContext(
		pool,
		userId,
		async (client) => {
			await client.query(
				"select pg_advisory_xact_lock(hashtextextended($1, 0))",
				[`ditero:workspace-create:v1:${workspaceId}`],
			);
			const workspace = await client.query(
				"select id from workspace where id = $1 for update",
				[workspaceId],
			);
			const seats = await client.query(
				`select id from membership where id = $1 or workspace_id = $1
				 order by id collate "C" for update`,
				[workspaceId],
			);
			await lockIdentityShared(client, [userId]);
			const identity = await client.query<{ public_key: string }>(
				`select public_key from user_key where user_id = $1
			 and state = 'ready' and retired_at is null for share`,
				[userId],
			);
			await lockBrowserSession(client, session);
			if (identity.rows[0]?.public_key !== recipientPublicKey)
				throw new PrivateWorkspaceConflict();

			const created = workspace.rowCount === 0;
			if (created) {
				// Without a workspace or seat, the grant FKs rule out an existing wrap.
				if (!canCreate || seats.rowCount !== 0)
					throw new PrivateWorkspaceConflict();
				const insert = async (sql: string, values: unknown[]) => {
					const result = await client.query(sql, values);
					if (result.rowCount !== 1) throw new PrivateWorkspaceConflict();
				};
				await insert(
					`insert into workspace (id, name, owner_id, kind)
				 values ($1, $2, $3, 'shared') on conflict do nothing`,
					[workspaceId, name, userId],
				);
				await insert(
					`insert into membership (id, workspace_id, user_id, role)
				 values ($1, $1, $2, 'owner') on conflict do nothing`,
					[workspaceId, userId],
				);
				await insert(
					`insert into workspace_key (id, workspace_id, version, commitment, minted_by)
				 values ($1, $2, $3, $4, $5) on conflict do nothing`,
					[
						`wk_${crypto.randomUUID()}`,
						workspaceId,
						keyVersion,
						commitment,
						userId,
					],
				);
				await insert(
					`insert into membership_key (id, membership_id, workspace_id, user_id, key_version,
				 enc, ciphertext, recipient_public_key, granted_by)
				 values ($1, $2, $2, $3, $4, $5, $6, $7, $3) on conflict do nothing`,
					[
						`mk_${crypto.randomUUID()}`,
						workspaceId,
						userId,
						keyVersion,
						enc,
						ciphertext,
						recipientPublicKey,
					],
				);
			}

			const [wrap] = await readPrivateKeys(client, userId, input);
			if (!wrap) throw new PrivateWorkspaceConflict();
			return { created, wrap };
		},
		"update",
	);
}

function reply(status: number, body: unknown): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

export function privateWorkspaceRoutes(
	pool: Pool,
	guards: E2EGuards,
	policy: Policy,
) {
	const guard =
		(
			guarded: E2EGuards["guardedGet"],
			handler: (
				request: Request,
				session: BrowserSession,
				canCreate: boolean,
			) => Promise<Response>,
		) =>
		async (context: { request: Request }) => {
			try {
				const { open, create } = policy();
				if (!open) return apiNotFoundResponse();
				const { request } = context;
				if (
					request.headers.has("authorization") ||
					!request.headers.has("cookie")
				)
					return reply(401, { code: "unauthorized" });
				const result = await guarded(async (request, { session, user }) => {
					if (!session?.id || session.userId !== user.id)
						throw new UserContextError();
					if (request.headers.get(E2E_ACCOUNT_HEADER) !== user.id)
						return reply(403, { code: "forbidden" });
					return handler(request, session, create);
				})(context);
				if (!(result instanceof Response))
					throw new Error("Expected guarded response");
				if (result.status === 401) return reply(401, { code: "unauthorized" });
				if (result.status === 403) return reply(403, { code: "forbidden" });
				return result;
			} catch (error) {
				if (error instanceof UserContextError)
					return reply(401, { code: "unauthorized" });
				if (error instanceof PrivateWorkspaceConflict)
					return reply(409, { code: "conflict" });
				return serverErrorResponse(error);
			}
		};

	return new Elysia()
		.post(
			PATH,
			guard(guards.guardedPost, async (request, session, canCreate) => {
				const body = await readJsonObject(
					request,
					PRIVATE_WORKSPACE_CREATE_MAX_BYTES,
				).catch(() => ({ ok: false, status: 400 }) as const);
				if (!body.ok)
					return reply(body.status, {
						code: body.status === 413 ? "request-limit" : "invalid-request",
					});
				const parsed = createBody.safeParse(body.value);
				if (!parsed.success) return reply(400, { code: "invalid-request" });
				const { created, wrap } = await createPrivateWorkspace(
					pool,
					session,
					parsed.data,
					canCreate,
				);
				return reply(created ? 201 : 200, {
					workspaceId: wrap.workspaceId,
					wrap,
				});
			}),
			{ parse: "none" },
		)
		.get(
			`${PATH}/keys`,
			guard(guards.guardedGet, async (request, session) => {
				if (new URL(request.url).search)
					return reply(400, { code: "invalid-request" });
				const keys = await withLiveUserContext(
					pool,
					session.userId,
					async (client) => {
						await lockBrowserSession(client, session);
						return readPrivateKeys(client, session.userId);
					},
				);
				return reply(200, keys);
			}),
		);
}
