// App API: Better Auth (+ JWKS) + Zero synced-query and mutate endpoints.
// Read permission is enforced in /api/zero/query (filtered queries); write
// permission runs inside each mutator, driven by /api/zero/mutate.
import { join } from "node:path";
import { cors } from "@elysiajs/cors";
import { consoleLogSink } from "@rocicorp/logger";
import {
	getMutator,
	mustGetMutator,
	mustGetQuery,
	type Transaction,
} from "@rocicorp/zero";
import { handleMutateRequest, handleQueryRequest } from "@rocicorp/zero/server";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { APIError } from "better-auth";
import type { Cron } from "croner";
import { Elysia } from "elysia";
import {
	auth,
	createNativeExchangeSession,
	handleAuthRequest,
	requireActionProof,
	ssoProviders,
} from "../auth/auth.ts";
import { ensurePersonalWorkspace } from "../auth/bootstrap.ts";
import {
	type Transaction as AuthTransaction,
	lockAuthUser,
} from "../auth/credential-write.ts";
import { confirmationRefusal } from "../auth/factor-confirmation.ts";
import {
	acceptInvite,
	InviteAcceptError,
	previewInvite,
} from "../auth/invite-accept.ts";
import {
	createInvite,
	InviteCreateError,
	spendInviteCreateBudget,
} from "../auth/invite-create.ts";
import { FAST_INVITE_TTL_MS } from "../auth/invite-fast-path.ts";
import {
	InviteMailboxError,
	proveInviteMailbox,
	sendInviteMailboxProof,
} from "../auth/invite-mailbox.ts";
import {
	createManagedAccount,
	ManagedAccountError,
} from "../auth/managed-account.ts";
import { trustedAuthOrigins } from "../auth/origins.ts";
import { verifyStoredJwks } from "../auth/startup.ts";
import {
	attachmentStorageConfig,
	createAttachmentBlobStore,
	verifyAttachmentStorage,
} from "../config/attachment-storage.ts";
import { e2eEnabled } from "../config/e2e.ts";
import { mailConfig } from "../config/mail.ts";
import { notifyAllowedPrivateCIDRs } from "../config/notify-egress.ts";
import {
	privateWorkspacePolicy,
	verifyPrivateWorkspaceConfig,
} from "../config/private-workspaces.ts";
import { workerTiming } from "../config/worker.ts";
import { db, pool } from "../db/client.ts";
import { verifyRuntimeDatabaseRole } from "../db/runtime-role.ts";
import { UserContextError } from "../db/user-context.ts";
import { verifyZeroShardAccess, zeroShardSchema } from "../db/zero-shard.ts";
import type { FactorAction } from "../domain/factor-action.ts";
import { MutatorError } from "../domain/mutator-error.ts";
import { rejectPrivateMutationId } from "../domain/private-id.ts";
import { ADMIN_ROLES, type Role } from "../domain/role.ts";
import { channelKeyRing } from "../security/channel-config.ts";
import { createFieldKeyRing } from "../security/field-encryption.ts";
import { mutators } from "../zero/mutators.ts";
import { queries } from "../zero/queries.ts";
import type { Schema } from "../zero/schema.gen.ts";
import { schema } from "../zero/schema.gen.ts";
import { withZeroUserContext } from "../zero/task-activation.ts";
import { accountDeletionRoutes } from "./account-deletion.ts";
import { attachmentRoutes } from "./attachments/routes.ts";
import { startAttachmentSweep } from "./attachments/sweep.ts";
import { admittedAuthRequest, enforceRequestBodyLimit } from "./body-limit.ts";
import { resolveClientRateKey, trustedProxyCIDRsFromEnv } from "./client-ip.ts";
import { ctxFromAuthHeader } from "./ctx.ts";
import { lookupUsers, resolveDiscoveryMode } from "./discovery.ts";
import { startGrantNoticeRetry } from "./e2e/grants.ts";
import { e2eInviteRoutes } from "./e2e/invite-routes.ts";
import { e2eRoutes } from "./e2e/routes.ts";
import { makeGuards, type Session } from "./guards.ts";
import {
	corsPolicy,
	fixtureConnectionHeaders,
	securityHeaders,
} from "./http-policy.ts";
import { sendInviteMail } from "./mail/invite-mail.ts";
import { raiseMemberRole } from "./member-role.ts";
import { nativeAttachmentRoutes } from "./native-auth/attachment-routes.ts";
import { readJsonObject } from "./native-auth/contracts.ts";
import { nativeE2ERoutes } from "./native-auth/e2e-routes.ts";
import { nativePortabilityRoutes } from "./native-auth/portability-routes.ts";
import { nativeAuthRoutes } from "./native-auth/routes.ts";
import { pushConfiguration } from "./native-push/contracts.ts";
import { startRelayRecovery } from "./native-push/relay-recovery.ts";
import { nativePushRoutes } from "./native-push/routes.ts";
import { ackBaseUrl, takeRateToken } from "./notifications/capability.ts";
import {
	ChannelError,
	channelCapabilities,
	deleteChannel,
	interactionsUrls,
	listChannels,
	saveChannel,
	testChannel,
} from "./notifications/channels.ts";
import { discordInteractionRoutes } from "./notifications/discord-interactions.ts";
import { createSendFn } from "./notifications/dispatch.ts";
import { startOverdueSweep, withQueuedEvents } from "./notifications/events.ts";
import { ackRoutes } from "./notifications/routes.ts";
import { startScheduler } from "./notifications/scheduler.ts";
import { slackInteractionRoutes } from "./notifications/slack-interactions.ts";
import { warnNotificationChannelState } from "./notifications/startup.ts";
import { startTelegramPoller } from "./notifications/telegram-poll.ts";
import { telegramWebhookRoutes } from "./notifications/telegram-webhook.ts";
import { startWorker } from "./notifications/worker.ts";
import {
	createImportAdmission,
	importPlanRoutes,
} from "./portability/import-routes.ts";
import {
	createPortabilityExporter,
	portabilityRoutes,
} from "./portability/routes.ts";
import {
	assertPrivateCall,
	executePrivateMutation,
	PRIVATE_MUTATORS,
	PRIVATE_QUERIES,
} from "./private-calls.ts";
import {
	calendarFeedRoutes,
	personalAccessTokenRoutes,
	publicApiRoutes,
} from "./public-api/routes.ts";
import { publicConfig } from "./public-config.ts";
import {
	refusalRecorder,
	refusedEditRoutes,
	startRefusedEditSweep,
} from "./refused-edits.ts";
import { retryMutations } from "./retry-mutations.ts";
import { handleServerError } from "./server-error.ts";
import { createShutdown } from "./shutdown.ts";
import { taskHistoryRoutes } from "./task-history.ts";
import { nativeZeroPayload } from "./zero-auth.ts";

const PORT = Number(process.env.API_PORT ?? 3000);
const responseHeaders = {
	...securityHeaders(process.env),
	...fixtureConnectionHeaders(process.env),
};
const requestOrigins = [
	process.env.BETTER_AUTH_URL ?? `http://localhost:${PORT}`,
	...trustedAuthOrigins(process.env),
];

// Shared write DB provider (the ZQLDatabase path handleMutateRequest drives).
const zdb = zeroNodePg(schema, pool);

const { guardedPost, guardedGet, foreignOrigin } = makeGuards(
	requestOrigins,
	(headers) => auth.api.getSession({ headers }),
);
function routeProof(request: Request, session: Session, action: FactorAction) {
	const check = async (tx: AuthTransaction) => {
		if (!(await lockAuthUser(tx, session.user.id)))
			throw new UserContextError();
		return requireActionProof(tx, request, session, action);
	};
	return {
		check,
		spend: async (tx: AuthTransaction) => (await check(tx))(),
	};
}
const portabilityExporter = createPortabilityExporter(pool);
const importAdmission = createImportAdmission(pool);
const attachmentConfig = attachmentStorageConfig(process.env);
const attachmentStore = await createAttachmentBlobStore(attachmentConfig);
const nativeTrustedProxies = trustedProxyCIDRsFromEnv(
	process.env.DITERO_TRUSTED_PROXIES,
);

// One bucket policy for every native route, keyed path/client.
function nativeRateLimit(request: Request, peerAddress?: string) {
	const key = resolveClientRateKey({
		peerAddress,
		forwardedFor: request.headers.get("x-forwarded-for"),
		trustedProxies: nativeTrustedProxies,
	});
	const route = new URL(request.url).pathname
		.replace(/\/$/, "")
		.replace(
			/^\/api\/native\/e2e\/members\/[^/]+\/keys$/,
			"/api/native/e2e/members/:workspaceId/keys",
		)
		.replace(
			/^\/api\/native\/e2e\/workspaces\/[^/]+\/rotate$/,
			"/api/native/e2e/workspaces/:workspaceId/rotate",
		)
		.replace(
			/^\/api\/native\/attachments\/[^/]+\/(upload|download|thumbnail)$/,
			"/api/native/attachments/:id/$1",
		);
	return takeRateToken(
		db,
		`native:${route.replace(/^\/api\/native\/portability\/import\/plans\/[^/]+\//, "/api/native/portability/import/plans/:id/")}:${key}`,
		12,
		0.2,
	);
}

// Shared JSON-body + ChannelError shape for the three channel writes. The body
// is the error's stable CODE, never its prose: the prose named deployment env
// vars ("set DITERO_PUBLIC_URL first") to non-admin users and could not be
// translated. The client maps the code through messages.ts.
async function channelWrite(
	request: Request,
	run: (body: unknown) => Promise<unknown>,
): Promise<unknown> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	try {
		return await run(body);
	} catch (error) {
		const refusal = confirmationRefusal(error);
		if (refusal) return Response.json(refusal, { status: 403 });
		if (error instanceof ChannelError) {
			return new Response(error.code, { status: error.status });
		}
		throw error;
	}
}

const routes = new Elysia({ serve: { maxRequestBodySize: 128 * 1024 * 1024 } })
	.onRequest(enforceRequestBodyLimit)
	.onError(handleServerError)
	.use(
		calendarFeedRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			nativeRateLimit,
			requireActionProof,
		),
	)
	.use(
		personalAccessTokenRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			nativeRateLimit,
			requireActionProof,
		),
	)
	.use(
		publicApiRoutes(pool, async (request, peerAddress) => {
			const key = resolveClientRateKey({
				peerAddress,
				forwardedFor: request.headers.get("x-forwarded-for"),
				trustedProxies: nativeTrustedProxies,
			});
			// Webhook deliveries get their own bucket so they cannot starve the PAT API.
			if (
				/^\/api\/v1\/webhooks\/[^/]+\/deliveries$/.test(
					new URL(request.url).pathname,
				)
			)
				return takeRateToken(db, `public-api:webhook:${key}`, 30, 1);
			return takeRateToken(db, `public-api:${key}`, 120, 2);
		}),
	)
	.use(
		nativeAuthRoutes({
			pool,
			guards: { guardedPost, guardedGet },
			requireProof: requireActionProof,
			async signZeroToken(session) {
				const result = await auth.api.signJWT({
					body: { payload: nativeZeroPayload(session) },
				});
				return result.token;
			},
			sessions: {
				createSession: createNativeExchangeSession,
				async deleteSession(token) {
					const context = await auth.$context;
					await context.internalAdapter.deleteSession(token);
				},
			},
			rateLimit: nativeRateLimit,
		}),
	)
	.use(
		nativePortabilityRoutes({
			pool,
			attachmentLimits: { quotaBytes: attachmentConfig.quotaBytes },
			exporter: portabilityExporter,
			admission: importAdmission,
			rateLimit: nativeRateLimit,
		}),
	)
	.use(nativePushRoutes({ pool, rateLimit: nativeRateLimit }))
	.use(nativeE2ERoutes({ pool, rateLimit: nativeRateLimit }))
	.use(
		nativeAttachmentRoutes({
			pool,
			store: attachmentStore,
			options: { quotaBytes: attachmentConfig.quotaBytes },
			rateLimit: nativeRateLimit,
		}),
	)
	.use(taskHistoryRoutes(pool, { guardedPost, guardedGet, foreignOrigin }))
	.use(
		refusedEditRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			(key, burst, perSecond) =>
				takeRateToken(db, `refused-edits:${key}`, burst, perSecond),
		),
	)
	.use(
		portabilityRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			{},
			portabilityExporter,
		),
	)
	.use(
		importPlanRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			importAdmission,
			{ quotaBytes: attachmentConfig.quotaBytes },
		),
	)
	// Public capability ack, mounted AHEAD of the global CORS plugin: the button
	// is pressed from ntfy's web UI, a genuine cross-origin request the global
	// policy rejects (and which `origin: false` rejects outright in production).
	// It carries no session or cookie, so its own permissive allowance is safe.
	.use(ackRoutes(db))
	// Same placement and the same reason: Telegram posts the callback with no
	// session and no Origin header, and the route authenticates itself with the
	// provider's secret-token header.
	.use(telegramWebhookRoutes(db))
	// Same placement and reason again: Discord posts interactions with no
	// session and no Origin header, authenticating with an Ed25519 signature.
	.use(discordInteractionRoutes(db))
	// Same placement and reason again: Slack posts interactions with no session
	// and no Origin header, authenticating with a v0 HMAC signature.
	.use(slackInteractionRoutes(db))
	// Authenticated E2E key endpoints. Mounted unconditionally; each handler
	// checks DITERO_E2E_ENABLED per request and answers 404 when it is off.
	.use(e2eRoutes(pool, { guardedPost, guardedGet }, "/api/e2e"))
	.use(e2eInviteRoutes(pool, { guardedPost, guardedGet, foreignOrigin }))
	.use(
		attachmentRoutes(pool, { guardedPost, guardedGet }, attachmentStore, {
			quotaBytes: attachmentConfig.quotaBytes,
		}),
	)
	.use(
		accountDeletionRoutes(
			pool,
			{ guardedPost, guardedGet, foreignOrigin },
			requireActionProof,
		),
	)
	.use(cors(corsPolicy(process.env)))
	.onRequest(({ set }) => {
		Object.assign(set.headers, responseHeaders);
	})
	// `replica` echoes DITERO_REPLICA_ID verbatim (null when unset) rather than
	// minting an identity here: startWorker resolves its own, and a second
	// random one would name a process nothing else answers to. `revision` is
	// the build commit baked into the image (null for unlabeled builds); the
	// Kustomize migration gate compares it with the Zero image's own.
	.get("/health", () => ({
		ok: true,
		replica: process.env.DITERO_REPLICA_ID ?? null,
		revision: process.env.DITERO_GIT_SHA || null,
	}))
	// Runtime config for the web bundle. Unauthenticated because it carries only
	// the zero-cache origin, which the CSP header already publishes to anyone
	// who fetches the page.
	.get("/api/config", () => publicConfig(process.env, ssoProviders()))
	// Better Auth catch-all: serves JWKS (GET) and all auth POSTs.
	.all("/api/auth/*", ({ request, server }) =>
		handleAuthRequest(
			admittedAuthRequest(request),
			server?.requestIP(request)?.address,
		),
	)
	.post(
		"/api/bootstrap",
		guardedPost(async (_request, session) => {
			const workspaceId = await ensurePersonalWorkspace(session.user);
			return { workspaceId };
		}),
	)
	// Invite create: caller session; server generates + returns the token ONCE
	// (never synced). Role-escalation gate lives in createInvite.
	.post(
		"/api/invite/create",
		guardedPost(async (request, session) => {
			let body: Record<string, unknown>;
			try {
				body = (await request.json()) as Record<string, unknown>;
			} catch {
				return new Response("Bad Request", { status: 400 });
			}
			if (
				typeof body.workspaceId !== "string" ||
				typeof body.role !== "string"
			) {
				return new Response("Bad Request", { status: 400 });
			}
			if (body.email != null && typeof body.email !== "string")
				return new Response("invalid email", { status: 400 });
			if (body.maxUses != null && typeof body.maxUses !== "number")
				return new Response("invalid maxUses", { status: 400 });
			if (body.expiresAt != null && typeof body.expiresAt !== "number")
				return new Response("invalid expiresAt", { status: 400 });
			const email =
				(body.email as string | null | undefined)?.toLowerCase() ?? null;
			const proof = ADMIN_ROLES.has(body.role as Role)
				? routeProof(request, session, "create-admin-invite")
				: undefined;
			try {
				// Refuse before the budget is spent. createInvite checks again in
				// the transaction that writes the row, and spends the proof there.
				if (proof) await db.transaction(proof.check);
				// Authenticated-caller-first (guardedPost), then rate-gate, then
				// create: bounds both the invite rows and the real mail the send
				// below now fires at a caller-supplied address.
				await spendInviteCreateBudget(session.user.id, db);
				// The server owns the fast-link expiry so the AAD and eligibility
				// checks use one clock. Ten minutes leaves five minutes of tolerance
				// under the hard 15-minute eligibility cap.
				const fastE2e = body.e2eFast === true && email != null && e2eEnabled();
				const fastExpiresAt = fastE2e
					? Date.now() + Math.floor((FAST_INVITE_TTL_MS * 2) / 3)
					: null;
				const result = await createInvite(
					{
						workspaceId: body.workspaceId,
						role: body.role as never,
						email,
						expiresAt:
							fastExpiresAt ??
							(body.expiresAt as number | null | undefined) ??
							null,
						// Only an explicit numeric cap is honored; otherwise leave undefined so
						// createInvite applies its default (email invite -> 1, link -> null).
						maxUses: fastE2e
							? 1
							: typeof body.maxUses === "number"
								? body.maxUses
								: undefined,
						attachTaskId:
							(body.attachTaskId as string | null | undefined) ?? null,
						attachKind: (body.attachKind as never) ?? null,
					},
					session.user.id,
					db,
					process.env,
					proof?.spend,
				);
				// The invite exists either way; a mail problem is reported, never
				// raised. Rolling the row back over a dead SMTP server would destroy a
				// link that still works out-of-band.
				//
				// Awaited because the status is part of the response, so the send is
				// bounded instead: sendInviteMail's own deadline caps the wait, and the
				// signal drops it the moment the inviter gives up.
				const mail = await sendInviteMail(
					{
						email,
						token: result.token,
						workspaceId: body.workspaceId,
						inviterId: session.user.id,
					},
					{ database: db, signal: request.signal },
				);
				if (mail.status === "failed") {
					console.warn(
						`invite ${result.id}: mail not sent (${mail.category}, retryable=${mail.retryable})`,
					);
				}
				// { id, token, link } -- token returned once, not synced -- plus the
				// delivery status, so "I invited them" is not a silent lie.
				return {
					...result,
					mail,
					expiresAt: fastExpiresAt
						? new Date(fastExpiresAt).toISOString()
						: null,
				};
			} catch (error) {
				if (error instanceof InviteCreateError) {
					return new Response(error.message, { status: error.status });
				}
				const refusal = confirmationRefusal(error);
				if (refusal) return Response.json(refusal, { status: 403 });
				throw error;
			}
		}),
	)
	.post(
		"/api/invite/verify-email",
		guardedPost(async (request, session) => {
			const body = await readJsonObject(request);
			if (!body.ok) return new Response("Bad Request", { status: body.status });
			if (typeof body.value.proof === "string") {
				const verified = await proveInviteMailbox(
					body.value.proof,
					session.user.id,
					db,
				);
				return verified
					? { verified: true }
					: new Response("verification_failed", { status: 400 });
			}
			if (typeof body.value.token !== "string" || body.value.token.length > 256)
				return new Response("Bad Request", { status: 400 });
			await sendInviteMailboxProof(body.value.token, session.user.id, db);
			return { sent: true };
		}),
	)
	// Invite accept: ALWAYS requires a session. A brand-new invitee signs up FIRST
	// (Task 6's email-invite bypass permits the signup), which authenticates them,
	// THEN calls this. So there is no unauthenticated accept path here.
	.post(
		"/api/invite/accept",
		guardedPost(async (request, session) => {
			let body: Record<string, unknown>;
			try {
				body = (await request.json()) as Record<string, unknown>;
			} catch {
				return new Response("Bad Request", { status: 400 });
			}
			if (typeof body.token !== "string") {
				return new Response("Bad Request", { status: 400 });
			}
			try {
				const accepted = await acceptInvite(
					body.token,
					session.user.id,
					session.user.email,
					db,
				);
				return { workspaceId: accepted.workspaceId };
			} catch (error) {
				if (error instanceof InviteMailboxError)
					return new Response(error.message, { status: 403 });
				if (error instanceof InviteAcceptError) {
					// Distinct 4xx per reason; the token is never echoed back.
					const status =
						error.reason === "not_found"
							? 404
							: error.reason === "email_mismatch"
								? 403
								: 410;
					return new Response(error.reason, { status });
				}
				throw error;
			}
		}),
	)
	// Invite preview: minimal, pre-signup read. Returns ONLY {valid, workspaceName,
	// maskedEmail}; never the token, role, or ids. Cross-origin requests are rejected;
	// same-origin (no Origin header) is allowed so the signup screen can read it.
	// The bearer belongs in the body, never in a request URL or cache entry.
	.post(
		"/api/invite/preview",
		async ({ request, set }) => {
			set.headers["cache-control"] = "no-store";
			if (foreignOrigin(request))
				return new Response("Forbidden", { status: 403 });
			const body = await readJsonObject(request);
			if (!body.ok) return new Response("Bad Request", { status: body.status });
			const { token } = body.value;
			if (typeof token !== "string" || !token) return { valid: false };
			return await previewInvite(token, db);
		},
		{ parse: "none" },
	)
	// Raising a member to Owner or Admin. Sync refuses it, because only an HTTP
	// request can carry the confirmation. Every other role change stays in sync.
	.post(
		"/api/membership/role",
		guardedPost(async (request, session) => {
			const body = await readJsonObject(request);
			if (!body.ok) return new Response("Bad Request", { status: body.status });
			return raiseMemberRole(zdb, body.value, session.user.id, async (client) =>
				(
					await requireActionProof(
						client,
						request,
						session,
						"raise-member-role",
					)
				)(),
			);
		}),
		{ parse: "none" },
	)
	// Managed ("kid") account: guardian session. Creates a restricted account under
	// a non-routable @managed.invalid handle and adds it to the workspace.
	.post(
		"/api/account/managed",
		guardedPost(async (request, session) => {
			let body: Record<string, unknown>;
			try {
				body = (await request.json()) as Record<string, unknown>;
			} catch {
				return new Response("Bad Request", { status: 400 });
			}
			if (
				typeof body.workspaceId !== "string" ||
				typeof body.displayName !== "string" ||
				typeof body.password !== "string"
			) {
				return new Response("Bad Request", { status: 400 });
			}
			try {
				return await createManagedAccount(
					{
						guardianId: session.user.id,
						workspaceId: body.workspaceId,
						displayName: body.displayName,
						password: body.password,
						role: (body.role as never) ?? undefined,
					},
					db,
					auth,
					process.env,
					routeProof(request, session, "create-managed-account").spend,
				);
			} catch (error) {
				if (error instanceof ManagedAccountError) {
					return Response.json(
						{ message: error.message },
						{ status: error.status },
					);
				}
				if (error instanceof APIError) {
					return Response.json(error.body, {
						status: error.statusCode,
						headers: error.headers,
					});
				}
				throw error;
			}
		}),
	)
	// User lookup for invite-on-assign pickers. Caller session; never returns email
	// addresses (only id/name/image). Mode from DITERO_DISCOVERY.
	.get(
		"/api/users/lookup",
		guardedGet(async (request, session) => {
			const params = new URL(request.url).searchParams;
			return await lookupUsers(
				params.get("email") ?? "",
				session.user.id,
				db,
				process.env,
				params.get("exact") === "true",
			);
		}),
	)
	// Notification channels. The config column never syncs, so the settings form
	// reads it here -- masked, never in cleartext (design 6).
	.get(
		"/api/notifications/channels",
		guardedGet(async (_request, session) => ({
			channels: await listChannels(db, session.user.id),
			capabilities: channelCapabilities(),
			interactionsUrls: interactionsUrls(),
		})),
	)
	.post(
		"/api/notifications/channel",
		guardedPost((request, session) =>
			channelWrite(request, (body) =>
				saveChannel(
					db,
					session.user.id,
					body,
					process.env,
					routeProof(request, session, "change-notification-channel").spend,
				),
			),
		),
	)
	.post(
		"/api/notifications/channel/delete",
		guardedPost((request, session) =>
			channelWrite(request, (body) => deleteChannel(db, session.user.id, body)),
		),
	)
	.post(
		"/api/notifications/channel/test",
		guardedPost((request, session) =>
			channelWrite(request, (body) =>
				testChannel(db, session.user.id, body, {
					authorizeChange: routeProof(
						request,
						session,
						"change-notification-channel",
					).spend,
				}),
			),
		),
	)
	// Zero synced-query endpoint. zero-cache POSTs here; we authenticate and
	// return filtered queries so only permitted rows sync.
	.post("/api/zero/query", async ({ request }) => {
		const caller = await ctxFromAuthHeader(
			request.headers.get("Authorization"),
		);
		if (!caller) return new Response("Unauthorized", { status: 401 });
		const ctx = { id: caller.id };
		const result = await handleQueryRequest({
			handler: (name: string, args: unknown) => {
				const q = mustGetQuery(queries, name);
				assertPrivateCall(PRIVATE_QUERIES, q.queryName, name, caller.kind);
				return q.fn({ args: args as never, ctx });
			},
			schema,
			request,
			userID: ctx.id,
		});
		return result instanceof Response ? result : Response.json(result);
	})
	// Zero mutate endpoint. Authentication is rejected here; authorization runs
	// inside each mutator server-side.
	.post("/api/zero/mutate", async ({ request }) => {
		const caller = await ctxFromAuthHeader(
			request.headers.get("Authorization"),
		);
		if (!caller) return new Response("Unauthorized", { status: 401 });
		const ctx = { id: caller.id };
		const refusals = refusalRecorder(
			zdb,
			ctx.id,
			(name) => getMutator(mutators, name) !== undefined,
			() => caller.kind === "browser" && privateWorkspacePolicy().open,
		);
		const result = await handleMutateRequest({
			dbProvider: retryMutations(refusals.provider),
			logSink: {
				log(level, context, message, ...details) {
					// Zero's protocol parser includes malformed input in its errors.
					if (
						typeof message === "string" &&
						message.startsWith("Failed to parse push ")
					)
						console.error(
							"Zero push rejected malformed input",
							message === "Failed to parse push query parameters"
								? "query"
								: "body",
						);
					// Printing a raw database error would show its detail, which can
					// quote the submitted row.
					else consoleLogSink.log(level, context, message, ...details);
				},
			},
			handler: (transact, mutation) => {
				refusals.note(mutation);
				return transact(async (tx, name, args) => {
					const known = getMutator(mutators, name);
					// The generic missing-mutator error echoes the submitted name.
					if (!known) {
						if (name.startsWith("private"))
							throw new MutatorError("denied", "access denied");
						rejectPrivateMutationId(mutation.args, true);
					} else
						assertPrivateCall(
							PRIVATE_MUTATORS,
							known.mutatorName,
							name,
							caller.kind,
						);
					const m = (known ?? mustGetMutator(mutators, name)) as {
						fn: (a: {
							tx: unknown;
							ctx: { id: string };
							args: unknown;
						}) => Promise<void>;
					};
					const isPrivate = known && PRIVATE_MUTATORS.has(known.mutatorName);
					const execute = () =>
						withQueuedEvents(tx.dbTransaction.wrappedTransaction, () =>
							withZeroUserContext(tx as Transaction<Schema>, ctx.id, () =>
								m.fn({ tx, ctx, args }),
							),
						);
					if (isPrivate)
						await executePrivateMutation(
							known.mutatorName,
							mutation.args.length,
							execute,
						);
					else await execute();
				});
			},
			request,
			userID: ctx.id,
		});
		if (
			"kind" in result &&
			result.kind === "PushFailed" &&
			result.reason === "parse"
		) {
			const { kind, origin, reason, mutationIDs } = result;
			return Response.json({
				kind,
				origin,
				reason,
				mutationIDs,
				message: "Invalid Zero push",
			});
		}
		return result instanceof Response ? result : Response.json(result);
	});

// Prod (SERVE_STATIC_DIR set): serve the built web same-origin so web and API
// share one port (no CORS/trustedOrigins needed). The earlier error handler
// answers unknown API routes before the static fallback runs.
// SPA fallback: unknown non-API GETs return index.html for client-side routing.
// Dev leaves SERVE_STATIC_DIR unset and vite serves the web.
const staticDir = process.env.SERVE_STATIC_DIR;
const app = staticDir
	? routes.onError(async ({ code, request }) => {
			if (code !== "NOT_FOUND") return;
			const { pathname } = new URL(request.url);
			const rel = pathname.replace(/^\/+/, "");
			if (rel) {
				const asset = Bun.file(join(staticDir, rel));
				if (await asset.exists()) {
					return new Response(asset, {
						headers: { "content-type": asset.type },
					});
				}
			}
			// SPA fallback: unknown non-API GET -> client-side routing.
			const index = Bun.file(join(staticDir, "index.html"));
			return new Response(index, {
				headers: { "content-type": index.type },
			});
		})
	: routes;

if (import.meta.main) {
	resolveDiscoveryMode(process.env);
	if (e2eEnabled()) await verifyAttachmentStorage(attachmentConfig);
	const authContext = await auth.$context;
	await verifyStoredJwks(
		pool,
		authContext.secretConfig,
		process.env.DITERO_ENCRYPTION_KEY
			? createFieldKeyRing({
					current: process.env.DITERO_ENCRYPTION_KEY,
					next: process.env.DITERO_ENCRYPTION_KEY_NEXT,
				})
			: undefined,
	);

	const jobs: Cron[] = [];
	const stopBackground: (() => void | Promise<void>)[] = [];
	if (process.env.NODE_ENV === "production") {
		await verifyRuntimeDatabaseRole(pool);
		await verifyZeroShardAccess(pool, zeroShardSchema(process.env));
	}
	await verifyPrivateWorkspaceConfig(pool);
	// Validated here so a malformed SMTP setting fails at boot rather than on the
	// first reminder. Absent config is legal: it disables the email channel.
	if (mailConfig(process.env) === null) {
		console.log("ditero: no DITERO_SMTP_HOST, email channel disabled");
	}
	await warnNotificationChannelState(db);
	// A replica can be run purely as a request server, with the notification
	// scan/drain/poll loops off (DITERO_BACKGROUND_JOBS=0). The pipeline is
	// leader-elected and multi-replica by design, so this changes nothing about
	// correctness; it is for a deployment that wants dedicated worker replicas,
	// or an auxiliary API replica that must not touch the shared outbox.
	if (process.env.DITERO_BACKGROUND_JOBS !== "0") {
		// Every replica starts one; the advisory lock elects the leader per tick.
		// Timing is validated here so a bad interval fails at boot, not at 03:00.
		// The scheduler filters task ancestry and reminder IDs in both scans.
		jobs.push(startScheduler(db, pool));
		// Reuses the scheduler's advisory-lock mechanism under a distinct key:
		// remote object-store latency must never hold the reminder leader hostage.
		// The attachment scan and locked row lookup both filter the stored scope.
		jobs.push(startAttachmentSweep(pool, attachmentStore));
		// Leader-elected like the scan: a periodic table sweep, not a
		// request-driven event.
		// Overdue candidates are filtered before the scan limit.
		jobs.push(startOverdueSweep(db, pool));
		// Prunes the refusal ledger by age. Its recorder excludes private edits.
		jobs.push(startRefusedEditSweep(pool));
		// Filters grant notices by membership and workspace before the retry limit.
		jobs.push(startGrantNoticeRetry(db));
		// Leader-elected too, under its own key: Telegram hands an update to
		// whichever poller asks first, so a second one consumes acks away. In
		// webhook mode it registers the listener with each bot instead of polling.
		// Both routes redeem acknowledgements through the task scope check.
		const telegram = startTelegramPoller(db, pool);
		stopBackground.push(() => telegram.stop());
		// The drain runs on every replica (claims are mediated by SKIP LOCKED).
		// ackBaseUrl is null when no public origin is configured, which disables
		// the ack action rather than minting a link no push client can follow.
		// The worker filters the scope when claiming, completing and pruning rows.
		const timing = workerTiming(process.env);
		jobs.push(
			startWorker(
				db,
				createSendFn({
					database: db,
					allowedPrivateCIDRs: notifyAllowedPrivateCIDRs(
						process.env.DITERO_NOTIFY_ALLOWED_PRIVATE_CIDRS,
					),
					deadlineMs: timing.adapterDeadlineMs,
					ackBaseUrl: ackBaseUrl(process.env),
				}),
				process.env,
				timing,
			),
		);
	}
	const relay = pushConfiguration()["fcm-relay"],
		relayRing = channelKeyRing();
	// Relay recovery uses only native session and registration authority.
	if (relay && relayRing)
		stopBackground.push(
			startRelayRecovery(
				pool,
				relayRing,
				relay,
				notifyAllowedPrivateCIDRs(
					process.env.DITERO_NOTIFY_ALLOWED_PRIVATE_CIDRS,
				),
			),
		);
	app.listen(PORT);
	const server = app.server;
	if (!server) throw new Error("HTTP server did not start");
	const shutdown = createShutdown({
		server,
		jobs,
		stopBackground,
		closeDatabase: () => pool.end(),
	});
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	console.log(`ditero api on :${PORT}`);
}

export type App = typeof app;
export { app };
