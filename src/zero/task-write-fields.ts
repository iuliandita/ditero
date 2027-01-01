import type { Task } from "./schema.gen.ts";

type Schedule = Pick<Task, "rrule" | "dueAt" | "recurrenceRelative">;

export function taskSchedulePatch(
	task: Schedule,
	patch: Partial<Schedule>,
	now: number,
) {
	const rrule = patch.rrule !== undefined ? patch.rrule : (task.rrule ?? null);
	const dueAt = patch.dueAt !== undefined ? patch.dueAt : task.dueAt;
	const relative = patch.recurrenceRelative ?? task.recurrenceRelative ?? false;
	const changed =
		rrule !== (task.rrule ?? null) ||
		relative !== (task.recurrenceRelative ?? false) ||
		(patch.dueAt !== undefined && patch.dueAt !== task.dueAt);
	const reset = rrule !== null && changed;
	const state =
		rrule === null
			? { recurrenceAnchorAt: null, recurrenceConsumed: null }
			: reset
				? { recurrenceAnchorAt: dueAt ?? now, recurrenceConsumed: 0 }
				: {};
	return { rrule, changed, reset, state };
}

export function suppliedFields<T extends object>(patch: T): T {
	return Object.fromEntries(
		Object.entries(patch).filter(([, value]) => value !== undefined),
	) as T;
}

export function childrenFirst<T extends Pick<Task, "parentId">>(
	tasks: readonly T[],
): T[] {
	const children: T[] = [];
	const parents: T[] = [];
	for (const task of tasks) {
		(task.parentId == null ? parents : children).push(task);
	}
	return [...children, ...parents];
}
