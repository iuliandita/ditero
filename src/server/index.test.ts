import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { privateWorkspacePolicy } from "../config/private-workspaces.ts";

let app: typeof import("./index.ts").app;
let pool: typeof import("../db/client.ts").pool | undefined;

beforeAll(async () => {
	process.env.BETTER_AUTH_URL = "http://localhost:3000";
	process.env.BETTER_AUTH_SECRET = "unit-test-better-auth-secret";
	process.env.DITERO_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
	({ pool } = await import("../db/client.ts"));
	({ app } = await import("./index.ts"));
});

afterAll(async () => {
	await pool?.end();
});

describe("Zero endpoint authentication", () => {
	test.each([
		"query",
		"mutate",
	])("rejects unauthenticated %s requests with 401", async (endpoint) => {
		const response = await app.handle(
			new Request(`http://localhost/api/zero/${endpoint}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
		);
		expect(response.status).toBe(401);
	});
});

// Keep these lists explicit even when routes share a plugin or handler. A
// newly registered method needs its own classification.
const guardedContentRoutes = `
ALL /api/auth/*
DELETE /api/calendar-feeds/:id
DELETE /api/v1/folders/:id
DELETE /api/v1/lists/:id
DELETE /api/v1/tasks/:id
DELETE /api/v1/tasks/:id/comments/:commentId
DELETE /api/v1/webhooks/:id
GET /api/account/deletion-preview
GET /api/attachments/:id/download
GET /api/attachments/:id/thumbnail
GET /api/calendar-feeds
GET /api/e2e/grants/mine
GET /api/e2e/grants/pending
GET /api/e2e/keys/mine
GET /api/e2e/members/:workspaceId/keys
GET /api/e2e/provision/pending
GET /api/native/attachments/:id/download
GET /api/native/attachments/:id/thumbnail
GET /api/native/e2e/grants/mine
GET /api/native/e2e/grants/pending
GET /api/native/e2e/keys/mine
GET /api/native/e2e/members/:workspaceId/keys
GET /api/native/e2e/provision/pending
GET /api/native/portability/export
GET /api/native/portability/import/jobs
GET /api/native/portability/import/plans/:id/attachment-migrations
GET /api/native/portability/import/plans/:id/attachment-parents
GET /api/native/portability/import/plans/:id/attachment-reservations
GET /api/portability/export
GET /api/portability/import/plans/:id
GET /api/portability/import/plans/:id/attachment-migrations
GET /api/portability/import/plans/:id/attachment-parents
GET /api/portability/import/plans/:id/attachment-reservations
GET /api/portability/import/plans/:id/run
GET /api/portability/import/sources
GET /api/portability/import/tasks/:taskId/activation-review
GET /api/tasks/history
GET /api/users/lookup
GET /api/v1/calendar-feeds/:secret/calendar.ics
GET /api/v1/calendar.ics
GET /api/v1/dashboards
GET /api/v1/dashboards/:id
GET /api/v1/folders
GET /api/v1/folders/:id
GET /api/v1/folders/:id/observation
GET /api/v1/labels
GET /api/v1/labels/:id
GET /api/v1/lists
GET /api/v1/lists/:id
GET /api/v1/lists/:id/deletion-observation
GET /api/v1/lists/:id/observation
GET /api/v1/people
GET /api/v1/people/:id
GET /api/v1/tasks
GET /api/v1/tasks/:id
GET /api/v1/tasks/:id/comments
GET /api/v1/tasks/:id/comments/:commentId/observation
GET /api/v1/tasks/:id/deletion-observation
GET /api/v1/tasks/:id/observation
GET /api/v1/tasks/:id/placement-observation
GET /api/v1/tasks/:id/relationships
GET /api/v1/views
GET /api/v1/views/:id
GET /api/v1/webhooks
GET /api/v1/workspaces
GET /api/v1/workspaces/:id
PATCH /api/v1/folders/:id
PATCH /api/v1/lists/:id
PATCH /api/v1/tasks/:id
PATCH /api/v1/tasks/:id/comments/:commentId
PATCH /api/v1/tasks/:id/placement
PATCH /api/v1/tasks/:id/relationships
POST /api/account/delete
POST /api/account/managed
POST /api/attachments/:id/thumbnail
POST /api/attachments/:id/upload
POST /api/attachments/abort
POST /api/attachments/delete
POST /api/attachments/finalize
POST /api/attachments/reserve
POST /api/calendar-feeds
POST /api/e2e/grants
POST /api/e2e/grants/fail
POST /api/e2e/grants/request
POST /api/e2e/identity/rotate
POST /api/e2e/provision
POST /api/e2e/workspaces/:workspaceId/rotate
POST /api/invite/accept
POST /api/invite/claim
POST /api/invite/create
POST /api/invite/finalize
POST /api/invite/grant
POST /api/invite/preview
POST /api/invite/verify-email
POST /api/membership/role
POST /api/native/attachments/:id/thumbnail
POST /api/native/attachments/:id/upload
POST /api/native/attachments/abort
POST /api/native/attachments/delete
POST /api/native/attachments/finalize
POST /api/native/attachments/reserve
POST /api/native/e2e/grants
POST /api/native/e2e/grants/fail
POST /api/native/e2e/grants/request
POST /api/native/e2e/identity/rotate
POST /api/native/e2e/provision
POST /api/native/e2e/workspaces/:workspaceId/rotate
POST /api/native/portability/import/plans/:id/attachment-recoveries
POST /api/native/portability/import/plans/:id/attachment-reservations
POST /api/native/push/desktop/poll
POST /api/native/push/desktop/receipt
POST /api/native/push/open
POST /api/notifications/ack/:token
POST /api/notifications/discord/interactions
POST /api/notifications/slack/interactions
POST /api/notifications/telegram/webhook
POST /api/portability/import/plans
POST /api/portability/import/plans/:id/apply
POST /api/portability/import/plans/:id/attachment-recoveries
POST /api/portability/import/plans/:id/attachment-reservations
POST /api/portability/import/plans/:id/discard
POST /api/portability/import/sources/:id/discard
POST /api/portability/import/tasks/:taskId/finish
POST /api/v1/folders
POST /api/v1/lists
POST /api/v1/tasks
POST /api/v1/tasks/:id/comments
POST /api/v1/tasks/:id/complete
POST /api/v1/webhooks
POST /api/v1/webhooks/:id/deliveries
POST /api/zero/mutate
POST /api/zero/query
`
	.trim()
	.split("\n");

const routesWithoutContentReferences = `
DELETE /api/personal-access-tokens/:id
GET /api/attachments/config
GET /api/config
GET /api/e2e/identity
GET /api/e2e/identity/recovery
GET /api/native/attachments/config
GET /api/native/e2e/identity
GET /api/native/e2e/identity/recovery
GET /api/native/grants/preview
GET /api/native/profile
GET /api/native/push/config
GET /api/native/push/desktop/config
GET /api/native/session
GET /api/native/token
GET /api/notifications/channels
GET /api/personal-access-tokens
GET /api/v1/me
GET /api/v1/openapi.json
GET /api/v1/setup-status
GET /health
OPTIONS /
OPTIONS /*
OPTIONS /api/notifications/ack/:token
POST /api/bootstrap
POST /api/e2e/enroll
POST /api/e2e/rewrap
POST /api/native/bootstrap
POST /api/native/e2e/enroll
POST /api/native/e2e/rewrap
POST /api/native/grants
POST /api/native/grants/approve
POST /api/native/grants/exchange
POST /api/native/push/desktop/register
POST /api/native/push/desktop/unregister
POST /api/native/push/register
POST /api/native/push/relay/activate
POST /api/native/push/relay/cancel
POST /api/native/push/relay/offer
POST /api/native/push/relay/update
POST /api/native/push/unregister
POST /api/native/session/revoke
POST /api/notifications/channel
POST /api/notifications/channel/delete
POST /api/notifications/channel/test
POST /api/personal-access-tokens
`
	.trim()
	.split("\n");

// These routes use receipt IDs in the refusal ledger. The Zero refusal recorder
// rejects reserved mutation arguments before saving standard authored text.
// The list's query variant returns private content only under browser authority.
const recordedStandardEdits = [
	"GET /api/refused-edits",
	"POST /api/refused-edits/dismiss",
];

const guardedPrivateContentRoutes = [
	"GET /api/e2e/private-workspaces/keys",
	"POST /api/e2e/private-workspaces",
	"POST /api/refused-edits/private/dismiss",
];

test("every registered HTTP method and path has a content classification", () => {
	const classified = [
		...guardedContentRoutes,
		...(privateWorkspacePolicy().open ? guardedPrivateContentRoutes : []),
		...routesWithoutContentReferences,
		...recordedStandardEdits,
	];
	expect(
		app.routes.map(({ method, path }) => `${method} ${path}`).sort(),
	).toEqual(classified.sort());
});
