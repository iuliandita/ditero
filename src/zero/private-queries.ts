import {
	type Condition,
	type CorrelatedSubquery,
	defineQuery,
	type Query,
} from "@rocicorp/zero";
import { z } from "zod";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";
import { PRIVATE_ROW_ID } from "../domain/private-workspace.ts";
import {
	completionRecordedAt,
	latestCompletionEvent,
	pageCompletionEvents,
} from "./completion-event-queries.ts";
import type { AuthCtx } from "./queries.ts";
import { type Schema, zql } from "./schema.gen.ts";

const noArgs = z.undefined();
const taskId = z.string().regex(PRIVATE_ROW_ID);

// Match both keys without adding a relationship to the synced schema.
function canonicalSeat(
	condition: Condition,
	correlation: CorrelatedSubquery["correlation"],
): Condition {
	if (condition.type !== "correlatedSubquery")
		throw new Error("Expected a private owner seat relationship");
	return { ...condition, related: { ...condition.related, correlation } };
}

function ownerSeat(query: Query<"membership", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "LIKE", PRIVATE_ID_PATTERN)
		.where("userId", ctx.id)
		.where("role", "owner");
}

function ownPrivateWorkspace(query: Query<"workspace", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "LIKE", PRIVATE_ID_PATTERN)
		.where("kind", "shared")
		.where("ownerId", ctx.id)
		.where(({ exists }) =>
			// Flipping the join would collapse the two membership keys into one.
			canonicalSeat(
				exists("memberships", (seat) => ownerSeat(seat, ctx), { flip: false }),
				{ parentField: ["id", "id"], childField: ["workspaceId", "id"] },
			),
		);
}

function ownPrivateList(query: Query<"list", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "LIKE", PRIVATE_ID_PATTERN)
		.where("ownerId", ctx.id)
		.where("folderId", "IS", null)
		.whereExists("workspace", (workspace) =>
			ownPrivateWorkspace(workspace, ctx),
		);
}

function ownPrivateTask(query: Query<"task", Schema>, ctx: AuthCtx) {
	return query
		.where("id", "LIKE", PRIVATE_ID_PATTERN)
		.whereExists("list", (list) => ownPrivateList(list, ctx))
		.where(({ or, cmp }) =>
			or(
				cmp("parentId", "IS", null),
				cmp("parentId", "LIKE", PRIVATE_ID_PATTERN),
			),
		);
}

function privateCompletionEvents(id: string, ctx: AuthCtx) {
	return zql.taskCompletionEvent
		.where("taskId", id)
		.whereExists("task", (task) => ownPrivateTask(task, ctx));
}

export const privateQueries = {
	privateWorkspaces: {
		mine: defineQuery(noArgs, ({ ctx }) =>
			ownPrivateWorkspace(zql.workspace, ctx),
		),
	},
	privateMemberships: {
		// The workspace must have a canonical seat with this row's primary key.
		mine: defineQuery(noArgs, ({ ctx }) =>
			ownerSeat(zql.membership, ctx).where(({ exists }) =>
				canonicalSeat(
					exists("workspace", (workspace) =>
						ownPrivateWorkspace(workspace, ctx),
					),
					{
						parentField: ["id"],
						childField: ["id"],
					},
				),
			),
		),
	},
	privateLists: {
		mine: defineQuery(noArgs, ({ ctx }) => ownPrivateList(zql.list, ctx)),
	},
	privateTasks: {
		mine: defineQuery(noArgs, ({ ctx }) => ownPrivateTask(zql.task, ctx)),
	},
	privateHabitLogs: {
		mine: defineQuery(noArgs, ({ ctx }) =>
			zql.habitLog
				.where("id", "LIKE", PRIVATE_ID_PATTERN)
				.whereExists("habit", (task) => ownPrivateTask(task, ctx))
				.related("completer"),
		),
	},
	privateKarmaEvents: {
		mine: defineQuery(noArgs, ({ ctx }) =>
			zql.karmaEvent
				.where("userId", ctx.id)
				.where("id", "LIKE", PRIVATE_ID_PATTERN),
		),
	},
	privateTaskCompletionEvents: {
		latest: defineQuery(
			z.strictObject({ taskId, habitDate: z.iso.date().nullable() }),
			({ args, ctx }) =>
				latestCompletionEvent(
					privateCompletionEvents(args.taskId, ctx),
					args.habitDate,
				),
		),
		page: defineQuery(
			z.strictObject({
				taskId,
				cursor: z
					.strictObject({ recordedAt: completionRecordedAt, id: z.uuid() })
					.nullable(),
			}),
			({ args, ctx }) =>
				pageCompletionEvents(
					privateCompletionEvents(args.taskId, ctx),
					args.cursor,
				),
		),
	},
};
