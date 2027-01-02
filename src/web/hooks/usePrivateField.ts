import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
	createPrivateText,
	type PrivateFieldRef,
	type PrivateText,
	type PrivateTextState,
} from "../lib/e2e/private-text.ts";
import {
	type PrivateKeyStatus,
	subscribeToUnlockedKeys,
	unlockedKeys,
} from "../lib/unlocked-keys.ts";

// An opener that lives as long as the calling component. Its text is gone with
// it, and as soon as the keyring locks.
export function usePrivateText(userId: string): PrivateText {
	const text = useMemo(
		() => createPrivateText({ userId, keys: unlockedKeys }),
		[userId],
	);
	useEffect(() => {
		const stop = subscribeToUnlockedKeys(text.refresh);
		// The keyring may have changed before this ran.
		text.refresh();
		return () => {
			stop();
			text.clear();
		};
	}, [text]);
	return text;
}

const URGENCY = ["pending", "unavailable", "unverified", "settled"] as const;

// How it stands with the keys of these workspaces: "open" once all are there.
export function usePrivateKeyStatus(
	userId: string,
	workspaceIds: readonly string[],
): PrivateKeyStatus | "open" | "locked" {
	const read = () => {
		const keys = unlockedKeys();
		if (keys?.userId !== userId || keys.generation() === undefined)
			return "locked";
		const missing = workspaceIds
			.filter((id) => !keys.activeKey(id))
			.map(keys.privateKeys.status);
		return URGENCY.find((status) => missing.includes(status)) ?? "open";
	};
	return useSyncExternalStore(subscribeToUnlockedKeys, read, read);
}

// Opens one field and follows it. A replaced value is a new field: what the old
// one said is never shown for it.
export function usePrivateField(
	text: PrivateText,
	{ workspaceId, rowId, field, value }: PrivateFieldRef,
	visible = true,
): PrivateTextState {
	const ref = useMemo(
		() => ({ workspaceId, rowId, field, value }),
		[workspaceId, rowId, field, value],
	);
	const subscribe = useCallback(
		(listener: () => void) => text.watch(ref, listener, visible),
		[text, ref, visible],
	);
	const read = useCallback(() => text.read(ref), [text, ref]);
	return useSyncExternalStore(subscribe, read, read);
}
