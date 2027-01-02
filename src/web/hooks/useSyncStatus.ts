import { useConnectionState } from "@rocicorp/zero/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { NO_REFUSED_EDITS, type RefusedEdits } from "../lib/refused-edits.ts";
import {
	deriveSyncPhase,
	OFFLINE_GRACE_MS,
	SYNCING_DELAY_MS,
	type SyncPhase,
} from "../lib/sync-status.ts";
import {
	usePrivateRefusedEditsStore,
	useRefusedEditsStore,
	useSyncTracker,
} from "../lib/zero.tsx";

function subscribeOnline(onChange: () => void) {
	window.addEventListener("online", onChange);
	window.addEventListener("offline", onChange);
	return () => {
		window.removeEventListener("online", onChange);
		window.removeEventListener("offline", onChange);
	};
}

function subscribeVisibility(onChange: () => void) {
	document.addEventListener("visibilitychange", onChange);
	return () => document.removeEventListener("visibilitychange", onChange);
}

const noSubscription = () => () => {};

function useRefusedList<Edit extends { id: string }>(
	store: RefusedEdits<Edit> | null,
) {
	const { edits, failed } = useSyncExternalStore(
		store?.subscribe ?? noSubscription,
		() => store?.getSnapshot() ?? NO_REFUSED_EDITS,
	);
	return { store, edits, failed };
}

export const useRefusedEdits = () => useRefusedList(useRefusedEditsStore());
export const usePrivateRefusedEdits = () =>
	useRefusedList(usePrivateRefusedEditsStore());

// True once `active` has held for `delayMs`; drops back immediately.
function useHeld(active: boolean, delayMs: number): boolean {
	const [held, setHeld] = useState(false);
	useEffect(() => {
		setHeld(false);
		if (!active) return;
		const timer = window.setTimeout(() => setHeld(true), delayMs);
		return () => window.clearTimeout(timer);
	}, [active, delayMs]);
	return held;
}

export function useSyncStatus(): {
	phase: SyncPhase;
	pending: number;
	sessionExpired: boolean;
	rejected: boolean;
	dismissRejection: () => void;
} {
	const connection = useConnectionState();
	const tracker = useSyncTracker();
	const refused = useRefusedEdits();
	const refusedPrivate = usePrivateRefusedEdits();
	const {
		pending,
		rejected,
		sessionExpired,
		authRejected,
		storageFailed,
		listDamaged,
	} = useSyncExternalStore(tracker.subscribe, tracker.getSnapshot);
	const browserOnline = useSyncExternalStore(
		subscribeOnline,
		() => navigator.onLine,
		() => true,
	);
	const tabHidden = useSyncExternalStore(
		subscribeVisibility,
		() => document.visibilityState === "hidden",
		() => false,
	);
	const graceElapsed = useHeld(
		connection.name !== "connected",
		OFFLINE_GRACE_MS,
	);
	const pendingShown = useHeld(pending > 0, SYNCING_DELAY_MS) ? pending : 0;

	return {
		phase: deriveSyncPhase({
			connection: connection.name,
			reason: "reason" in connection ? String(connection.reason) : undefined,
			tabHidden,
			pending: pendingShown,
			rejected,
			refusals:
				refused.edits?.length || refusedPrivate.edits?.length
					? "kept"
					: refused.failed || refusedPrivate.failed
						? "unknown"
						: "none",
			sessionExpired,
			authRejected,
			offlineSettled: graceElapsed || !browserOnline,
			storageFailed,
			listDamaged,
		}),
		pending: pendingShown,
		sessionExpired,
		rejected,
		dismissRejection: tracker.dismissRejection,
	};
}
