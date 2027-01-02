import { m } from "../../paraglide/messages.js";
import {
	type Mutation,
	type PrivateEditFailure,
	PrivateEditsUnsavedError,
	type PrivateQueue,
} from "./private-edit-queue.ts";

type ManagedZero = {
	userID?: string;
	idbName?: string;
	clientID?: string;
	mutate: unknown;
	close: () => Promise<void>;
};
type RetirementStorage = {
	storageFailed: () => boolean;
	pendingMutations: () => Promise<number>;
};

type Entry = {
	zero: ManagedZero;
	commits: Set<Promise<void>>;
	onRetire: () => void;
	isCancelled: () => boolean;
	storage?: RetirementStorage;
	privateQueue?: PrivateQueue;
	// Held while private edits are refused for retirement.
	privateHold?: ReturnType<PrivateQueue["freeze"]>;
	unlock: () => void;
	retiring: boolean;
	stopped: boolean;
	failed: boolean;
	completion?: Promise<void>;
	// Retirement gave up on private edits that are still here.
	privateKept: boolean;
	// Edits the local store never took, once it is known not to answer.
	stuck: number;
};

const clients = new Set<Entry>();
// The replica each account opened last on this page, even after it retired.
const opened = new Map<string, string>();
const removals = new Set<Promise<unknown>>();
const owners = new WeakMap<ManagedZero, Entry>();

export class ZeroRetirementError extends Error {
	constructor(cause: unknown) {
		super("Could not save pending Zero changes", { cause });
	}
}

export class ZeroRetirementBlockedError extends ZeroRetirementError {
	constructor(readonly count: number) {
		super(undefined);
	}
}

// The local store never opened, so edits handed to it can neither be saved nor
// counted. Only leaving the page drops them.
export class ZeroStoreStuckError extends ZeroRetirementError {
	constructor(readonly count: number) {
		super(undefined);
	}
}

export function retirementErrorMessage(error: unknown): string {
	if (error instanceof PrivateEditsUnsavedError)
		return m.private_edits_leave_blocked({ count: error.count });
	while (error instanceof ZeroRetirementError) {
		if (error instanceof ZeroRetirementBlockedError)
			return m.sync_retirement_blocked({ count: error.count });
		if (error instanceof ZeroStoreStuckError)
			return m.sync_store_stuck({ count: error.count });
		if (error.cause instanceof PrivateEditsUnsavedError)
			return m.private_edits_leave_blocked({ count: error.cause.count });
		error = error.cause;
	}
	return m.sync_save_pending_failed();
}

// Zero's errors for data the browser no longer has. Edits lost with it can never
// be sent, so waiting for them would only keep the user from leaving.
function isGone(error: unknown): boolean {
	return (
		error instanceof Error &&
		["ChunkNotFoundError", "IDBNotFoundError"].includes(error.name)
	);
}

const STORE_DEADLINE_MS = 10_000;
const STORE_PROBE_MS = 1_000;

const after = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => clearTimeout(timer));
	});

// Waits until Zero holds every accepted edit. One it took commits only once its
// local store opens, and a store that never does would wait forever.
async function saveEdits(entry: Entry, retryFailed: boolean) {
	const { commits, privateQueue, storage } = entry;
	const saving = (async () => {
		// Private edits may still be sealing. They pass the latch, and must all be
		// commits before the commits are awaited.
		await privateQueue?.drain({ retryFailed });
		await Promise.all(commits);
	})();
	if (!storage) return saving;
	const done = new AbortController();
	const unopened = (async () => {
		while (!done.signal.aborted) {
			await after(STORE_DEADLINE_MS, done.signal);
			if (commits.size === 0) continue;
			const answer = storage.pendingMutations().then(
				() => true,
				() => true,
			);
			const silence = after(STORE_PROBE_MS, done.signal).then(() => false);
			if (await Promise.race([answer, silence])) continue;
			if (commits.size === 0) continue;
			entry.stuck = commits.size + (privateQueue?.getSnapshot().unsent ?? 0);
			throw new ZeroStoreStuckError(entry.stuck);
		}
	})();
	try {
		await Promise.race([saving, unopened]);
	} finally {
		done.abort();
		// It may still fail after this attempt gave up.
		saving.catch(() => {});
	}
}

function retire(entry: Entry, retry = false): Promise<void> {
	if (entry.completion && !(retry && entry.failed)) return entry.completion;
	entry.retiring = true;
	entry.failed = false;
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const completion = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	entry.completion = completion;
	entry.stuck = 0;
	entry.privateKept = false;
	// Tells its subscribers, which may ask for retirement too.
	entry.privateHold ??= entry.privateQueue?.freeze();
	let closeStarted = false;
	void (async () => {
		// Freeze dispatch before waiting, including edits accepted just before
		// storage failed. Reconnecting alone does not prove those edits reached the server.
		await saveEdits(entry, retry);
		if (entry.storage?.storageFailed()) {
			const pending = await entry.storage
				.pendingMutations()
				.catch((error: unknown) => {
					if (isGone(error)) return 0;
					throw error;
				});
			if (pending > 0) throw new ZeroRetirementBlockedError(pending);
		}
		closeStarted = true;
		await entry.zero.close();
		// Close may discover a storage failure during its own persistence barrier.
		// Keep auth refresh and sync observers alive until that barrier succeeds.
		if (!entry.stopped) {
			entry.onRetire();
			entry.stopped = true;
		}
	})().then(
		() => {
			release(entry);
			resolve();
		},
		(error: unknown) => {
			if (
				typeof error === "object" &&
				error !== null &&
				"pendingMutations" in error &&
				typeof error.pendingMutations === "number" &&
				Number.isSafeInteger(error.pendingMutations) &&
				error.pendingMutations > 0
			)
				error = new ZeroRetirementBlockedError(error.pendingMutations);
			entry.failed = true;
			entry.privateKept = true;
			reject(error);
			if (!closeStarted || error instanceof ZeroRetirementBlockedError) {
				entry.retiring = false;
				const hold = entry.privateHold;
				entry.privateHold = undefined;
				// Last: a subscriber may start the next attempt from here.
				hold?.resume();
			}
			updateHeldEdits();
		},
	);
	return completion;
}

function release(entry: Entry) {
	clients.delete(entry);
	entry.unlock();
	updateHeldEdits();
}

// Edits that could not be saved, for one client of an account.
export type HeldEdits = {
	id: number;
	userID: string;
	queue?: PrivateQueue;
	failed: PrivateEditFailure | null;
	pending: number;
	// Edits lost by leaving, once the local store is known not to answer.
	stuck: number;
};

let nextID = 0;
const ids = new WeakMap<Entry, number>();
const heldListeners = new Set<() => void>();
let held: readonly HeldEdits[] = [];

function updateHeldEdits() {
	const next = [...clients].flatMap((entry): HeldEdits[] => {
		const { zero, privateQueue: queue } = entry;
		const { pending = 0, failed = null } = queue?.getSnapshot() ?? {};
		if (pending === 0) entry.privateKept = false;
		if (pending + entry.commits.size === 0) entry.stuck = 0;
		if (!failed && !entry.privateKept && !entry.stuck) return [];
		const id = ids.get(entry) ?? ++nextID;
		ids.set(entry, id);
		const userID = zero.userID ?? "";
		return [{ id, userID, queue, failed, pending, stuck: entry.stuck }];
	});
	const same =
		next.length === held.length &&
		next.every((edits, index) =>
			Object.entries(edits).every(
				([key, value]) => held[index]?.[key as keyof HeldEdits] === value,
			),
		);
	if (same) return;
	held = next;
	for (const listener of [...heldListeners]) listener();
}

// Private edits that keep the user from leaving, or cannot be saved without
// them. They may belong to a client whose page is gone.
export const heldEdits = () => held;

export function subscribeToHeldEdits(listener: () => void): () => void {
	heldListeners.add(listener);
	return () => {
		heldListeners.delete(listener);
	};
}

// Only on the user's explicit choice, and only before this page is left: the
// client may still hold its database.
export function abandonStuckClients(): void {
	for (const entry of [...clients]) {
		if (entry.stuck === 0) continue;
		if (!entry.stopped) entry.onRetire();
		entry.stopped = true;
		release(entry);
	}
}

export const replicaLockName = (userID: string) => `ditero:replica:${userID}`;

// Whether no other page in this browser runs a client of this account. False
// when that cannot be told: on plain HTTP there are no locks.
export async function onlyPageWithReplica(userID: string): Promise<boolean> {
	const locks = globalThis.navigator?.locks;
	if (!locks) return false;
	try {
		const { held = [] } = await locks.query();
		const ours = [...clients].filter(({ zero }) => zero.userID === userID);
		return (
			held.filter(({ name }) => name === replicaLockName(userID)).length <=
			ours.length
		);
	} catch (error) {
		console.error("Looking for other tabs failed", error);
		return false;
	}
}

type ReplicaLock = { granted: Promise<void>; unlock: () => void };

// Shows other tabs that a client is running; the browser releases it if this
// page dies. Unavailable on plain HTTP.
function lockReplica(userID: string): ReplicaLock {
	const locks = globalThis.navigator?.locks;
	if (!locks) return { granted: Promise.resolve(), unlock: () => {} };
	let unlock!: () => void;
	const held = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	const granted = new Promise<void>((resolve) => {
		locks
			.request(replicaLockName(userID), { mode: "shared" }, () => {
				resolve();
				return held;
			})
			.catch((error: unknown) => {
				console.error("Locking the local replica failed", error);
				resolve();
			});
	});
	return { granted, unlock };
}

// The lock taken for the client being created right now.
let startingLock: ReplicaLock | undefined;

export function registerZeroClient(
	accountId: string,
	zero: ManagedZero,
	onRetire: () => void,
	isCancelled: () => boolean = () => false,
	storage?: RetirementStorage,
	// `mutate` passes the retirement latch. Only the queue may have it.
	createPrivateQueue?: (mutate: (request: unknown) => Mutation) => PrivateQueue,
): { retire: () => Promise<void> } {
	if (zero.userID !== accountId)
		throw new Error("Zero client does not belong to this account");
	const { unlock } = startingLock ?? lockReplica(accountId);
	startingLock = undefined;
	const entry: Entry = {
		zero,
		commits: new Set(),
		onRetire,
		isCancelled,
		storage,
		unlock,
		retiring: false,
		stopped: false,
		failed: false,
		privateKept: false,
		stuck: 0,
	};
	clients.add(entry);
	if (zero.idbName) opened.set(accountId, zero.idbName);
	owners.set(zero, entry);
	const mutate = zero.mutate as (...args: unknown[]) => Mutation;
	const refuse = (message: string): Mutation => {
		const failure = Promise.resolve({
			type: "error",
			error: { type: "zero", message },
		});
		return { client: failure, server: failure };
	};
	// The private request being handed over right now. It passes the latch once.
	let handover:
		| { request: unknown; used: boolean; result?: Mutation }
		| undefined;
	const tracked = (...args: unknown[]) => {
		const ticket = handover?.request === args[0] ? handover : undefined;
		if (ticket?.used) return refuse("The edit was already sent");
		if (entry.retiring && !ticket) return refuse("Zero client is retiring");
		// Before the call, which may come back here.
		if (ticket) ticket.used = true;
		const result = mutate(...args);
		if (ticket) ticket.result = result;
		// A failed local mutation never applied. Its caller reports that failure;
		// it must still settle before the client is closed.
		const commit = result.client.then(
			() => {},
			() => {},
		);
		entry.commits.add(commit);
		void commit.then(() => {
			entry.commits.delete(commit);
			if (entry.stuck > 0) updateHeldEdits();
		});
		return result;
	};
	Object.assign(tracked, mutate);
	Object.defineProperty(zero, "mutate", { value: tracked, configurable: true });
	entry.privateQueue = createPrivateQueue?.((request) => {
		const ticket: NonNullable<typeof handover> = { request, used: false };
		handover = ticket;
		try {
			// Read here: export and sync tracking wrap it after registration.
			return (zero.mutate as (request: unknown) => Mutation)(request);
		} catch {
			// A wrapper threw. If Zero took the edit first, its result counts.
			return ticket.result ?? refuse("The edit did not reach Zero");
		} finally {
			handover = undefined;
		}
	});
	entry.privateQueue?.subscribe(updateHeldEdits);
	return { retire: () => retire(entry) };
}

export function isZeroClientOwnerActive(zero: ManagedZero): boolean {
	const entry = owners.get(zero);
	return entry !== undefined && !entry.isCancelled();
}

export function captureZeroClientOwner(): (() => boolean) | undefined {
	const entry = [...clients].find((client) => !client.isCancelled());
	return entry ? () => !entry.isCancelled() : undefined;
}

// Factory waits never retry failed persistence. Only a deliberate UI action
// may retry after the storage failure has been corrected.
export async function waitForZeroRetirements(): Promise<void> {
	try {
		await Promise.all(
			[...clients].flatMap((entry) =>
				entry.completion ? [entry.completion] : [],
			),
		);
	} catch (error) {
		throw new ZeroRetirementError(error);
	}
}

// Takes the account's lock first, so a removal in another tab never overlaps a
// client that is starting. The client `create` registers keeps the lock.
export async function createAfterZeroRetirement<T>(
	userID: string,
	create: () => T,
	isCancelled: () => boolean,
): Promise<T | undefined> {
	await waitForZeroRetirements();
	await Promise.allSettled(removals);
	const lock = lockReplica(userID);
	await lock.granted;
	if (isCancelled()) {
		lock.unlock();
		return undefined;
	}
	startingLock = lock;
	try {
		return create();
	} finally {
		// Still here if no client took it over.
		startingLock?.unlock();
		startingLock = undefined;
	}
}

// Holds new clients until `removal` settles, so signing straight back in never
// opens a database that is being deleted.
export async function duringReplicaRemoval<T>(removal: Promise<T>): Promise<T> {
	removals.add(removal);
	try {
		return await removal;
	} finally {
		removals.delete(removal);
	}
}

export async function retireZeroClients({
	retryFailed = true,
}: {
	retryFailed?: boolean;
} = {}): Promise<void> {
	await Promise.all([...clients].map((entry) => retire(entry, retryFailed)));
}

export async function runAfterZeroRetirement<T>(
	action: () => Promise<T>,
): Promise<T> {
	try {
		await retireZeroClients();
	} catch (error) {
		throw new ZeroRetirementError(error);
	}
	return action();
}

// Whether the running clients still hold edits the server has not confirmed,
// after giving ones just made a moment to sync. Clients whose storage failed are
// left to retirement, which refuses to close them. Edits that cannot be counted
// may be unsynced.
export async function hasUnsyncedEdits(graceMs = 2_000): Promise<boolean> {
	const deadline = Date.now() + graceMs;
	for (;;) {
		// An edit can move from a private queue to Zero during the count, so the
		// count only holds if the queues were empty and did nothing meanwhile.
		const queues = [...clients].flatMap(({ privateQueue }) =>
			privateQueue
				? [{ privateQueue, before: privateQueue.getSnapshot() }]
				: [],
		);
		const counts = await Promise.all(
			[...clients].map(({ storage }) =>
				storage && !storage.storageFailed()
					? storage.pendingMutations().catch(() => 1)
					: 0,
			),
		);
		if (
			counts.every((count) => count === 0) &&
			queues.every(
				({ privateQueue, before }) =>
					before.pending === 0 && privateQueue.getSnapshot() === before,
			)
		)
			return false;
		if (Date.now() >= deadline) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

// Saves accepted edits before an exit that leaves the client open. Private edits
// are refused meanwhile; ones made afterwards are covered by the unload warning.
export async function saveAcceptedEdits(): Promise<void> {
	const open = [...clients];
	const holds = open.map(({ privateQueue }) => privateQueue?.freeze());
	const saves = await Promise.allSettled(
		open.map((entry) =>
			saveEdits(entry, true).catch((error: unknown) => {
				entry.privateKept = true;
				throw error;
			}),
		),
	);
	for (const hold of holds) hold?.resume();
	updateHeldEdits();
	const failure = saves.find((save) => save.status === "rejected");
	if (failure) throw new ZeroRetirementError(failure.reason);
}

// The queues of this account's clients that are still open. A failed edit keeps
// its client open after the page that made it is gone; this is the way to retry
// or discard it from there.
export function openPrivateQueues(userID: string): PrivateQueue[] {
	return [...clients].flatMap(({ zero, privateQueue }) =>
		zero.userID === userID && privateQueue ? [privateQueue] : [],
	);
}

export function liveClientIDs(): string[] {
	return [...clients].flatMap(({ zero }) => zero.clientID ?? []);
}

export function currentReplica(accountId: string): string | undefined {
	return opened.get(accountId);
}
