import { defineMutator, type Transaction } from "@rocicorp/zero";
import type { z } from "zod";
import { MutatorError } from "../domain/mutator-error.ts";
import {
	isCurrentOccurrence,
	plausibleActionTime,
} from "../domain/occurrence.ts";
import {
	type PrivateMutationName,
	parsePrivateEdit,
	privateMutationInputs,
} from "../domain/private-mutation-input.ts";
import { markRefused } from "../domain/private-refusal.ts";
import { initialRRule } from "../domain/recurrence.ts";
import {
	applyHabitChange,
	applyOccurrenceSkip,
	applyTaskCompletion,
	revokePrivateTaskKarma,
} from "./completion-writes.ts";
import {
	assertPrivateGraph,
	lockPrivateWrite,
	PrivateWriteError,
} from "./private-authority.ts";
import { type Schema, zql } from "./schema.gen.ts";
import { appendZeroCompletionEvent } from "./task-completion-history.ts";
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
	execute: (
		tx: Tx,
		actorId: string,
		args: PrivateInput<Name>,
		clock: { now: number; actionAt: number },
	) => Promise<void>,
) {
	return {
		...defineMutator<PrivateInput<Name>>(async ({ tx, ctx, args }) => {
			try {
				const input = parsePrivateEdit(name, args);
				if (!input) throw new PrivateWriteError("input");
				await lockPrivateWrite(tx, ctx.id, input);
				const now = Date.now();
				// A browser can replay with a corrected clock. Only the server
				// substitutes receipt time for a bad device clock.
				const actedAt = "actedAt" in input ? input.actedAt : now;
				const actionAt =
					tx.location === "server" && !plausibleActionTime(actedAt, now)
						? now
						: actedAt;
				await execute(tx, ctx.id, input, { now, actionAt });
			} catch (error) {
				// Whatever a private mutator refuses on purpose has one of these types.
				if (
					tx.location === "client" &&
					(error instanceof PrivateWriteError || error instanceof MutatorError)
				)
					throw markRefused(error);
				throw error;
			}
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

async function deletePrivateTasks(tx: Tx, ids: readonly string[]) {
	// PostgreSQL cascades these rows. The replica must do the same so a
	// queued delete followed by ID reuse cannot inherit a prior occurrence.
	if (tx.location === "client" && ids.length > 0) {
		const logs = await tx.run(zql.habitLog.where("habitId", "IN", ids));
		for (const { id } of logs) await tx.mutate.habitLog.delete({ id });
		const events = await tx.run(
			zql.taskCompletionEvent.where("taskId", "IN", ids),
		);
		for (const { id } of events)
			await tx.mutate.taskCompletionEvent.delete({ id });
	}
	for (const id of ids) await tx.mutate.task.delete({ id });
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
			await deletePrivateTasks(
				tx,
				childrenFirst(tasks).map(({ id }) => id),
			);
			await tx.mutate.list.delete({ id });
		},
	),
};

export const privateTask = {
	create: definePrivateMutator(
		"privateTask.create",
		async (tx, actorId, args, { now, actionAt }) => {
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
			const rrule = initialRRule(list.kind, parentId);
			const dueAt = args.dueAt ?? null;
			const recurrenceAnchorAt = rrule
				? (dueAt ?? task?.recurrenceAnchorAt ?? task?.createdAt ?? actionAt)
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
		async (tx, actorId, args, { now, actionAt }) => {
			const { id, workspaceId, keyVersion: _, actedAt, done, ...patch } = args;
			const { task } = await assertPrivateGraph(tx, actorId, workspaceId, {
				table: "task",
				action: "update",
				id,
			});
			if (!task) throw new PrivateWriteError("task");
			// The series starts when the device says, even by a wrong clock. Its
			// queued completions name that start, so the server must not change it.
			const schedule = taskSchedulePatch(task, patch, actedAt);
			const resetsRepeat = schedule.reset && task.rrule != null;
			const reopens = task.done && (done === false || resetsRepeat);
			if (
				task.done &&
				schedule.rrule !== null &&
				((schedule.changed && !reopens) ||
					(!schedule.changed && done === false))
			)
				throw new PrivateWriteError("reopen");
			await tx.mutate.task.update({
				id,
				...suppliedFields(patch),
				...(schedule.changed ? schedule.state : {}),
				...(reopens ? { done: false, completedAt: null } : {}),
			});
			if (!reopens) return;
			await revokePrivateTaskKarma(tx, actorId, task, now);
			await appendZeroCompletionEvent(tx, {
				taskId: id,
				actorUserId: actorId,
				recordedAt: actionAt,
				origin: "member_mutation",
				action: "reopen",
				beforeDueAt: task.dueAt ?? null,
				beforeDueAllDay: task.dueAllDay ?? false,
				beforeDone: true,
				afterDueAt:
					patch.dueAt === undefined ? (task.dueAt ?? null) : patch.dueAt,
				afterDone: false,
			});
		},
	),
	complete: definePrivateMutator(
		"privateTask.complete",
		async (tx, actorId, { id, workspaceId, occurrence }, { now, actionAt }) => {
			const { list, task } = await assertPrivateGraph(
				tx,
				actorId,
				workspaceId,
				{
					table: "task",
					action: "update",
					id,
				},
			);
			if (!task) throw new PrivateWriteError("task");
			// Like completing a finished task: someone was faster, or the schedule
			// changed since the user acted.
			if (!isCurrentOccurrence(task, occurrence)) return;
			await applyTaskCompletion(
				tx,
				actorId,
				task,
				list.kind,
				now,
				"private",
				actionAt,
			);
		},
	),
	skipOccurrence: definePrivateMutator(
		"privateTask.skipOccurrence",
		async (tx, actorId, { id, workspaceId, occurrence }, { now, actionAt }) => {
			const { list, task } = await assertPrivateGraph(
				tx,
				actorId,
				workspaceId,
				{
					table: "task",
					action: "update",
					id,
				},
			);
			if (!task) throw new PrivateWriteError("task");
			if (!isCurrentOccurrence(task, occurrence)) return;
			await applyOccurrenceSkip(
				tx,
				actorId,
				task,
				list.kind,
				now,
				"private",
				actionAt,
			);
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
			await deletePrivateTasks(tx, [...tasks.map(({ id }) => id), id]);
		},
	),
};

async function applyPrivateHabitChange(
	tx: Tx,
	actorId: string,
	{ habitId, date, workspaceId }: PrivateInput<"privateHabit.unlog">,
	{ now, actionAt }: { now: number; actionAt: number },
	status: "done" | "skipped" | null,
) {
	const { list, task } = await assertPrivateGraph(tx, actorId, workspaceId, {
		table: "task",
		action: "update",
		id: habitId,
	});
	if (!task) throw new PrivateWriteError("task");
	const existing = await tx.run(
		zql.habitLog.where("habitId", habitId).where("date", date).one(),
	);
	if (existing?.completedBy != null && existing.completedBy !== actorId)
		throw new PrivateWriteError("conflict");
	await applyHabitChange(
		tx,
		actorId,
		task,
		list.kind,
		existing,
		date,
		status,
		now,
		"private",
		actionAt,
	);
}

export const privateHabit = {
	log: definePrivateMutator("privateHabit.log", (tx, actorId, args, clock) =>
		applyPrivateHabitChange(tx, actorId, args, clock, args.status),
	),
	unlog: definePrivateMutator(
		"privateHabit.unlog",
		(tx, actorId, args, clock) =>
			applyPrivateHabitChange(tx, actorId, args, clock, null),
	),
};
