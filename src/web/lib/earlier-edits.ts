// Zero keeps each client schema version in its own IndexedDB database. A new
// Zero protocol (1.9 to 1.11) or Ditero schema starts an empty one, and edits
// that never reached the server stay behind in the earlier one: Zero runs
// without mutation recovery. Ditero's Zero patch keeps its collector from
// dropping them. The running database can hold such edits too: when the server
// lost or reset its sync state, Zero disables the client group and starts
// another. This only reads. It opens databases the browser already lists, so it
// never creates one, and writes nothing.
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
};
type RegisteredDatabase = RegistryEntry & { name: string; version: number };
type ClientGroup = {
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
};
export type EarlierEditsScanOptions = {
	idb?: IDBFactory;
	// Per IndexedDB request. A blocked open or a frozen tab must not hold the
	// scan.
	requestTimeoutMs?: number;
	// Whole scan, across every database.
	totalTimeoutMs?: number;
	maxCandidates?: number;
};

const REQUEST_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 30_000;
const MAX_CANDIDATES = 20;

class ScanTimeout extends Error {}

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
				reject(new Error(`IndexedDB ${name} disappeared`));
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

async function read(
	db: IDBDatabase,
	keys: string[],
	ms: number,
): Promise<unknown[]> {
	const store = db.transaction(STORE, "readonly").objectStore(STORE);
	return Promise.all(keys.map((key) => request(store.get(key), ms)));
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

// `store` must stay in one transaction, or a write in between could delete the
// chunk.
async function storeHasPending(
	store: IDBObjectStore,
	ms: number,
	counts: (group: ClientGroup) => boolean = (group) => hasPending(group),
): Promise<boolean> {
	const head = await request(store.get("h/client-groups"), ms);
	if (typeof head !== "string") return false;
	const groups: unknown = await request(store.get(`c/${head}/d`), ms);
	if (typeof groups !== "object" || groups === null) return false;
	return Object.values(groups as Record<string, ClientGroup>).some(counts);
}

async function databaseHasPending(
	idb: IDBFactory,
	name: string,
	ms: () => number,
	counts?: (group: ClientGroup) => boolean,
): Promise<boolean> {
	const db = await openExisting(idb, name, ms());
	try {
		if (!db.objectStoreNames.contains(STORE)) return false;
		return await storeHasPending(
			db.transaction(STORE, "readonly").objectStore(STORE),
			ms(),
			counts,
		);
	} finally {
		db.close();
	}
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
		const [record] = await read(registry, ["dbs"], step());
		return Object.values(
			(record ?? {}) as Record<string, RegistryEntry>,
		).flatMap((entry) => {
			if (typeof entry.name !== "string") return [];
			const version = listed.get(entry.name);
			return version === undefined
				? []
				: [{ ...entry, name: entry.name, version }];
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

export type AccountDatabase = {
	name: string;
	version: number;
	readable: boolean;
};

// Every database Zero keeps for this account, in any schema version. Without a
// `scope`, every storage scope counts.
export async function accountDatabases(
	userID: string,
	scope?: string,
	idb: IDBFactory = indexedDB,
): Promise<AccountDatabase[]> {
	const prefix = `zero-${userID}-`;
	return (await registeredDatabases(idb, boundedSteps())).flatMap(
		({ name, version, replicacheName, replicacheFormatVersion }) => {
			if (typeof replicacheName !== "string") return [];
			const owned =
				scope !== undefined
					? replicacheName === scope
					: replicacheName.startsWith(prefix) &&
						// The rest is Zero's base-36 scope hash, so no longer ID can match.
						/^[0-9a-z]+$/.test(replicacheName.slice(prefix.length));
			return owned
				? [{ name, version, readable: replicacheFormatVersion === FORMAT }]
				: [];
		},
	);
}

// Whether a database may hold edits the server never acknowledged. One that
// cannot be read counts, so nobody is told their edits are safe on a guess.
// `running` clients are skipped: they know their own state better than the disk.
export async function mayHoldUnsyncedEdits(
	{ name, readable }: AccountDatabase,
	running: readonly string[] = [],
	idb: IDBFactory = indexedDB,
): Promise<boolean> {
	if (!readable) return true;
	return databaseHasPending(idb, name, boundedSteps(), (group) =>
		hasPending(group, running),
	).catch(() => true);
}

// Empties a database unless it holds unacknowledged edits, and reports whether
// it did. A version change closes every other connection first, other tabs'
// included, and the check and the erase share its transaction, so no edit can be
// saved between them. Anything that goes wrong leaves the data in place.
export function eraseDatabase(
	{ name, version, readable }: AccountDatabase,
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
			storeHasPending(store, timeoutMs).then(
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

// Checks this account and storage scope for edits the server never acknowledged
// and the running Zero, whose database is `idbName`, will not send. Every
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
	} = options;
	const deadline = Date.now() + totalTimeoutMs;
	const step = () =>
		Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()));
	const state: EarlierEditsScan = { found: [], incomplete: false };
	const publish = () =>
		onSnapshot({ found: [...state.found], incomplete: state.incomplete });
	const giveUp = () => {
		if (state.incomplete) return;
		state.incomplete = true;
		publish();
	};

	let entries: RegisteredDatabase[];
	try {
		entries = await registeredDatabases(idb, step);
	} catch {
		giveUp();
		return state;
	}
	const candidates = entries.flatMap((entry) =>
		entry.replicacheName === scope && entry.replicacheFormatVersion === FORMAT
			? [entry.name]
			: [],
	);
	if (candidates.length > maxCandidates) giveUp();
	await Promise.all(
		candidates.slice(0, maxCandidates).map(async (name) => {
			try {
				if (
					await databaseHasPending(
						idb,
						name,
						step,
						name === idbName
							? (group) => group.disabled === true && hasPending(group)
							: undefined,
					)
				) {
					state.found.push(name);
					publish();
				}
			} catch {
				giveUp();
			}
		}),
	);
	return state;
}

export async function findEarlierUnsyncedEdits(
	idbName: string,
	idb: IDBFactory = indexedDB,
): Promise<string[]> {
	return (await scanEarlierUnsyncedEdits(idbName, () => {}, { idb })).found;
}
