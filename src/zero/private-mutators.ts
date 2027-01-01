import { defineMutator, type Transaction } from "@rocicorp/zero";
import type { z } from "zod";
import {
	type PrivateMutationName,
	parsePrivateEdit,
	privateMutationInputs,
} from "../domain/private-mutation-input.ts";
import { initialRRule } from "../domain/recurrence.ts";
import {
	assertPrivateGraph,
	lockPrivateWrite,
	PrivateWriteError,
} from "./private-authority.ts";
import { type Schema, zql } from "./schema.gen.ts";
import {
	childrenFirst,
	suppliedFields,
	taskSchedulePatch,
} from "./task-write-fields.ts";

type Tx = Transaction<Schema>;
type PrivateInput<Name extends PrivateMutationName> = z.infer<
	(typeof privateMutationInputs)[Name]
>;

function definePrivateMutator<Name extends PrivateMutationName>(
	name: Name,
	execute: (tx: Tx, actorId: string, args: PrivateInput<Name>) => Promise<void>,
) {
	return {
		...defineMutator<PrivateInput<Name>>(async ({ tx, ctx, args }) => {
			const input = parsePrivateEdit(name, args);
			if (!input) throw new PrivateWriteError("input");
			await lockPrivateWrite(tx, ctx.id, input);
			await execute(tx, ctx.id, input);
		}),
		inputSchema: privateMutationInputs[name],
	};
}

// PostgreSQL's to_timestamp takes a double, so a far-off date reads back up to
// about a millisecond away from the one written.
const TIMES: ReadonlySet<string> = new Set(["dueAt", "recurrenceAnchorAt"]);
function sameStored(column: string, actual: unknown, expected: unknown) {
	return TIMES.has(column) &&
		typeof actual === "number" &&
		typeof expected === "number"
		? Math.abs(actual - expected) < 2
		: (actual ?? null) === expected;
}

function requireCreatedState<T extends object>(
	actual: T | undefined,
	expected: Partial<T>,
): void {
	if (
		!actual ||
		Object.entries(expected).some(
			([column, value]) =>
				!sameStored(column, actual[column as keyof T], value),
		)
	)
		throw new PrivateWriteError("conflict");
}

export const privateList = {
	create: definePrivateMutator(
		"privateList.create",
		async (tx, actorId, args) => {
			const { id, workspaceId, title, kind, sortKey } = args;
			const { list } = await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "list",
				action: "create",
				id,
			});
			const row = {
				id,
				workspaceId,
				title,
				kind,
				sortKey,
				ownerId: actorId,
				completedDisplay: "sink" as const,
				folderId: null,
				icon: null,
			};
			if (!list) await tx.mutate.list.insert(row);
			requireCreatedState(await tx.run(zql.list.where("id", id).one()), row);
		},
	),
	update: definePrivateMutator(
		"privateList.update",
		async (tx, actorId, args) => {
			const { id, workspaceId, keyVersion: _, ...patch } = args;
			await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "list",
				action: "update",
				id,
			});
			await tx.mutate.list.update({ id, ...suppliedFields(patch) });
		},
	),
	delete: definePrivateMutator(
		"privateList.delete",
		async (tx, actorId, args) => {
			const { id, workspaceId } = args;
			const { tasks } = await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "list",
				action: "delete",
				id,
			});
			for (const { id } of childrenFirst(tasks))
				await tx.mutate.task.delete({ id });
			await tx.mutate.list.delete({ id });
		},
	),
};

export const privateTask = {
	create: definePrivateMutator(
		"privateTask.create",
		async (tx, actorId, args) => {
			const { id, workspaceId, listId, title, sortKey } = args;
			const parentId = args.parentId ?? null;
			const { list, task } = await assertPrivateGraph(
				tx,
				actorId,
				workspaceId,
				{
					table: "task",
					action: "create",
					id,
					listId,
					parentId,
				},
			);
			const now = Date.now();
			const rrule = initialRRule(list.kind, parentId);
			const dueAt = args.dueAt ?? null;
			const recurrenceAnchorAt = rrule
				? (dueAt ?? task?.createdAt ?? task?.recurrenceAnchorAt ?? now)
				: null;
			const row = {
				id,
				listId,
				title,
				sortKey,
				parentId,
				dueAt,
				dueAllDay: args.dueAllDay ?? false,
				priority: args.priority ?? 0,
				notes: args.notes ?? null,
				quantity: args.quantity ?? null,
				unit: args.unit ?? null,
				category: args.category ?? null,
				done: false,
				hasImportActivation: false,
				completedAt: null,
				rrule,
				recurrenceAnchorAt,
				recurrenceConsumed: rrule ? 0 : null,
				recurrenceRelative: false,
				reminderTime: null,
				fallbackUserId: null,
				repeatEveryMin: null,
				maxRepeats: null,
				urgent: false,
			};
			if (!task)
				await tx.mutate.task.insert({
					...row,
					createdAt: tx.location === "server" ? now : null,
				});
			requireCreatedState(await tx.run(zql.task.where("id", id).one()), row);
		},
	),
	update: definePrivateMutator(
		"privateTask.update",
		async (tx, actorId, args) => {
			const { id, workspaceId, keyVersion: _, ...patch } = args;
			const { task } = await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "task",
				action: "update",
				id,
			});
			if (!task) throw new PrivateWriteError("conflict");
			const schedule = taskSchedulePatch(task, patch, Date.now());
			if (task.done && (patch.done === false || schedule.reset))
				throw new PrivateWriteError("reopen");
			await tx.mutate.task.update({
				id,
				...suppliedFields(patch),
				...(schedule.changed ? schedule.state : {}),
			});
		},
	),
	move: definePrivateMutator("privateTask.move", async (tx, actorId, args) => {
		const { id, workspaceId, listId, sortKey } = args;
		const { task, tasks } = await assertPrivateGraph(tx, actorId, workspaceId, {
			table: "task",
			action: "move",
			id,
			listId,
		});
		if (task?.listId !== listId)
			for (const { id } of tasks) await tx.mutate.task.update({ id, listId });
		await tx.mutate.task.update({ id, listId, sortKey });
	}),
	delete: definePrivateMutator(
		"privateTask.delete",
		async (tx, actorId, args) => {
			const { id, workspaceId } = args;
			const { tasks } = await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "task",
				action: "delete",
				id,
			});
			for (const { id } of tasks) await tx.mutate.task.delete({ id });
			await tx.mutate.task.delete({ id });
		},
	),
};
