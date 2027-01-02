import type { UnlockedKeys } from "./private-edit-queue.ts";

export type OpenKeys = UnlockedKeys & {
	// Any version this account still holds, or undefined while locked. The same
	// array for as long as it holds that key.
	key: (workspaceId: string, keyVersion: number) => Uint8Array | undefined;
	// Changes with every unlock. Undefined while locked.
	generation: () => number | undefined;
	// False while a missing key may still be on its way.
	settled: boolean;
};

// The mounted keyring's keys while it is unlocked, for the surfaces that live
// above it. Nothing here outlives a lock.
let current: OpenKeys | undefined;
const listeners = new Set<() => void>();

function set(next: OpenKeys | undefined) {
	current = next;
	for (const listener of listeners) listener();
}

export function provideUnlockedKeys(keys: OpenKeys): () => void {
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
