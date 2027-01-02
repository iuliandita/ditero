import type { SealedTextField } from "../../../domain/e2e/text.ts";
import type {
	HabitLog,
	List,
	Membership,
	Task,
	Workspace,
} from "../../../zero/schema.gen.ts";
import type { PrivateFieldRef } from "../../lib/e2e/private-text.ts";

// What synced to this browser, still sealed. Kept apart from the standard
// collections, which feed search, views, reminders and exports.
export type PrivateRows = {
	workspaces: readonly Workspace[];
	memberships: readonly Membership[];
	lists: readonly List[];
	tasks: readonly Task[];
	habitLogs: readonly HabitLog[];
	complete: boolean;
	// Read from this device alone. `complete` then means as of the last sync.
	offline?: boolean;
};

// Whether a field still has exactly this value in the synced rows.
export function storedIn({ workspaces, lists, tasks }: PrivateRows) {
	const byId = (rows: readonly { id: string }[]) =>
		new Map(rows.map((row) => [row.id, row as Record<string, unknown>]));
	const tables = {
		workspace: byId(workspaces),
		list: byId(lists),
		task: byId(tasks),
	};
	return ({ rowId, field, value }: PrivateFieldRef): boolean => {
		const [table, column] = field.split(".") as [keyof typeof tables, string];
		return tables[table].get(rowId)?.[column] === value;
	};
}

export const fieldOf = (
	workspaceId: string,
	rowId: string,
	field: SealedTextField,
	value: string | null | undefined,
): PrivateFieldRef => ({ workspaceId, rowId, field, value });

const bySortKey = (a: { sortKey: string }, b: { sortKey: string }) =>
	a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;

export const listsIn = (rows: PrivateRows, workspaceId: string) =>
	rows.lists.filter((list) => list.workspaceId === workspaceId).sort(bySortKey);

// The tasks of one list, and the subtasks of each.
export function tasksIn(rows: PrivateRows, listId: string) {
	const own = rows.tasks.filter((task) => task.listId === listId);
	const ids = new Set(own.map((task) => task.id));
	const top: Task[] = [];
	const subtasks = new Map<string, Task[]>();
	for (const task of own) {
		// A subtask whose parent is not here is still shown.
		if (!task.parentId || !ids.has(task.parentId)) top.push(task);
		else
			subtasks.set(task.parentId, [
				...(subtasks.get(task.parentId) ?? []),
				task,
			]);
	}
	for (const children of subtasks.values()) children.sort(bySortKey);
	return { top, subtasks };
}
