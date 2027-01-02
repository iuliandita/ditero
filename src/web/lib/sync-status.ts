import { isPrivateTextMutator } from "../../domain/private-mutation-input.ts";
import {
	authoredText,
	isKeptMutator,
	privateRefusal,
} from "../../domain/refused-edit.ts";
import { mutationResultFailure } from "./run-mutation.ts";

// Zero refuses every mutation on the client once it has spent this long trying
// to reconnect (its own default is one minute). Connecting and disconnected
// retry on the same five-second loop, so a longer window costs no extra
// traffic; it only keeps accepting local edits, which persist in IndexedDB and
// replay on reconnect. A week matches the default Better Auth session, after
// which the sync state asks the user to sign in again. Finite on purpose: it
// stays far below the 2^31-1 ms ceiling a setTimeout-based implementation
// would overflow on.
export const OFFLINE_EDIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// Reconnects shorter than this (a server restart, a network hand-off) do not
// flash an offline state.
export const OFFLINE_GRACE_MS = 3000;

// Edits confirmed faster than this never show the syncing state, so ordinary
// online use does not flicker.
export const SYNCING_DELAY_MS = 500;

// Zero disconnects a tab hidden for five minutes and reconnects as soon as it
// is visible again; that pause refuses nothing the user could type. The public
// connection state only carries the reason's message, so it is matched here
// and pinned against the installed Zero by sync-status.test.ts.
export const ZERO_HIDDEN_REASON = "Connection closed because tab was hidden";

export type ConnectionName =
	| "initializing"
	| "connecting"
	| "connected"
	| "disconnected"
	| "needs-auth"
	| "error"
	| "closed";

// synced: nothing waiting. syncing: edits on their way, or (re)connecting
// briefly. offline: the server is unreachable but edits are still accepted.
// reauth: the session expired, edits wait for a new sign-in. stopped: Zero
// refuses new edits. rejected: the server refused a write. unchecked: connected,
// but the list of refused edits could not be loaded. storage-failed:
// this device cannot store edits, so they are kept only once the server has
// them. storage-damaged: the same, and free space or a restart cannot help.
// storage-offline: the same, while the server is unreachable; new edits
// are refused (see refuseUnsavedOfflineEdits).
export type SyncPhase =
	| "synced"
	| "syncing"
	| "offline"
	| "reauth"
	| "auth-rejected"
	| "stopped"
	| "rejected"
	| "unchecked"
	| "storage-failed"
	| "storage-damaged"
	| "storage-offline"
	| "storage-reauth";

export function deriveSyncPhase({
	connection,
	reason,
	tabHidden,
	pending,
	rejected,
	refusals = "none",
	sessionExpired,
	authRejected,
	offlineSettled,
	storageFailed,
	listDamaged = false,
}: {
	connection: ConnectionName;
	reason?: string;
	tabHidden: boolean;
	pending: number;
	rejected: boolean;
	// What the server keeps of refused edits. Unlike `rejected`, it can stay for
	// weeks, so it must not hide that the server is unreachable.
	refusals?: "none" | "kept" | "unknown";
	sessionExpired: boolean;
	authRejected: boolean;
	// The browser reports no network, or a reconnect has outlasted the grace.
	offlineSettled: boolean;
	storageFailed: boolean;
	// Set with `storageFailed`: the browser's list of databases is damaged.
	listDamaged?: boolean;
}): SyncPhase {
	const pausedWhileHidden =
		connection === "disconnected" &&
		(tabHidden || reason === ZERO_HIDDEN_REASON);
	if (
		(connection === "disconnected" && !pausedWhileHidden) ||
		connection === "error" ||
		connection === "closed"
	)
		// "stopped" suggests a reload, which would lose edits kept in memory.
		return storageFailed ? "storage-offline" : "stopped";
	// Storage failure must override any wording that promises device durability.
	if (storageFailed) {
		if (connection === "needs-auth" && sessionExpired) return "storage-reauth";
		if (connection !== "connected") return "storage-offline";
		return listDamaged ? "storage-damaged" : "storage-failed";
	}
	if (connection === "needs-auth" && sessionExpired) return "reauth";
	if (rejected) return "rejected";
	if (connection !== "connected" && authRejected) return "auth-rejected";
	if (connection !== "connected") return offlineSettled ? "offline" : "syncing";
	if (refusals === "kept") return "rejected";
	if (pending > 0) return "syncing";
	return refusals === "unknown" ? "unchecked" : "synced";
}

export type TextKind = "standard" | "private";

type TrackedMutation = { client: Promise<unknown>; server: Promise<unknown> };

export type SyncSnapshot = {
	pending: number;
	rejected: boolean;
	sessionExpired: boolean;
	authRejected: boolean;
	storageFailed: boolean;
	listDamaged: boolean;
};

// Counts writes made in this tab that the server has not confirmed. A write
// whose `.client` failed never applied, so it is dropped. A `.server` settling
// with a "zero" error means the connection dropped (Zero settles every
// outstanding write then) while the write stays queued in IndexedDB; it stays
// counted until the next connect, when Zero pushes the queue. From then on,
// and for writes queued before this page loaded, `watchQueuedEdits` counts them.
export function createSyncTracker() {
	// Private edits are kept in a list of their own.
	const onTextRefused: Partial<Record<TextKind, () => void>> = {};
	// Refused edits with text, until they show up in the list of kept edits.
	const textRejected = new Set<TextKind>();
	let inFlight = 0;
	let awaitingReconnect = 0;
	let queued = 0;
	let unsent = 0;
	let rejected = false;
	let sessionExpired = false;
	let authRejected = false;
	let storageFailed = false;
	let listDamaged = false;
	let snapshot: SyncSnapshot = {
		pending: 0,
		rejected: false,
		sessionExpired: false,
		authRejected: false,
		storageFailed: false,
		listDamaged: false,
	};
	const listeners = new Set<() => void>();

	function publish() {
		const next = {
			pending: inFlight + awaitingReconnect + queued + unsent,
			rejected: rejected || textRejected.size > 0,
			sessionExpired,
			authRejected,
			storageFailed,
			listDamaged,
		};
		if (
			next.pending === snapshot.pending &&
			next.rejected === snapshot.rejected &&
			next.sessionExpired === snapshot.sessionExpired &&
			next.authRejected === snapshot.authRejected &&
			next.storageFailed === snapshot.storageFailed &&
			next.listDamaged === snapshot.listDamaged
		)
			return;
		snapshot = next;
		for (const listener of listeners) listener();
	}

	async function settle(mutation: TrackedMutation, text: TextKind | null) {
		if (mutationResultFailure(await mutation.client) !== null) {
			inFlight--;
			publish();
			return;
		}
		const failure = mutationResultFailure(await mutation.server);
		inFlight--;
		if (failure?.kind === "zero") awaitingReconnect++;
		else if (failure?.kind === "app") {
			// Without a list of private edits nothing can take over the notice.
			if (text && (text === "standard" || onTextRefused.private))
				textRejected.add(text);
			else rejected = true;
		}
		publish();
		if (failure?.kind === "app" && text) onTextRefused[text]?.();
	}

	return {
		track(mutation: TrackedMutation, text: TextKind | null = null) {
			inFlight++;
			publish();
			void settle(mutation, text);
		},
		onTextRefused(kind: TextKind, listener: () => void) {
			onTextRefused[kind] = listener;
		},
		textRefusalListed(kind: TextKind) {
			textRejected.delete(kind);
			publish();
		},
		connected() {
			awaitingReconnect = 0;
			publish();
		},
		// `total` is every write in Zero's queue, the ones tracked here included.
		setQueueLength(total: number) {
			queued = Math.max(0, total - inFlight - awaitingReconnect);
			publish();
			return queued;
		},
		// Private edits Zero does not have yet.
		setUnsent(count: number) {
			unsent = count;
			publish();
		},
		dismissRejection() {
			rejected = false;
			textRejected.clear();
			publish();
		},
		setAuthRejected(value: boolean) {
			authRejected = value;
			publish();
		},
		setSessionExpired(expired: boolean) {
			sessionExpired = expired;
			publish();
		},
		// Zero reports a storage failure once per instance and never clears it.
		setStorageFailed() {
			storageFailed = true;
			publish();
		},
		setListDamaged() {
			listDamaged = true;
			publish();
		},
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSnapshot: () => snapshot,
	};
}

export type SyncTracker = ReturnType<typeof createSyncTracker>;

// Which list keeps the text of this edit, or null when it carries none.
function textOf(request: unknown): TextKind | null {
	const { mutator, args } = (request ?? {}) as {
		mutator?: { mutatorName?: unknown };
		args?: unknown;
	};
	const name = mutator?.mutatorName;
	if (typeof name !== "string") return null;
	if (isPrivateTextMutator(name))
		return privateRefusal(name, args) ? "private" : null;
	return isKeptMutator(name) && authoredText(name, args).length > 0
		? "standard"
		: null;
}

// Every write in the app goes through `zero.mutate(request)`, so wrapping it
// once where the client is built counts all of them, including call sites
// added later, without touching each one.
export function trackMutations<Z extends { mutate: unknown }>(
	zero: Z,
	tracker: SyncTracker,
): void {
	const mutate = zero.mutate as (...args: unknown[]) => TrackedMutation;
	const tracked = (...args: unknown[]) => {
		const result = mutate(...args);
		tracker.track(result, textOf(args[0]));
		return result;
	};
	Object.assign(tracked, mutate);
	Object.defineProperty(zero, "mutate", { value: tracked });
}

const QUEUE_CHECK_MS = 1_000;

// Keeps edits queued by an earlier page or connection counted until the server
// confirms them. Call the returned `check` at start and on every connect.
export function watchQueuedEdits(
	zero: { pendingMutations(): Promise<number> },
	tracker: SyncTracker,
	isConnected: () => boolean,
	// The server has answered every edit that was waiting here. Whether it
	// refused one is not reported: that answer went to the page that made it.
	onDrained: () => void = () => {},
): { check: () => void; stop: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let waiting = false;
	let latest = 0;
	const check = () => {
		clearTimeout(timer);
		const current = ++latest;
		zero.pendingMutations().then(
			(total) => {
				if (current !== latest) return;
				const queued = tracker.setQueueLength(total) > 0;
				if (queued && isConnected()) timer = setTimeout(check, QUEUE_CHECK_MS);
				if (waiting && !queued) onDrained();
				waiting = queued;
			},
			(error: unknown) => {
				if (current === latest)
					console.error("Counting queued edits failed", error);
			},
		);
	};
	return {
		check,
		stop: () => {
			latest++;
			clearTimeout(timer);
		},
	};
}

// Once Zero cannot store edits on this device, an edit made while the server
// is unreachable lives only in memory and is lost when the app closes. Refuse
// it the way Zero refuses edits while stopped, so it never appears saved.
export function refuseUnsavedOfflineEdits<Z extends { mutate: unknown }>(
	zero: Z,
	tracker: SyncTracker,
	isConnected: () => boolean,
): void {
	const mutate = zero.mutate as (...args: unknown[]) => TrackedMutation;
	const guarded = (...args: unknown[]) => {
		if (tracker.getSnapshot().storageFailed && !isConnected()) {
			const refusal = Promise.resolve({
				type: "error",
				error: { type: "zero", message: "Local storage failed while offline" },
			});
			return { client: refusal, server: refusal };
		}
		return mutate(...args);
	};
	Object.assign(guarded, mutate);
	Object.defineProperty(zero, "mutate", { value: guarded });
}
