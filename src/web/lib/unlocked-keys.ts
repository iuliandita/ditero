import type { UnlockedKeys } from "./private-edit-queue.ts";

// What a missing key of a private workspace means right now: it may still
// arrive, it could not be fetched, it was fetched but does not open, or the
// server was asked and has none.
export type PrivateKeyStatus =
	| "pending"
	| "unavailable"
	| "unverified"
	| "settled";

export type OpenKeys = UnlockedKeys & {
	// Any version this account still holds, or undefined while locked. The same
	// array for as long as it holds that key.
	key: (workspaceId: string, keyVersion: number) => Uint8Array | undefined;
	// Changes with every unlock. Undefined while locked.
	generation: () => number | undefined;
	privateKeys: {
		status: (workspaceId: string) => PrivateKeyStatus;
		// Asks for workspaces that are newer than the last answer, once each.
		want: (workspaceIds: readonly string[]) => void;
		retry: () => void;
	};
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
