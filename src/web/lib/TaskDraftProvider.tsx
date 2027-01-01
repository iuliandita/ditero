import { useQuery } from "@rocicorp/zero/react";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { queries } from "../../zero/queries.ts";
import {
	registerTaskDraftSource,
	skipTaskDraftUnload,
} from "./task-draft-navigation.ts";

export type FieldDraft = {
	value: string;
	base: string;
	saving?: Promise<void>;
	unsaved?: true;
};

export const DRAFT_FIELDS = ["title", "notes"] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number];
type TaskDraft = Partial<Record<DraftField, FieldDraft>>;

export function createTaskDraftStore() {
	const drafts = new Map<string, TaskDraft>();
	const listeners = new Set<() => void>();
	let ids: readonly string[] = [];
	function publish(keysChanged: boolean) {
		if (keysChanged) ids = [...drafts.keys()];
		for (const listener of listeners) listener();
	}
	return {
		ids: () => ids,
		get(id: string) {
			return drafts.get(id);
		},
		update(id: string, patch: Partial<TaskDraft>) {
			const previous = drafts.get(id);
			const next = { ...previous, ...patch };
			if (next.title === previous?.title && next.notes === previous?.notes)
				return;
			if (next.title || next.notes) drafts.set(id, next);
			else drafts.delete(id);
			publish((previous != null) !== drafts.has(id));
		},
		prune(tasks: readonly { id: string }[]) {
			if (drafts.size === 0) return;
			const ids = new Set(tasks.map((task) => task.id));
			let changed = false;
			for (const id of drafts.keys()) {
				if (!ids.has(id)) changed = drafts.delete(id) || changed;
			}
			if (changed) publish(true);
		},
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

const Context = createContext<ReturnType<typeof createTaskDraftStore> | null>(
	null,
);

export function TaskDraftProvider({ children }: { children: ReactNode }) {
	const [store] = useState(createTaskDraftStore);
	const [tasks, result] = useQuery(queries.tasks.mine());
	useEffect(() => registerTaskDraftSource(store), [store]);
	const hasDrafts = useSyncExternalStore(
		store.subscribe,
		() => store.ids().length > 0,
	);
	useEffect(() => {
		if (!hasDrafts) return;
		function warn(event: BeforeUnloadEvent) {
			if (skipTaskDraftUnload(store)) return;
			event.preventDefault();
			event.returnValue = true;
		}
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [hasDrafts, store]);
	useEffect(() => {
		if (result.type === "complete") store.prune(tasks);
	}, [result.type, store, tasks]);
	return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useTaskDraftStore() {
	const store = useContext(Context);
	if (!store) throw new Error("useTaskDraftStore outside TaskDraftProvider");
	return store;
}
