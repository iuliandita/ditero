import type { Transaction } from "@rocicorp/zero";
import { z } from "zod";
import {
	karmaForCompletion,
	karmaForHabit,
	karmaWrite,
} from "../domain/karma.ts";
import { localDay } from "../domain/local-day.ts";
import { MutatorError } from "../domain/mutator-error.ts";
import { PRIVATE_ID_PREFIX } from "../domain/private-id.ts";
import { newPrivateId } from "../domain/private-workspace.ts";
import { randomId } from "../domain/random-id.ts";
import { transitionRecurrence } from "../domain/recurrence.ts";
import { PrivateWriteError } from "./private-authority.ts";
import {
	type HabitLog,
	type List,
	type Schema,
	type Task,
	zql,
} from "./schema.gen.ts";
import { appendZeroCompletionEvent } from "./task-completion-history.ts";

type Tx = Transaction<Schema>;
type Scope = "standard" | "private";

// The public API matches on the messages of the standard errors.
function refusal(
	scope: Scope,
	reason: "repeat" | "habit",
	message: string,
): Error {
	return scope === "private"
		? new PrivateWriteError(reason)
		: new Error(message);
}

function scopedRowId(scope: Scope): string {
	return scope === "private" ? newPrivateId() : randomId();
}

// task_id is a database-only link. A private replica can locate the exact
// synced award using the task ID and its stored completion instant.
async function privateTaskAwardId(taskId: string, completedAt: number) {
	const input = new TextEncoder().encode(
		`ditero:task-award:${taskId}:${completedAt}`,
	);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
	const hex = Array.from(digest.subarray(0, 16), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const variant = ((digest[8] & 0x3f) | 0x80).toString(16);
	return `${PRIVATE_ID_PREFIX}${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20)}`;
}

async function taskAwardTime(tx: Tx, taskId: string, now: number) {
	// A user may recreate an ID after deleting its previous task. Awards
	// survive deletion, including one made within the same millisecond.
	while (
		await tx.run(
			zql.karmaEvent.where("id", await privateTaskAwardId(taskId, now)).one(),
		)
	)
		now++;
	return now;
}

// The caller's IANA zone, or the column default when they have no pref row --
// the same "UTC" fallback recipients.ts DEFAULT_PREF uses. Karma and habit-log
// days are keyed to this zone (localDay), never to UTC.
export async function callerTimeZone(
	tx: Transaction<Schema>,
	userId: string,
): Promise<string> {
	const pref = await tx.run(zql.userPref.where("id", userId).one());
	return pref?.timezone ?? "UTC";
}

async function changeKarma(
	tx: Transaction<Schema>,
	userId: string,
	delta: number,
	now: number,
): Promise<void> {
	// A reopen can change another member's score while they earn points elsewhere.
	if (tx.location === "server")
		await tx.dbTransaction.query(
			"select user_id from karma where user_id = $1 for no key update",
			[userId],
		);
	const existing = await tx.run(zql.karma.where("userId", userId).one());
	const next = karmaWrite(existing?.points ?? 0, delta);
	if (existing) {
		await tx.mutate.karma.update({ userId, ...next, updatedAt: now });
	} else if (delta > 0) {
		await tx.mutate.karma.insert({ userId, ...next, updatedAt: now });
	}
}

export async function unlinkTaskKarma(tx: Transaction<Schema>, taskId: string) {
	if (tx.location !== "server") return;
	// An older app can reopen the task during rollback and leave its award linked.
	await tx.dbTransaction.query(
		"update karma_event set task_id = null where task_id = $1",
		[taskId],
	);
}

export async function awardKarma(
	tx: Transaction<Schema>,
	userId: string,
	delta: number,
	reason: string,
	dateStr: string,
	scope: Scope,
	taskId?: string,
	privateAwardId?: string,
): Promise<void> {
	const now = Date.now();
	const id = privateAwardId ?? scopedRowId(scope);
	await changeKarma(tx, userId, delta, now);
	await tx.mutate.karmaEvent.insert({
		id,
		userId,
		date: dateStr,
		delta,
		reason,
		createdAt: now,
	});
	if (tx.location === "server" && taskId !== undefined) {
		await unlinkTaskKarma(tx, taskId);
		await tx.dbTransaction.query(
			"update karma_event set task_id = $1 where id = $2",
			[taskId, id],
		);
	}
}

export async function revokeTaskKarma(
	tx: Transaction<Schema>,
	taskId: string,
	now: number,
): Promise<void> {
	if (tx.location !== "server") return;
	const [award] = Array.from(
		await tx.dbTransaction.query(
			'select id, user_id as "userId", delta from karma_event where task_id = $1',
			[taskId],
		),
	) as { id: string; userId: string; delta: number }[];
	if (!award) return;
	await changeKarma(tx, award.userId, -award.delta, now);
	await tx.dbTransaction.query("delete from karma_event where id = $1", [
		award.id,
	]);
}

export async function revokePrivateTaskKarma(
	tx: Tx,
	actorId: string,
	task: Task,
	now: number,
) {
	if (tx.location === "server") {
		await revokeTaskKarma(tx, task.id, now);
		return;
	}
	if (task.completedAt == null) return;
	const id = await privateTaskAwardId(task.id, task.completedAt);
	const award = await tx.run(zql.karmaEvent.where("id", id).one());
	if (award?.userId !== actorId || award.reason !== "task_complete") return;
	await changeKarma(tx, actorId, -award.delta, now);
	await tx.mutate.karmaEvent.delete({ id });
}

function validateHabitLog(
	kind: string | null | undefined,
	date: string,
	now: number,
) {
	if (kind !== "habits")
		throw new MutatorError(
			"habit_list_required",
			"task is not on a habits list",
		);
	// A queued log can predate today's preferences or even the server's task row.
	const latestDay = localDay(new Date(now), "Pacific/Kiritimati");
	if (
		!z.iso.date().safeParse(date).success ||
		date.startsWith("0000") ||
		date > latestDay
	)
		throw new MutatorError(
			"habit_date_invalid",
			"invalid or future habit date",
		);
}

async function undoHabitKarma(
	tx: Transaction<Schema>,
	actorId: string,
	log: HabitLog,
	scope: Scope,
) {
	const { completedBy, date } = log;
	const delta = log.karmaDelta ?? 0;
	if (
		log.status === "done" &&
		completedBy &&
		delta > 0 &&
		(tx.location === "server" || completedBy === actorId)
	) {
		await awardKarma(tx, completedBy, -delta, "habit_undo", date, scope);
	}
}

async function recurrenceTransition(
	tx: Tx,
	task: Task,
	now: number,
	actionAt: number,
	scope: Scope,
) {
	if (!task.rrule) throw refusal(scope, "repeat", "not a recurring task");
	if (
		scope === "private" &&
		task.recurrenceRelative &&
		tx.location === "server"
	) {
		// The caller holds the task lock. Use the latest action across devices
		// so an older edit can consume an occurrence without moving the due back.
		const latest = await tx.run(
			zql.taskCompletionEvent
				.where("taskId", task.id)
				.where("action", "IN", ["complete", "skip"])
				.orderBy("recordedAt", "desc")
				.one(),
		);
		if (latest) actionAt = Math.max(actionAt, latest.recordedAt);
	}
	const result = transitionRecurrence(
		{
			rrule: task.rrule,
			relative: task.recurrenceRelative ?? false,
			anchorAt:
				task.recurrenceAnchorAt == null
					? null
					: new Date(task.recurrenceAnchorAt),
			dueAt:
				task.dueAt == null && task.recurrenceAnchorAt == null
					? null
					: new Date(task.dueAt ?? task.recurrenceAnchorAt ?? 0),
			consumed: task.recurrenceConsumed ?? null,
			exhausted: task.done ?? false,
		},
		new Date(actionAt),
	);
	if (result.status === "capped" || result.status === "needs-start")
		throw refusal(scope, "repeat", `recurrence ${result.status}`);
	const dueAt = result.series.dueAt?.getTime() ?? null;
	if (
		scope === "private" &&
		((dueAt !== null && !Number.isFinite(dueAt)) ||
			(result.series.consumed ?? 0) > 2_147_483_647)
	)
		throw new PrivateWriteError("repeat");
	return {
		dueAt,
		recurrenceAnchorAt: result.series.anchorAt?.getTime() ?? null,
		recurrenceConsumed: result.series.consumed,
		done: result.series.exhausted,
		completedAt: result.series.exhausted ? now : null,
	};
}

export async function applyTaskCompletion(
	tx: Tx,
	actorId: string,
	task: Task,
	kind: List["kind"],
	now: number,
	scope: Scope,
	actionAt = now,
): Promise<void> {
	if (kind === "habits")
		throw refusal(scope, "habit", "habits complete via habit.log");
	if (task.done) return;
	const transition = task.rrule
		? await recurrenceTransition(tx, task, now, actionAt, scope)
		: null;
	const afterDueAt = transition ? transition.dueAt : (task.dueAt ?? null);
	const afterDone = transition?.done ?? true;
	const linked = scope === "private" && afterDone;
	const completedAt = linked ? await taskAwardTime(tx, task.id, now) : now;
	await tx.mutate.task.update({
		id: task.id,
		...(transition ?? { done: true, completedAt }),
		...(linked ? { completedAt } : {}),
	});
	await awardKarma(
		tx,
		actorId,
		karmaForCompletion("task", task.priority ?? 0),
		"task_complete",
		localDay(new Date(actionAt), await callerTimeZone(tx, actorId)),
		scope,
		afterDone ? task.id : undefined,
		linked ? await privateTaskAwardId(task.id, completedAt) : undefined,
	);
	await appendZeroCompletionEvent(tx, {
		taskId: task.id,
		actorUserId: actorId,
		recordedAt: scope === "private" ? actionAt : now,
		origin: "member_mutation",
		action: "complete",
		beforeDueAt: task.dueAt ?? null,
		beforeDueAllDay: task.dueAllDay ?? false,
		beforeDone: task.done ?? false,
		afterDueAt,
		afterDone,
	});
}

export async function applyOccurrenceSkip(
	tx: Tx,
	actorId: string,
	task: Task,
	kind: List["kind"],
	now: number,
	scope: Scope,
	actionAt = now,
): Promise<void> {
	if (!task.rrule) throw refusal(scope, "repeat", "not a recurring task");
	if (kind === "habits")
		throw refusal(scope, "habit", "habits skip via habit.log");
	if (task.done) return;
	const transition = await recurrenceTransition(tx, task, now, actionAt, scope);
	await tx.mutate.task.update({ id: task.id, ...transition });
	await appendZeroCompletionEvent(tx, {
		taskId: task.id,
		actorUserId: actorId,
		recordedAt: scope === "private" ? actionAt : now,
		origin: "member_mutation",
		action: "skip",
		beforeDueAt: task.dueAt ?? null,
		beforeDueAllDay: task.dueAllDay ?? false,
		beforeDone: task.done ?? false,
		afterDueAt: transition.dueAt,
		afterDone: transition.done,
	});
}

export async function applyHabitChange(
	tx: Tx,
	actorId: string,
	habit: Task,
	kind: List["kind"] | undefined,
	existing: HabitLog | undefined,
	date: string,
	status: HabitLog["status"] | null,
	now: number,
	scope: Scope,
	actionAt = now,
): Promise<void> {
	if (status === null) {
		if (!existing) return; // no-op
		await tx.mutate.habitLog.delete({ id: existing.id });
		await undoHabitKarma(tx, actorId, existing, scope);
		await appendZeroCompletionEvent(tx, {
			taskId: habit.id,
			actorUserId: actorId,
			recordedAt: now,
			origin: "member_mutation",
			action: "habit_unlog",
			habitDate: date,
			beforeHabitStatus: existing.status,
			afterHabitStatus: null,
		});
		return;
	}
	// Use the original clock for optimistic replay. The authoritative date
	// and award window remain tied to receipt, as for standard habit logs.
	const habitNow = tx.location === "server" ? now : actionAt;
	validateHabitLog(kind, date, habitNow);
	if (existing?.status === status) return;
	const completedAt = status === "done" ? now : null;
	const completedBy = status === "done" ? actorId : null;
	const karmaDelta =
		status === "done" ? karmaForHabit(date, habitNow, habit.priority ?? 0) : 0;
	if (existing) {
		await tx.mutate.habitLog.update({
			id: existing.id,
			status: status,
			karmaDelta,
			completedAt,
			completedBy,
		});
	} else {
		await tx.mutate.habitLog.insert({
			id: scopedRowId(scope),
			habitId: habit.id,
			date: date,
			status: status,
			karmaDelta,
			completedAt,
			completedBy,
		});
	}
	if (karmaDelta > 0) {
		await awardKarma(tx, actorId, karmaDelta, "habit_done", date, scope);
	} else if (status === "skipped" && existing) {
		await undoHabitKarma(tx, actorId, existing, scope);
	}
	await appendZeroCompletionEvent(tx, {
		taskId: habit.id,
		actorUserId: actorId,
		recordedAt: now,
		origin: "member_mutation",
		action: "habit_set",
		habitDate: date,
		beforeHabitStatus: existing?.status ?? null,
		afterHabitStatus: status,
	});
}
