import type { UnlockedKeys } from "./private-edit-queue.ts";

// The mounted keyring's keys while it is unlocked, for the surfaces that live
// above it. Nothing here outlives a lock.
let current: UnlockedKeys | undefined;
const listeners = new Set<() => void>();

function set(next: UnlockedKeys | undefined) {
	current = next;
	for (const listener of listeners) listener();
}

export function provideUnlockedKeys(keys: UnlockedKeys): () => void {
	set(keys);
	return () => {
		if (current === keys) set(undefined);
	};
}

export const unlockedKeys = () => current;

export function subscribeToUnlockedKeys(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
