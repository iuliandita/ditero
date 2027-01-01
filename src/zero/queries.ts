// Read-permission queries (synced queries).
// Enforcement runs server-side in the /api/zero/query endpoint, which authenticates
// the JWT and passes ctx = { id }. zero-cache only ever syncs what these return.
import {
	defineQueries,
	defineQuery,
	type ExpressionBuilder,
	type Query,
} from "@rocicorp/zero";
import { z } from "zod";
import { COMPLETION_HISTORY_PAGE_SIZE } from "../domain/completion-history.ts";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";
import { type Schema, zql } from "./schema.gen.ts";

export type AuthCtx = { id: string };

declare module "@rocicorp/zero" {
	interface DefaultTypes {
		context: AuthCtx;
	}
}

function standardMembership(query: Query<"membership", Schema>) {
	return query.where("id", "NOT LIKE", PRIVATE_ID_PATTERN);
}

// Visible when the user has a membership in the owning workspace (design 2.20:
// cross-workspace by construction). Reused by every workspace-scoped table; the
// `workspace` relationship is identical across them, so widen to one concrete
// table to share a single check shape.
const workspaceVisible =
	(ctx: AuthCtx) =>
	<
		T extends
			| "attachment"
			| "dashboard"
			| "folder"
			| "label"
			| "list"
			| "membership"
			| "template"
			| "view",
	>(
		eb: ExpressionBuilder<T, Schema>,
	) =>
		(eb as ExpressionBuilder<"list", Schema>).exists("workspace", (w) =>
			w
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.whereExists("memberships", (m) =>
					standardMembership(m).where("userId", ctx.id),
				),
		);

function visibleList(query: Query<"list", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
		.where(workspaceVisible(ctx));
}

// Subtasks share their list's namespace. The database reserves parent IDs
// too, so checking task and list identity needs no extra self-join.
function visibleTask(query: Query<"task", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
		.whereExists("list", (list) => visibleList(list, ctx));
}

export const queries = defineQueries({
	workspaces: {
		// A workspace is visible when the user has a membership in it.
		mine: defineQuery(({ ctx }) =>
			zql.workspace
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.whereExists("memberships", (m) =>
					standardMembership(m).where("userId", ctx.id),
				),
		),
	},
	lists: {
		mine: defineQuery(({ ctx }) =>
			visibleList(zql.list, ctx).where(({ or, cmp }) =>
				or(
					cmp("folderId", "IS", null),
					cmp("folderId", "NOT LIKE", PRIVATE_ID_PATTERN),
				),
			),
		),
	},
	attachments: {
		mine: defineQuery(({ ctx }) =>
			zql.attachment
				.where("state", "committed")
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where("parentId", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where(workspaceVisible(ctx)),
		),
	},
	folders: {
		mine: defineQuery(({ ctx }) =>
			zql.folder
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where(workspaceVisible(ctx)),
		),
	},
	labels: {
		mine: defineQuery(({ ctx }) =>
			zql.label
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where(workspaceVisible(ctx)),
		),
	},
	templates: {
		mine: defineQuery(({ ctx }) =>
			zql.template
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where(workspaceVisible(ctx)),
		),
	},
	tasks: {
		mine: defineQuery(({ ctx }) => visibleTask(zql.task, ctx)),
	},
	taskCompletionEvents: {
		latest: defineQuery(
			z
				.object({
					taskId: z.string(),
					habitDate: z
						.string()
						.regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
						.nullable(),
				})
				.strict(),
			({ args, ctx }) => {
				let latest = zql.taskCompletionEvent
					.where("taskId", args.taskId)
					.whereExists("task", (task) => visibleTask(task, ctx));
				latest =
					args.habitDate === null
						? latest.where("habitDate", "IS", null)
						: latest.where("habitDate", args.habitDate);
				return latest
					.orderBy("recordedAt", "desc")
					.orderBy("id", "desc")
					.limit(1)
					.related("actor");
			},
		),
		page: defineQuery(
			z
				.object({
					taskId: z.string(),
					cursor: z
						.object({
							recordedAt: z
								.number()
								.int()
								.min(-210_866_803_200_000)
								.max(8_640_000_000_000_000),
							id: z.string(),
						})
						.strict()
						.nullable(),
				})
				.strict(),
			({ args, ctx }) => {
				let page = zql.taskCompletionEvent
					.where("taskId", args.taskId)
					.whereExists("task", (task) => visibleTask(task, ctx));
				const cursor = args.cursor;
				if (cursor) {
					page = page.where(({ or, and, cmp }) =>
						or(
							cmp("recordedAt", "<", cursor.recordedAt),
							and(
								cmp("recordedAt", "=", cursor.recordedAt),
								cmp("id", "<", cursor.id),
							),
						),
					);
				}
				return page
					.orderBy("recordedAt", "desc")
					.orderBy("id", "desc")
					.limit(COMPLETION_HISTORY_PAGE_SIZE)
					.related("actor");
			},
		),
	},
	taskLabels: {
		mine: defineQuery(({ ctx }) =>
			zql.taskLabel
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where("labelId", "NOT LIKE", PRIVATE_ID_PATTERN)
				.whereExists("task", (task) => visibleTask(task, ctx)),
		),
	},
	// Only task ID and status are allowlisted; import provenance stays server-side.
	taskImportActivations: {
		mine: defineQuery(({ ctx }) =>
			zql.taskNotificationActivation.whereExists("task", (task) =>
				visibleTask(task, ctx),
			),
		),
	},
	workspaceAccessScopes: {
		own: defineQuery(({ ctx }) =>
			zql.workspaceAccessScope
				.where("userId", ctx.id)
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where("workspaceId", "NOT LIKE", PRIVATE_ID_PATTERN),
		),
	},
	// Co-members: memberships in any workspace the user belongs to. Powers members
	// panel, assignee/mention pickers, and client-side connection derivation.
	memberships: {
		mine: defineQuery(({ ctx }) =>
			standardMembership(zql.membership)
				.where(workspaceVisible(ctx))
				.related("user") // name/image for pickers (drizzle-zero exposes user.id/name/image only)
				.related("workspace"),
		),
	},
	// Invites are management data: visible to owners/admins of the owning workspace.
	// The invitee never reads them via sync -- they redeem by token at the accept
	// endpoint. The role gate is the OR filter below (@rocicorp/zero exposes `and`/
	// `or`/`cmp` on the ExpressionBuilder); dropping it would leak invitee emails.
	invites: {
		forWorkspace: defineQuery(({ ctx }) =>
			zql.invite
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where("status", "pending")
				.where("claimedBy", "IS", null)
				.where(({ or, cmp }) =>
					or(
						cmp("attachTaskId", "IS", null),
						cmp("attachTaskId", "NOT LIKE", PRIVATE_ID_PATTERN),
					),
				)
				.where(({ exists }) =>
					exists("workspace", (w) =>
						w
							.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
							.where(({ exists: e }) =>
								e("memberships", (m) =>
									standardMembership(m).where(({ and, cmp, or }) =>
										and(
											cmp("userId", ctx.id),
											or(cmp("role", "owner"), cmp("role", "admin")),
										),
									),
								),
							),
					),
				),
		),
	},
	assignees: {
		mine: defineQuery(({ ctx }) =>
			zql.taskAssignee
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.whereExists("task", (task) => visibleTask(task, ctx)),
		),
	},
	comments: {
		mine: defineQuery(({ ctx }) =>
			zql.comment
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.whereExists("task", (task) => visibleTask(task, ctx))
				.related("author"),
		),
	},
	// Guardians and their managed users read their own rows; workspace admins
	// also need the markers to reject guardian removal optimistically.
	managedAccounts: {
		mine: defineQuery(({ ctx }) =>
			zql.managedAccount.where(({ or, cmp, exists }) =>
				or(
					cmp("userId", ctx.id),
					cmp("guardianId", ctx.id),
					exists("account", (account) =>
						account.where(({ exists }) =>
							exists("memberships", (member) =>
								standardMembership(member).where(({ exists }) =>
									exists("workspace", (workspace) =>
										workspace
											.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
											.where(({ exists }) =>
												exists("memberships", (actor) =>
													standardMembership(actor)
														.where("userId", ctx.id)
														.where("role", "IN", ["owner", "admin"]),
												),
											),
									),
								),
							),
						),
					),
				),
			),
		),
	},
	// Visibility union: personal views the caller owns (scope personal, gate on
	// ownerId) OR workspace-shared views whose workspace the caller is a member of.
	views: {
		mine: defineQuery(({ ctx }) =>
			zql.view.where("id", "NOT LIKE", PRIVATE_ID_PATTERN).where((eb) => {
				const { or, and, cmp } = eb;
				return or(
					and(
						cmp("scope", "personal"),
						cmp("ownerId", ctx.id),
						or(
							cmp("workspaceId", "IS", null),
							cmp("workspaceId", "NOT LIKE", PRIVATE_ID_PATTERN),
						),
					),
					and(cmp("scope", "workspace"), workspaceVisible(ctx)(eb)),
				);
			}),
		),
	},
	// Same visibility union as views: personal dashboards the caller owns OR
	// workspace-shared dashboards whose workspace the caller is a member of.
	dashboards: {
		mine: defineQuery(
			z
				.object({ workspaceIds: z.array(z.string()).max(1000).optional() })
				.strict()
				.optional(),
			({ args, ctx }) => {
				const workspaceIds = args?.workspaceIds;
				return zql.dashboard
					.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
					.where((eb) => {
						const { or, and, cmp } = eb;
						const personal = and(
							cmp("scope", "personal"),
							cmp("ownerId", ctx.id),
							or(
								cmp("workspaceId", "IS", null),
								cmp("workspaceId", "NOT LIKE", PRIVATE_ID_PATTERN),
							),
						);
						if (workspaceIds?.length === 0) return personal;
						const shared = and(
							cmp("scope", "workspace"),
							...(workspaceIds ? [cmp("workspaceId", "IN", workspaceIds)] : []),
							workspaceVisible(ctx)(eb),
						);
						return or(personal, shared);
					});
			},
		),
	},
	accountSetup: {
		mine: defineQuery(({ ctx }) => zql.accountSetup.where("id", ctx.id)),
	},
	// One pref row per user (id === userId); the caller reads only their own.
	userPrefs: {
		mine: defineQuery(({ ctx }) => zql.userPref.where("id", ctx.id)),
	},
	// A habit-log row's visibility is exactly its parent habit task's visibility:
	// the habit is a task whose list's workspace the caller must be a member of.
	// Mirrors tasks.mine, one relation deeper (habit -> list).
	habitLogs: {
		mine: defineQuery(({ ctx }) =>
			zql.habitLog
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.related("completer")
				.whereExists("habit", (task) => visibleTask(task, ctx)),
		),
	},
	// Per-user karma aggregate; caller reads only their own row (id === userId).
	karma: {
		mine: defineQuery(({ ctx }) => zql.karma.where("userId", ctx.id)),
	},
	// Per-user karma ledger; caller reads only their own events.
	karmaEvents: {
		mine: defineQuery(({ ctx }) =>
			zql.karmaEvent
				.where("userId", ctx.id)
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN),
		),
	},
	// Per-user focus/pomodoro sessions; caller reads only their own.
	focusSessions: {
		mine: defineQuery(({ ctx }) =>
			zql.focusSession
				.where("userId", ctx.id)
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where(({ or, cmp }) =>
					or(
						cmp("taskId", "IS", null),
						cmp("taskId", "NOT LIKE", PRIVATE_ID_PATTERN),
					),
				),
		),
	},
	// Ids of the caller's own server-recorded interval starts (read-only; the
	// start time itself is never synced).
	focusIntervalStarts: {
		mine: defineQuery(({ ctx }) =>
			zql.focusIntervalStart.where("userId", ctx.id),
		),
	},
	// Own-user only. `config` is excluded at the drizzle-zero layer, so it can
	// never reach a client even though the row itself syncs.
	notificationChannels: {
		mine: defineQuery(({ ctx }) =>
			zql.notificationChannel.where("userId", ctx.id),
		),
	},
	// Delivery state is per recipient: the caller reads the rows addressed to them,
	// never a co-assignee's independent escalation state.
	reminderStates: {
		mine: defineQuery(({ ctx }) =>
			zql.reminderState
				.where("recipientUserId", ctx.id)
				.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
				.where("taskId", "NOT LIKE", PRIVATE_ID_PATTERN),
		),
	},
});
