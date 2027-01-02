import { isPrivateMutator } from "../../domain/private-mutation-input.ts";
import {
	type EarlierEditRecovery,
	readRecoveryGroups,
} from "./earlier-edit-recovery.ts";

// Zero keeps each client schema version in its own IndexedDB database. A new
// Zero protocol (1.9 to 1.11) or Ditero schema starts an empty one, and edits
// that never reached the server stay behind in the earlier one: Zero runs
// without mutation recovery. Ditero's Zero patch keeps its collector from
// dropping them. The running database can hold such edits too: when the server
// lost or reset its sync state, Zero disables the client group and starts
// another. The scan opens only databases the browser already lists, so it never
// creates one, and changes none but damaged copies.
// Ditero's Zero patch also sets a corrupt database aside: its registry entry
// gets `corruptAt`, and Zero goes on in a fresh one named `<name>~<number>`. The
// damaged copy stays while it holds unsent edits or cannot tell. The scan empties
// and deletes one that holds none; others only go when the user gives them up, in
// the notice or by signing out. The entry stays so that the name is not used
// again, with `corruptAt` 0: Zero stops creating databases after several recent
// corruptions, and this one no longer counts.
// The layout matches Zero's replicache format 7 (1.9 through 1.11): a
// databases registry, then per database a "client-groups" head whose chunk
// maps each client group to its local and server-acknowledged mutation IDs.
const REGISTRY = "replicache-dbs-v0";
const STORE = "chunks";
const FORMAT = 7;

type RegistryEntry = {
	name?: unknown;
	replicacheName?: unknown;
	replicacheFormatVersion?: unknown;
	corruptAt?: unknown;
	// Set here once a corrupt database was emptied.
	erasedAt?: unknown;
};
type RegisteredDatabase = RegistryEntry & { name: string; version: number };
type ClientGroup = {
	headHash?: unknown;
	disabled?: boolean;
	mutationIDs?: Record<string, number>;
	lastServerAckdMutationIDs?: Record<string, number>;
};

export type EarlierEditsScan = {
	// Databases confirmed to hold edits the server never acknowledged.
	found: string[];
	// Some database could not be checked in time (blocked, hung, over the
	// candidate cap or unreadable), so `found` may be missing entries.
	incomplete: boolean;
	// The browser's list of databases is damaged, so none could be checked and
	// Zero runs in memory.
	listDamaged?: true;
	// Also in `found`: what the running client should be using, if it had to go
	// on in memory. A later start may still send these edits.
	unopened?: string;
	// Databases set aside as corrupt that hold such edits, or may hold some.
	// `unreadable` lists those with an edit that cannot be read.
	damaged?: { names: string[]; unreadable: string[] };
};
export type EarlierEditsScanOptions = {
	idb?: IDBFactory;
	// Per IndexedDB request. A blocked open or a frozen tab must not hold the
	// scan.
	requestTimeoutMs?: number;
	// Whole scan, across every database.
	totalTimeoutMs?: number;
	maxCandidates?: number;
	// The running client has no database, so nothing on disk is its own.
	inMemory?: boolean;
	// No other tab runs a client of this account, so none has a database open.
	alone?: boolean;
};

const REQUEST_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 30_000;
const MAX_CANDIDATES = 20;
const MAX_RECOVERY_ROWS = 2_000;
// As in Zero's collector: how long an unused database is kept.
const UNUSED_MS = 2 * 24 * 60 * 60 * 1000;

class ScanTimeout extends Error {}
class DatabaseGone extends Error {}
// Databases missing from a damaged list must not pass for checked or erased.
class DamagedRegistry extends Error {}

// Rejects when `ms` pass first. `onLate` receives a result that arrives after
// that, so a late successful open can still be closed.
function bounded<T>(
	start: (
		resolve: (value: T) => void,
		reject: (reason: unknown) => void,
	) => void,
	ms: number,
	onLate?: (value: T) => void,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new ScanTimeout());
		}, ms);
		start(
			(value) => {
				if (settled) return onLate?.(value);
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(reason) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(reason);
			},
		);
	});
}

function request<T>(req: IDBRequest<T>, ms: number): Promise<T> {
	return bounded<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	}, ms);
}

function openExisting(
	idb: IDBFactory,
	name: string,
	ms: number,
): Promise<IDBDatabase> {
	return bounded<IDBDatabase>(
		(resolve, reject) => {
			const req = idb.open(name);
			// Listed databases never upgrade; if one vanished, do not recreate it.
			req.onupgradeneeded = () => {
				req.transaction?.abort();
				reject(new DatabaseGone(`IndexedDB ${name} disappeared`));
			};
			// Never queue behind another connection's version change or delete.
			req.onblocked = () => reject(new ScanTimeout());
			req.onsuccess = () => {
				const db = req.result;
				// Yield to any upgrade or delete (Zero's collector) at once.
				db.onversionchange = () => db.close();
				resolve(db);
			};
			req.onerror = () => reject(req.error);
		},
		ms,
		(db) => db.close(),
	);
}

// Mirrors Zero's clientGroupHasPendingMutations, apart from `ignored` clients.
function hasPending(
	group: ClientGroup,
	ignored: readonly string[] = [],
): boolean {
	const acked = group.lastServerAckdMutationIDs ?? {};
	return Object.entries(group.mutationIDs ?? {}).some(
		([client, id]) => !ignored.includes(client) && id > (acked[client] ?? 0),
	);
}

async function readChunk(
	store: IDBObjectStore,
	hash: unknown,
	ms: () => number,
): Promise<Record<string, unknown>> {
	const data: unknown =
		typeof hash === "string"
			? await request(store.get(`c/${hash}/d`), ms())
			: undefined;
	if (typeof data !== "object" || data === null)
		throw new Error("Missing or invalid chunk");
	return data as Record<string, unknown>;
}

// `store` must stay in one transaction, or a write in between could delete the
// chunk.
async function readClientGroups(
	store: IDBObjectStore,
	ms: () => number,
): Promise<ClientGroup[]> {
	const head: unknown = await request(store.get("h/client-groups"), ms());
	if (head === undefined) {
		if ((await request(store.count(), ms())) > 0)
			throw new Error("Missing list of client groups");
		return [];
	}
	return Object.values(
		(await readChunk(store, head, ms)) as Record<string, ClientGroup>,
	);
}

async function storeHasPending(
	store: IDBObjectStore,
	ms: () => number,
	counts: (group: ClientGroup) => boolean = (group) => hasPending(group),
): Promise<boolean> {
	return (await readClientGroups(store, ms)).some(counts);
}

async function databaseHasPending(
	idb: IDBFactory,
	name: string,
	ms: () => number,
	check: (store: IDBObjectStore, ms: () => number) => Promise<boolean>,
): Promise<boolean> {
	const db = await openExisting(idb, name, ms());
	try {
		if (!db.objectStoreNames.contains(STORE)) return false;
		return await check(
			db.transaction(STORE, "readonly").objectStore(STORE),
			ms,
		);
	} finally {
		db.close();
	}
}

// Whether every unacknowledged edit of the group is still there. They form a
// chain of local commits (type 4) from the newest back to a snapshot (type 5).
async function editsReadable(
	store: IDBObjectStore,
	group: ClientGroup,
	ms: () => number,
): Promise<boolean> {
	const acked = group.lastServerAckdMutationIDs ?? {};
	const next = new Map(Object.entries(group.mutationIDs ?? {}));
	let hash: unknown = group.headHash;
	while ([...next].some(([client, id]) => id > (acked[client] ?? 0))) {
		const { meta } = (await readChunk(store, hash, ms)) as {
			meta?: {
				type?: unknown;
				clientID?: unknown;
				mutationID?: unknown;
				basisHash?: unknown;
			};
		};
		if (meta?.type !== 4 || typeof meta.clientID !== "string") return false;
		// Also ends a chain that loops: no edit counts twice.
		const id = next.get(meta.clientID);
		if (id === undefined || id !== meta.mutationID) return false;
		next.set(meta.clientID, id - 1);
		hash = meta.basisHash;
	}
	return true;
}

function countersValid(group: ClientGroup | undefined): boolean {
	return [group?.mutationIDs, group?.lastServerAckdMutationIDs].every(
		(ids) =>
			typeof ids === "object" &&
			ids !== null &&
			Object.values(ids).every(Number.isSafeInteger),
	);
}

type DamagedContent = { edits: boolean; unreadable: boolean };

async function inspectDamaged(
	store: IDBObjectStore,
	ms: () => number,
	running: readonly string[] = [],
): Promise<DamagedContent> {
	let edits = false;
	try {
		const groups = await readClientGroups(store, ms);
		// Zero always writes some, so without any only an emptied copy is intact.
		if (groups.length === 0)
			return { edits, unreadable: (await request(store.count(), ms())) > 0 };
		if (!groups.every(countersValid)) return { edits, unreadable: true };
		const pending = groups.filter((group) => hasPending(group, running));
		edits = pending.length > 0;
		for (const group of pending)
			if (!(await editsReadable(store, group, ms)))
				return { edits, unreadable: true };
		return { edits, unreadable: false };
	} catch (error) {
		if (error instanceof ScanTimeout) throw error;
		return { edits, unreadable: true };
	}
}

// Whether a database may hold edits the server never acknowledged. A damaged
// copy also counts when they cannot be read. `running` clients are skipped.
async function storeMayHoldEdits(
	store: IDBObjectStore,
	ms: () => number,
	damaged: boolean,
	running: readonly string[] = [],
): Promise<boolean> {
	if (!damaged)
		return storeHasPending(store, ms, (group) => hasPending(group, running));
	const { edits, unreadable } = await inspectDamaged(store, ms, running);
	return edits || unreadable;
}

// Zero refuses the same lists (`assertIndexedDBDatabaseRecord` in Ditero's Zero
// patch). If only one of them did, edits would be hidden without a notice.
function registryEntries(
	record: unknown,
): Record<string, RegistryEntry & { name: string }> {
	const plain = (value: unknown): value is Record<string, unknown> =>
		Object.prototype.toString.call(value) === "[object Object]";
	if (
		!plain(record) ||
		!Object.entries(record).every(
			([key, entry]) =>
				plain(entry) &&
				entry.name === key &&
				typeof entry.replicacheName === "string" &&
				typeof entry.schemaVersion === "string" &&
				Number.isFinite(entry.replicacheFormatVersion) &&
				[
					entry.lastOpenedTimestampMS,
					entry.generation,
					entry.corruptAt,
					entry.erasedAt,
				].every((value) => value === undefined || Number.isFinite(value)),
		)
	)
		throw new DamagedRegistry();
	return record as ReturnType<typeof registryEntries>;
}

async function readRegistry(
	store: IDBObjectStore,
	ms: () => number,
): Promise<ReturnType<typeof registryEntries>> {
	const record: unknown = await request(store.get("dbs"), ms());
	// Only a missing key is a new list; a stored `undefined` is a damaged one.
	if (record === undefined && (await request(store.count("dbs"), ms())) === 0)
		return {};
	return registryEntries(record);
}

// Databases Zero registered that still exist. `step` bounds each request.
async function registeredDatabases(
	idb: IDBFactory,
	step: () => number,
): Promise<RegisteredDatabase[]> {
	const listed = new Map(
		(
			await bounded<IDBDatabaseInfo[]>(
				(resolve, reject) => idb.databases().then(resolve, reject),
				step(),
			)
		).map((db) => [db.name, db.version ?? 1]),
	);
	if (!listed.has(REGISTRY)) return [];
	const registry = await openExisting(idb, REGISTRY, step());
	try {
		const store = registry.transaction(STORE, "readonly").objectStore(STORE);
		return Object.values(await readRegistry(store, step)).flatMap((entry) => {
			const version = listed.get(entry.name);
			return version === undefined ? [] : [{ ...entry, version }];
		});
	} finally {
		registry.close();
	}
}

function boundedSteps(): () => number {
	const deadline = Date.now() + TOTAL_TIMEOUT_MS;
	return () => Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()));
}

// The storage scope (server, on native) that a Zero database belongs to.
export function databaseScope(idbName: string): string | undefined {
	return /^rep:(.+):\d+:[^:]*$/.exec(idbName)?.[1];
}

function isAccountScope(scope: string, userID: string): boolean {
	const prefix = `zero-${userID}-`;
	return (
		scope.startsWith(prefix) &&
		// The rest is Zero's base-36 scope hash, so no longer ID can match.
		/^[0-9a-z]+$/.test(scope.slice(prefix.length))
	);
}

export type AccountDatabase = {
	name: string;
	version: number;
	readable: boolean;
	// Set aside as corrupt.
	damaged: boolean;
};

// Every database Zero keeps for this account, in any schema version. Without a
// `scope`, every storage scope counts.
export async function accountDatabases(
	userID: string,
	scope?: string,
	idb: IDBFactory = indexedDB,
): Promise<AccountDatabase[]> {
	return (await registeredDatabases(idb, boundedSteps())).flatMap(
		({ name, version, replicacheName, replicacheFormatVersion, corruptAt }) => {
			if (typeof replicacheName !== "string") return [];
			const owned =
				scope !== undefined
					? replicacheName === scope
					: isAccountScope(replicacheName, userID);
			return owned
				? [
						{
							name,
							version,
							readable: replicacheFormatVersion === FORMAT,
							damaged: corruptAt !== undefined,
						},
					]
				: [];
		},
	);
}

// Whether a database may hold edits the server never acknowledged. One that
// cannot be read counts, so nobody is told their edits are safe on a guess.
// `running` clients are skipped: they know their own state better than the disk.
export async function mayHoldUnsyncedEdits(
	{ name, readable, damaged }: AccountDatabase,
	running: readonly string[] = [],
	idb: IDBFactory = indexedDB,
): Promise<boolean> {
	if (!readable) return true;
	return databaseHasPending(idb, name, boundedSteps(), (store, ms) =>
		storeMayHoldEdits(store, ms, damaged, running),
	).catch(() => true);
}

// Empties a database unless it holds unacknowledged edits, and reports whether
// it did. A version change closes every other connection first, other tabs'
// included, and the check and the erase share its transaction, so no edit can be
// saved between them. Anything that goes wrong leaves the data in place.
export function eraseDatabase(
	{ name, version, readable, damaged }: AccountDatabase,
	discardEdits: boolean,
	timeoutMs = REQUEST_TIMEOUT_MS,
	idb: IDBFactory = indexedDB,
): Promise<boolean> {
	if (!readable && !discardEdits) return Promise.resolve(false);
	return new Promise((resolve, reject) => {
		let abandoned = false;
		// Stays false when no upgrade ran because the version moved on meanwhile.
		let erased = false;
		const req = idb.open(name, version + 1);
		// Only a connection that ignores the version change can hold this up. The
		// request cannot be withdrawn, so if it runs late it changes nothing.
		const timer = setTimeout(() => {
			abandoned = true;
			resolve(false);
		}, timeoutMs);
		req.onupgradeneeded = ({ oldVersion }) => {
			clearTimeout(timer);
			const tx = req.transaction;
			if (!tx || abandoned || oldVersion === 0) {
				tx?.abort();
				// Deleted since it was listed; aborting keeps it that way.
				resolve(true);
				return;
			}
			if (!req.result.objectStoreNames.contains(STORE)) {
				erased = true;
				return;
			}
			const store = tx.objectStore(STORE);
			const erase = () => {
				store.clear();
				erased = true;
			};
			if (discardEdits) {
				erase();
				return;
			}
			storeMayHoldEdits(store, () => timeoutMs, damaged).then(
				(pending) => {
					if (pending) tx.abort();
					else erase();
				},
				() => tx.abort(),
			);
		};
		req.onsuccess = () => {
			req.result.close();
			clearTimeout(timer);
			resolve(erased);
		};
		req.onerror = (event) => {
			event.preventDefault();
			clearTimeout(timer);
			if (req.error?.name === "AbortError") resolve(false);
			else reject(req.error);
		};
	});
}

// Another tab can still be running on the damaged copy and save an edit to it.
async function usedLately(
	store: IDBObjectStore,
	corruptAt: unknown,
	ms: () => number,
): Promise<boolean> {
	if ((await request(store.count(), ms())) === 0) return false;
	const recent = (time: unknown) => {
		if (typeof time !== "number") throw new Error("Invalid time");
		return Date.now() - time < UNUSED_MS;
	};
	try {
		const head: unknown = await request(store.get("h/clients"), ms());
		return Object.values(await readChunk(store, head, ms)).some((client) =>
			recent(
				(client as { heartbeatTimestampMs?: unknown }).heartbeatTimestampMs,
			),
		);
	} catch (error) {
		if (error instanceof ScanTimeout) throw error;
		return recent(corruptAt);
	}
}

// Stops counting an emptied copy, then deletes it if `unused`. A tab that still
// has it open would take the deletion for a storage failure, so until then the
// empty database stays and a later scan deletes it.
export async function forgetDamagedCopy(
	name: string,
	unused: boolean,
	ms: () => number = boundedSteps(),
	idb: IDBFactory = indexedDB,
): Promise<void> {
	const registry = await openExisting(idb, REGISTRY, ms());
	try {
		const tx = registry.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		const record = await readRegistry(store, ms);
		const entry = record[name];
		if (entry && entry.erasedAt === undefined)
			await bounded<void>((resolve, reject) => {
				tx.oncomplete = () => resolve();
				tx.onabort = () => reject(tx.error);
				const erased = { ...entry, corruptAt: 0, erasedAt: Date.now() };
				store.put({ ...record, [name]: erased }, "dbs");
			}, ms());
	} finally {
		registry.close();
	}
	if (!unused) return;
	// Nothing is left in it, so failing here costs no more than another attempt.
	await bounded<void>((resolve, reject) => {
		const req = idb.deleteDatabase(name);
		req.onsuccess = () => resolve();
		req.onerror = () => reject(req.error);
	}, ms()).catch((error: unknown) => {
		console.error("Deleting an emptied database failed", error);
	});
}

// Reports what a damaged copy holds and deletes it if that is nothing unsent
// and no tab used it lately. One transaction, so no other tab can save an edit
// between the check and the erase.
async function settleDamaged(
	idb: IDBFactory,
	name: string,
	corruptAt: unknown,
	ms: () => number,
): Promise<DamagedContent> {
	const db = await openExisting(idb, name, ms());
	try {
		if (db.objectStoreNames.contains(STORE)) {
			const tx = db.transaction(STORE, "readwrite");
			const store = tx.objectStore(STORE);
			const content = await inspectDamaged(store, ms);
			if (
				content.edits ||
				content.unreadable ||
				(await usedLately(store, corruptAt, ms))
			)
				return content;
			await clear(tx, ms());
		}
	} finally {
		db.close();
	}
	await forgetDamagedCopy(name, true, ms, idb);
	return { edits: false, unreadable: false };
}

function clear(tx: IDBTransaction, ms: number): Promise<void> {
	return bounded<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onabort = () => reject(tx.error);
		tx.objectStore(STORE).clear();
	}, ms);
}

// Deletes the edits in a damaged copy that a scan reported. Rejects if they may
// still be there. `alone` as for the scan.
export async function discardDamagedCopy(
	name: string,
	alone: boolean,
	idb: IDBFactory = indexedDB,
): Promise<void> {
	const ms = boundedSteps();
	try {
		const db = await openExisting(idb, name, ms());
		try {
			if (db.objectStoreNames.contains(STORE))
				await clear(db.transaction(STORE, "readwrite"), ms());
		} finally {
			db.close();
		}
	} catch (error) {
		// Another tab was faster.
		if (!(error instanceof DatabaseGone)) throw error;
	}
	await forgetDamagedCopy(name, alone, ms, idb);
}

// `scan` without the damaged copies deleted since.
export function withoutCopies(
	scan: EarlierEditsScan,
	deleted: readonly string[],
): EarlierEditsScan {
	const left = (names: string[]) =>
		names.filter((name) => !deleted.includes(name));
	const names = left(scan.damaged?.names ?? []);
	return {
		...scan,
		found: left(scan.found),
		damaged: names.length
			? { names, unreadable: left(scan.damaged?.unreadable ?? []) }
			: undefined,
	};
}

// Scans once the client has opened: only then is it known which database it
// uses, or that it went on in memory. Storage that fails later leaves the client
// on its database.
export async function scanOnceOpen(
	client: { idbName: string; pendingMutations(): Promise<number> },
	storageFailure: () => { inMemory: boolean } | undefined,
	onSnapshot: (scan: EarlierEditsScan) => void,
	options: EarlierEditsScanOptions = {},
): Promise<EarlierEditsScan> {
	const opened = await bounded<boolean>((resolve, reject) => {
		client.pendingMutations().then(() => resolve(true), reject);
	}, options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS).catch(() => false);
	return scanEarlierUnsyncedEdits(client.idbName, onSnapshot, {
		...options,
		inMemory: storageFailure()?.inMemory ?? !opened,
	});
}

// Checks this account and storage scope for edits the server never acknowledged
// and the running Zero, whose database is `idbName` unless `inMemory` is set,
// will not send. Every
// request, the whole scan and the candidate count are bounded; whatever could
// not be checked sets `incomplete`. `onSnapshot` receives each new state as
// soon as it is known, so one blocked database never hides another's result.
export async function scanEarlierUnsyncedEdits(
	idbName: string,
	onSnapshot: (scan: EarlierEditsScan) => void,
	options: EarlierEditsScanOptions = {},
): Promise<EarlierEditsScan> {
	const scope = databaseScope(idbName);
	if (!scope) throw new Error(`Unexpected Zero database name ${idbName}`);
	const {
		idb = indexedDB,
		requestTimeoutMs = REQUEST_TIMEOUT_MS,
		totalTimeoutMs = TOTAL_TIMEOUT_MS,
		maxCandidates = MAX_CANDIDATES,
		inMemory = false,
		alone = false,
	} = options;
	const deadline = Date.now() + totalTimeoutMs;
	const step = () =>
		Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()));
	const state: EarlierEditsScan = { found: [], incomplete: false };
	const publish = () => onSnapshot({ ...state, found: [...state.found] });
	const giveUp = () => {
		if (state.incomplete) return;
		state.incomplete = true;
		publish();
	};

	let entries: RegisteredDatabase[];
	try {
		entries = await registeredDatabases(idb, step);
	} catch (error) {
		if (error instanceof DamagedRegistry) state.listDamaged = true;
		giveUp();
		return state;
	}
	const own = entries.filter(
		(entry) =>
			entry.replicacheName === scope &&
			entry.replicacheFormatVersion === FORMAT,
	);
	// Emptied copies that a tab may have had open back then.
	const erased = own.filter(({ erasedAt }) => erasedAt !== undefined);
	const candidates = own.filter((entry) => !erased.includes(entry));
	const base = (name: string) => name.replace(/~\d+$/, "");
	if (candidates.length > maxCandidates) giveUp();
	await Promise.all([
		...erased.map(({ name, erasedAt }) =>
			alone || Date.now() - Number(erasedAt) >= UNUSED_MS
				? forgetDamagedCopy(name, true, step, idb).catch((error: unknown) => {
						console.error("Deleting an emptied database failed", error);
					})
				: undefined,
		),
		...candidates.slice(0, maxCandidates).map(async ({ name, corruptAt }) => {
			try {
				if (corruptAt !== undefined) {
					const { edits, unreadable } = await settleDamaged(
						idb,
						name,
						corruptAt,
						step,
					);
					if (!edits && !unreadable) return;
					if (edits) state.found.push(name);
					const { names = [], unreadable: lost = [] } = state.damaged ?? {};
					state.damaged = {
						names: [...names, name],
						unreadable: unreadable ? [...lost, name] : lost,
					};
					publish();
				} else if (
					await databaseHasPending(idb, name, step, (store, ms) =>
						storeHasPending(
							store,
							ms,
							name === idbName && !inMemory
								? (group) => group.disabled === true && hasPending(group)
								: undefined,
						),
					)
				) {
					state.found.push(name);
					// A failed client may not know the number in the name.
					if (inMemory && base(name) === base(idbName)) state.unopened = name;
					publish();
				}
			} catch {
				giveUp();
			}
		}),
	]);
	return state;
}

export async function findEarlierUnsyncedEdits(
	idbName: string,
	idb: IDBFactory = indexedDB,
): Promise<string[]> {
	return (await scanEarlierUnsyncedEdits(idbName, () => {}, { idb })).found;
}

async function databaseEdits(
	idb: IDBFactory,
	name: string,
	step: () => number,
	disabledOnly: boolean,
): Promise<EarlierEditRecovery> {
	const db = await openExisting(idb, name, step());
	try {
		const store = db.transaction(STORE, "readonly").objectStore(STORE);
		const read = (key: string) => {
			const ms = step();
			return request(store.get(key), ms);
		};
		const head = await read("h/client-groups");
		if (head === undefined && (await request(store.count(), step())) === 0)
			return { edits: [], incomplete: false };
		return await readRecoveryGroups(read, head, disabledOnly);
	} finally {
		db.close();
	}
}

export async function readEarlierUnsyncedEdits(
	idbName: string,
	{
		idb = indexedDB,
		inMemory = false,
		signal,
	}: { idb?: IDBFactory; inMemory?: boolean; signal?: AbortSignal } = {},
): Promise<EarlierEditRecovery> {
	const result: EarlierEditRecovery = { edits: [], incomplete: false };
	const scope = databaseScope(idbName);
	if (!scope) return { ...result, incomplete: true };
	const deadline = Date.now() + TOTAL_TIMEOUT_MS;
	const step = () => {
		signal?.throwIfAborted();
		const left = deadline - Date.now();
		if (left <= 0) throw new ScanTimeout();
		return Math.min(REQUEST_TIMEOUT_MS, left);
	};
	try {
		const own = (await registeredDatabases(idb, step)).filter(
			(entry) => entry.replicacheName === scope && entry.erasedAt === undefined,
		);
		const candidates = own.filter(
			(entry) => entry.replicacheFormatVersion === FORMAT,
		);
		result.incomplete =
			candidates.length !== own.length || candidates.length > MAX_CANDIDATES;
		for (const entry of candidates.slice(0, MAX_CANDIDATES)) {
			const rowsLeft = MAX_RECOVERY_ROWS - result.edits.length;
			if (rowsLeft === 0) {
				result.incomplete = true;
				break;
			}
			try {
				if (databaseScope(entry.name) !== scope)
					throw new Error("Mismatched database scope");
				const recovery = await databaseEdits(
					idb,
					entry.name,
					step,
					entry.name === idbName && !inMemory && entry.corruptAt === undefined,
				);
				result.edits.push(...recovery.edits.slice(-rowsLeft));
				result.incomplete ||=
					recovery.incomplete || recovery.edits.length > rowsLeft;
			} catch {
				result.incomplete = true;
			}
		}
	} catch {
		result.incomplete = true;
	}
	signal?.throwIfAborted();
	return result;
}

// Whether edits in private workspaces still wait on this device. Undefined when
// none was found but there may be some. Call while no client of the account runs,
// which could hold some that are not saved yet. Goes by the databases that exist:
// Zero opens its own by name, so one that its list lost counts too.
export async function holdsPrivateEdits(
	userID: string,
	idb: IDBFactory = indexedDB,
): Promise<boolean | undefined> {
	const step = boundedSteps();
	let unsure = false;
	try {
		const present = await bounded<IDBDatabaseInfo[]>(
			(resolve, reject) => idb.databases().then(resolve, reject),
			step(),
		);
		for (const { name = "" } of present) {
			if (!isAccountScope(databaseScope(name) ?? "", userID)) continue;
			if (!name.includes(`:${FORMAT}:`)) {
				unsure = true;
				continue;
			}
			try {
				const found = await databaseEdits(idb, name, step, false);
				if (
					found.edits.some(
						({ mutator }) => mutator && isPrivateMutator(mutator),
					)
				)
					return true;
				// One this version does not know could be private as well.
				unsure ||=
					found.incomplete || found.edits.some(({ mutator }) => !mutator);
			} catch {
				unsure = true;
			}
		}
	} catch {
		unsure = true;
	}
	return unsure ? undefined : false;
}
