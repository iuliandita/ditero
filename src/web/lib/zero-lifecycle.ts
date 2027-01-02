import { dropDatabase } from "@rocicorp/zero";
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
	// Anything but "open" means that the local store holds none of this client's
	// edits. Absent for a client that cannot tell.
	storeState?: "opening" | "open" | "failed";
	close: () => Promise<void>;
	// Closes at once, without saving or sending.
	abandon?: () => void;
};
type RetirementStorage = {
	storageFailed: () => boolean;
	pendingMutations: () => Promise<number>;
	// Only reads. Its edits are refused, so closing it never loses one.
	reader?: boolean;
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
	// An exit gave up on the local store while edits waited for it.
	stuck: boolean;
};

const clients = new Set<Entry>();
// The replica each account opened last on this page, even after it retired.
const opened = new Map<string, string>();
// Every name under which the clients of an account kept data on this page.
const replicaNames = new Map<string, Set<string>>();
const removals = new Set<Promise<unknown>>();
const owners = new WeakMap<ManagedZero, Entry>();
// Starts of clients that sync. Readers wait for them.
const syncStarts = new Set<Promise<unknown>>();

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

// The local store does not answer, so edits handed to it can neither be saved nor
// counted. Only the user can choose to lose them.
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

// Most edits settle at once, so the store is asked only after a moment.
const STORE_ASK_MS = 1_000;
const STORE_SILENCE_MS = 10_000;
const COUNT_MS = 1_000;
const DISCARD_MS = 5_000;
const READER_CLOSE_MS = 5_000;

const neverOpened = ({ zero }: Entry) =>
	zero.storeState === "opening" || zero.storeState === "failed";

// What leaving now would lose: edits Zero has not committed, and private ones it
// has not been given.
const unsavedEdits = ({ commits, privateQueue }: Entry) =>
	commits.size + (privateQueue?.getSnapshot().unsent ?? 0);

// Resolves with true after `ms`, or with false as soon as `until` settles. Never
// settles once `signal` is aborted.
const after = (ms: number, signal: AbortSignal, until?: Promise<unknown>) =>
	new Promise<boolean>((resolve) => {
		if (signal.aborted) return;
		const stop = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
		};
		const settle = (late: boolean) => {
			if (signal.aborted) return;
			stop();
			resolve(late);
		};
		const timer = setTimeout(() => settle(true), ms);
		signal.addEventListener("abort", stop);
		const answered = () => settle(false);
		until?.then(answered, answered);
	});

// Settles once waiting for the local store is pointless: it failed to open, or
// said nothing for ten seconds. An answer, even an error, shows that it works on.
async function storeGivesUp({ zero, storage }: Entry, signal: AbortSignal) {
	for (;;) {
		await after(STORE_ASK_MS, signal);
		if (zero.storeState === "failed") return;
		if (await after(STORE_SILENCE_MS, signal, storage?.pendingMutations()))
			return;
	}
}

// Runs `work` against `storeGivesUp`, whichever comes first.
async function unlessStoreGivesUp<T>(
	entry: Entry,
	work: Promise<T>,
	givenUp: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
	const done = new AbortController();
	try {
		return await Promise.race([
			work,
			storeGivesUp(entry, done.signal).then(() => givenUp(done.signal)),
		]);
	} finally {
		done.abort();
		// It may still fail after this attempt gave up.
		work.catch(() => {});
	}
}

// Waits until Zero holds every accepted edit. One it took commits only once its
// local store opens, and a store that never does would wait forever.
function saveEdits(entry: Entry, retryFailed: boolean): Promise<void> {
	const { commits, privateQueue, storage } = entry;
	const saving = (async () => {
		// Private edits may still be sealing. They pass the latch, and must all be
		// commits before the commits are awaited.
		await privateQueue?.drain({ retryFailed });
		await Promise.all(commits);
	})();
	if (!storage) return saving;
	return unlessStoreGivesUp(entry, saving, async (signal) => {
		// A private edit that is still sealing has its own deadline, and waits for
		// the store only once it is sealed.
		while (commits.size === 0) await after(STORE_ASK_MS, signal);
		entry.stuck = true;
		throw new ZeroStoreStuckError(unsavedEdits(entry));
	});
}

// Closing waits for the local store too. One that never opened holds nothing of
// this client, and every edit is settled by now, so there is nothing to lose.
function closeZero(entry: Entry): Promise<void> {
	const closing = entry.zero.close();
	return unlessStoreGivesUp(entry, closing, () => {
		if (!neverOpened(entry)) return closing;
		entry.zero.abandon?.();
	});
}

// What a reader shows is still on the device, whatever its own close says. So it
// gets a fixed time, even while the store still answers other questions.
async function closeReader(entry: Entry): Promise<void> {
	if (neverOpened(entry)) return entry.zero.abandon?.();
	const closing = entry.zero.close().then(
		() => true,
		(error: unknown) => {
			console.error("Closing the offline copy failed", error);
			return false;
		},
	);
	const late = await after(
		READER_CLOSE_MS,
		new AbortController().signal,
		closing,
	);
	if (late || !(await closing)) entry.zero.abandon?.();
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
	entry.stuck = false;
	entry.privateKept = false;
	// Tells its subscribers, which may ask for retirement too.
	entry.privateHold ??= entry.privateQueue?.freeze();
	let closeStarted = false;
	void (async () => {
		// Freeze dispatch before waiting, including edits accepted just before
		// storage failed. Reconnecting alone does not prove those edits reached the server.
		await saveEdits(entry, retry);
		if (entry.storage?.storageFailed() && !neverOpened(entry)) {
			const counted = entry.storage
				.pendingMutations()
				.catch((error: unknown) => {
					if (isGone(error)) return 0;
					throw error;
				});
			const pending = await unlessStoreGivesUp(entry, counted, () => {
				throw new Error("The local store does not answer");
			});
			if (pending > 0) throw new ZeroRetirementBlockedError(pending);
		}
		closeStarted = true;
		await (entry.storage?.reader ? closeReader(entry) : closeZero(entry));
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

// Zero picks another name while it opens if the first database is damaged.
function rememberReplica({ userID, idbName }: ManagedZero) {
	if (!userID || !idbName) return;
	const names = replicaNames.get(userID) ?? new Set();
	replicaNames.set(userID, names.add(idbName));
}

// When the browser's storage fails, Zero keeps the account's data in memory for
// as long as the page lives, and the next client of the account goes on with it.
// A client is released only without unsent edits, or once the user gave them up.
export async function dropMemoryReplicas(userID: string): Promise<void> {
	if ([...clients].some(({ zero }) => zero.userID === userID)) return;
	for (const name of replicaNames.get(userID) ?? [])
		await dropDatabase(name, { kvStore: "mem" });
	replicaNames.delete(userID);
}

function release(entry: Entry) {
	rememberReplica(entry.zero);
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
	// Edits lost by leaving, once an exit gave up on the local store.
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
		const unsaved = unsavedEdits(entry);
		if (pending === 0) entry.privateKept = false;
		if (unsaved === 0) entry.stuck = false;
		if (!failed && !entry.privateKept && !entry.stuck) return [];
		const id = ids.get(entry) ?? ++nextID;
		ids.set(entry, id);
		const userID = zero.userID ?? "";
		const stuck = entry.stuck ? unsaved : 0;
		const edits = { id, userID, queue, failed, pending, stuck };
		// The same object for as long as it says the same.
		const shown = held.find((other) => other.id === id);
		const same =
			shown &&
			Object.entries(edits).every(
				([key, value]) => shown[key as keyof HeldEdits] === value,
			);
		return [same ? shown : edits];
	});
	if (
		next.length === held.length &&
		next.every((edits, index) => held[index] === edits)
	)
		return;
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

// Lets go of a client without saving, only for edits the user chose to lose. A
// store that opens later gets and sends nothing of it.
function abandon(entry: Entry) {
	entry.retiring = true;
	entry.failed = false;
	entry.completion = Promise.resolve();
	entry.privateQueue?.close();
	entry.zero.abandon?.();
	if (!entry.stopped) entry.onRetire();
	entry.stopped = true;
	release(entry);
}

// Drops the edits of the client shown as `shown`, if it still says the same.
// Returns whether it did.
export function discardStuckEdits(shown: HeldEdits): boolean {
	const entry = [...clients].find((client) => ids.get(client) === shown.id);
	if (!entry?.stuck || !held.includes(shown)) return false;
	abandon(entry);
	return true;
}

// Closes this account's clients once the user has chosen to delete what they
// hold, or the account is gone. Never refuses: what cannot be saved is dropped.
export async function discardZeroClients(userID: string): Promise<void> {
	const own = [...clients].filter(({ zero }) => zero.userID === userID);
	await Promise.all(
		own.map(async (entry) => {
			entry.privateQueue?.discard("all");
			if (!neverOpened(entry)) {
				const limit = new AbortController();
				await Promise.race([
					retire(entry, true).catch((error: unknown) =>
						console.error("Closing discarded data failed", error),
					),
					after(DISCARD_MS, limit.signal),
				]);
				limit.abort();
			}
			if (clients.has(entry)) abandon(entry);
		}),
	);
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

// Held beside the replica's lock by clients that take private edits.
const privateLockName = (userID: string) => `ditero:private-edits:${userID}`;

// Whether another page may be making private edits that are not on the device yet.
// Call when this page runs no client. A page that only starts later is no concern:
// it talks to the server itself, and sends its edits there on its own. Undefined
// when that cannot be told, as without Web Locks.
export async function privateEditsElsewhere(
	userID: string,
): Promise<boolean | undefined> {
	try {
		const snapshot = await globalThis.navigator?.locks?.query();
		return snapshot?.held?.some(({ name }) => name === privateLockName(userID));
	} catch (error) {
		console.error("Looking for private edits in other tabs failed", error);
		return undefined;
	}
}

type ReplicaLock = { granted: Promise<void>; unlock: () => void };

// Shows other tabs that a client is running; the browser releases it if this
// page dies. Unavailable on plain HTTP.
function lockReplica(userID: string, privateEdits = false): ReplicaLock {
	const locks = globalThis.navigator?.locks;
	if (!locks) return { granted: Promise.resolve(), unlock: () => {} };
	let unlock!: () => void;
	const held = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	// Never waited for: nobody takes it for themselves alone.
	if (privateEdits)
		locks
			.request(privateLockName(userID), { mode: "shared" }, () => held)
			.catch((error: unknown) => {
				console.error("Locking private edits failed", error);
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
		stuck: false,
	};
	clients.add(entry);
	if (zero.idbName) opened.set(accountId, zero.idbName);
	rememberReplica(zero);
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
		if (storage?.reader) return refuse("Zero client only reads");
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
			if (entry.stuck) updateHeldEdits();
		});
		if (entry.stuck) updateHeldEdits();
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

type StartOptions = {
	// The client will take private edits.
	privateEdits?: boolean;
	// Runs once every earlier client has closed, right before `create`. Returns
	// nothing if there is nothing to wait for; a rejection ends the start.
	check?: () => Promise<void> | undefined;
};

// Takes the account's lock first, so a removal in another tab never overlaps a
// client that is starting. The client `create` registers keeps the lock. Closes
// a reader, also one that is starting, before the new client exists.
export function createAfterZeroRetirement<T>(
	userID: string,
	create: () => T,
	isCancelled: () => boolean,
	options: StartOptions = {},
): Promise<T | undefined> {
	for (const entry of clients) if (entry.storage?.reader) void retire(entry);
	const start = startClient(userID, create, isCancelled, options);
	syncStarts.add(start);
	const settled = () => syncStarts.delete(start);
	start.then(settled, settled);
	return start;
}

// The same for a client that only reads. One that syncs always goes first.
export async function createReaderAfterZeroRetirement<T>(
	userID: string,
	create: () => T,
	isCancelled: () => boolean,
): Promise<T | undefined> {
	let superseded = false;
	while (!isCancelled()) {
		await Promise.allSettled(syncStarts);
		const reader = await startClient(userID, create, () => {
			superseded = syncStarts.size > 0;
			return superseded || isCancelled() || clients.size > 0;
		});
		if (reader || !superseded) return reader;
	}
	return undefined;
}

async function startClient<T>(
	userID: string,
	create: () => T,
	isCancelled: () => boolean,
	{ privateEdits, check }: StartOptions = {},
): Promise<T | undefined> {
	await waitForZeroRetirements();
	await Promise.allSettled(removals);
	const lock = lockReplica(userID, privateEdits);
	await lock.granted;
	if (!isCancelled()) {
		try {
			const checking = check?.();
			if (checking) await checking;
		} catch (error) {
			lock.unlock();
			throw error;
		}
	}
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
	keepReaders = false,
}: {
	retryFailed?: boolean;
	keepReaders?: boolean;
} = {}): Promise<void> {
	await Promise.all(
		[...clients]
			.filter(({ storage }) => !(keepReaders && storage?.reader))
			.map((entry) => retire(entry, retryFailed)),
	);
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
// left to retirement, which refuses to close them. Edits that cannot be counted,
// or not in time, may be unsynced.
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
		const limit = new AbortController();
		const late = after(
			Math.max(deadline - Date.now(), COUNT_MS),
			limit.signal,
		).then(() => 1);
		const counts = await Promise.all(
			[...clients].map(({ storage }) =>
				storage && !storage.storageFailed()
					? Promise.race([storage.pendingMutations().catch(() => 1), late])
					: 0,
			),
		);
		limit.abort();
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
