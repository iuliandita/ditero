import type { ConfirmOptions } from "../components/ui/confirm.tsx";

type DraftSource = {
	ids: () => readonly string[];
	subscribe: (listener: () => void) => () => void;
};

let source: DraftSource | undefined;
let skipUnloadFor: DraftSource | undefined;
const listeners = new Set<() => void>();

function notify() {
	for (const listener of listeners) listener();
}

export function registerTaskDraftSource(store: DraftSource) {
	source = store;
	const unsubscribe = store.subscribe(notify);
	notify();
	return () => {
		unsubscribe();
		if (skipUnloadFor === store) skipUnloadFor = undefined;
		if (source !== store) return;
		source = undefined;
		notify();
	};
}

export function subscribeToTaskDrafts(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function hasTaskDrafts() {
	return (source?.ids().length ?? 0) > 0;
}

export function skipTaskDraftUnload(store: DraftSource) {
	if (skipUnloadFor !== store) return false;
	skipUnloadFor = undefined;
	return true;
}

export type DraftDeparture = (reload: () => void) => void;

export async function confirmDraftDeparture(
	confirm: (options: ConfirmOptions) => Promise<boolean>,
	options: ConfirmOptions,
): Promise<DraftDeparture | null> {
	const owner = source;
	if (!owner?.ids().length) return (reload) => reload();
	if (!(await confirm(options)) || source !== owner) return null;
	return (reload) => {
		skipUnloadFor = owner;
		try {
			reload();
		} catch (error) {
			skipUnloadFor = undefined;
			throw error;
		}
	};
}
