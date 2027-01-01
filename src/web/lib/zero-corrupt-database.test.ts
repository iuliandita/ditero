import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import {
	createSchema,
	defineMutator,
	defineMutators,
	string,
	table,
	Zero,
} from "@rocicorp/zero";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/idb-store.js";
import { collectIDBDatabases } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/collect-idb-databases.js";
import { writeHeartbeat } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/heartbeat.js";
import { IDBDatabasesStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/idb-databases-store.js";
import { ReplicacheImpl } from "../../../node_modules/@rocicorp/zero/out/replicache/src/replicache-impl.js";
import { DeleteClientsManager } from "../../../node_modules/@rocicorp/zero/out/zero-client/src/client/delete-clients-manager.js";
import {
	discardDamagedCopy,
	type EarlierEditsScan,
	type EarlierEditsScanOptions,
	forgetDamagedCopy,
	scanEarlierUnsyncedEdits,
	scanOnceOpen,
} from "./earlier-edits.ts";
import { removeLocalReplicas } from "./sign-out.ts";

const DAY = 24 * 60 * 60 * 1000;
const reload = vi.fn();

// "Restarting" the app means opening another client once this was called.
beforeEach(() => {
	const items = new Map<string, string>();
	vi.stubGlobal("sessionStorage", {
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => items.set(key, value),
		removeItem: (key: string) => items.delete(key),
	});
	reload.mockReset();
	vi.stubGlobal("location", { reload, host: "localhost" });
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});
const reloads = (times = 1) =>
	vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(times), 4000);
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

const schema = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
});
const mutators = defineMutators({
	item: {
		add: defineMutator(async ({ tx, args }) => {
			const { id } = args as unknown as { id: string };
			// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
			await tx.mutate.item.upsert({ id });
		}),
	},
});

type Client = {
	idbName: string;
	clientGroupID: Promise<string>;
	mutate(request: unknown): { client: Promise<unknown> };
	pendingMutations(): Promise<number>;
	close(): Promise<void>;
};
const openClient = (userID: string, options: object = {}) =>
	new Zero({
		userID,
		cacheURL: null,
		schema,
		mutators,
		logSink: { log: () => {} },
		...options,
	} as never) as unknown as Client;

const add = (client: Client, id: string = randomUUID()) =>
	client.mutate(
		(mutators.item.add as unknown as (args: object) => unknown)({ id }),
	).client;

async function closeWithUnsentEdits(userID: string, edits = 1) {
	const client = openClient(userID);
	for (let i = 0; i < edits; i++) await add(client, `unsent-${i}`);
	if (!edits) await client.pendingMutations();
	await client.close();
	return client.idbName;
}

// Starts a client on a corrupt database and waits for the reload it asks for.
async function startAndReload(userID: string) {
	const before = reload.mock.calls.length;
	openClient(userID);
	await reloads(before + 1);
}

function done<T>(request: IDBRequest<T>) {
	return new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function onChunks<T>(
	name: string,
	work: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
	const db = await done(indexedDB.open(name));
	try {
		return await work(
			db.transaction("chunks", "readwrite").objectStore("chunks"),
		);
	} finally {
		db.close();
	}
}

const contents = (name: string) =>
	onChunks(name, async (store) => [
		await done(store.getAllKeys()),
		await done(store.getAll()),
	]);

const corruptClients = (name: string) =>
	onChunks(name, async (store) => {
		await done(store.put(-1, `c/${await done(store.get("h/clients"))}/r`));
	});

type Groups = Record<
	string,
	{
		headHash: string;
		mutationIDs: Record<string, number>;
		lastServerAckdMutationIDs: Record<string, number>;
	}
>;
async function groupsOf(store: IDBObjectStore) {
	const key = `c/${await done(store.get("h/client-groups"))}/d`;
	return { key, groups: (await done(store.get(key))) as Groups };
}

// Marks every edit confirmed, as the server's answer would.
const confirmEdits = (name: string) =>
	onChunks(name, async (store) => {
		const { key, groups } = await groupsOf(store);
		for (const group of Object.values(groups))
			group.lastServerAckdMutationIDs = group.mutationIDs;
		await done(store.put(groups, key));
	});

const openReplicache = (name: string, idbName?: string) =>
	new ReplicacheImpl(
		{
			name,
			schemaVersion: idbName?.split(":").at(-1) ?? "52.schema",
			kvStore: "idb",
			mutators: {
				write: async (tx: { set(key: string, value: string): Promise<void> }) =>
					await tx.set("edit", randomUUID()),
			},
			logSinks: [],
		},
		{
			enableScheduledPersist: false,
			enableScheduledRefresh: false,
			enableMutationRecovery: false,
			enablePullAndPushInOpen: false,
		},
	);

const scan = (
	client: { idbName: string },
	options?: EarlierEditsScanOptions,
): Promise<EarlierEditsScan> =>
	scanEarlierUnsyncedEdits(client.idbName, () => {}, options);
const listed = async () =>
	(await indexedDB.databases()).map(({ name }) => name as string);
// Runs Zero's collector as if nothing had been used for a year.
async function collect() {
	const create = (store: string) => new IDBStore(store);
	const drop = async (store: string) => {
		await done(indexedDB.deleteDatabase(store));
	};
	const registry = new IDBDatabasesStore(create);
	await collectIDBDatabases(
		registry,
		Date.now() + 365 * DAY,
		2 * DAY,
		{ create, drop },
		false,
		async () => {},
	);
	await registry.close();
}
const nothing = { found: [], incomplete: false };
// What the app keeps of Zero's callback.
const inMemoryAfter = (callback: ReturnType<typeof vi.fn>) =>
	callback.mock.calls.length
		? { inMemory: callback.mock.calls[0][1] as boolean }
		: undefined;

it("sets a corrupt database aside untouched and goes on in a fresh one", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID, 2);
	await corruptClients(name);
	const before = await contents(name);
	await startAndReload(userID);

	const client = openClient(userID);
	// The app asks before Zero has settled on the new name.
	const early = scanOnceOpen(
		client,
		() => undefined,
		() => {},
	);
	expect(await client.pendingMutations()).toBe(0);
	expect(client.idbName).toBe(`${name}~1`);
	const left = {
		found: [name],
		incomplete: false,
		damaged: { names: [name], unreadable: [] },
	};
	expect(await early).toEqual(left);
	await add(client);
	await client.close();

	const next = openClient(userID);
	expect(await next.pendingMutations()).toBe(1);
	expect(next.idbName).toBe(`${name}~1`);
	expect(await scan(next)).toEqual(left);
	expect(await contents(name)).toEqual(before);
	expect(reload).toHaveBeenCalledOnce();
	await next.close();
});

type Damage = (store: IDBObjectStore) => Promise<unknown>;
const headOf = async (store: IDBObjectStore) =>
	Object.values((await groupsOf(store)).groups)[0]?.headHash;

it.each<[string, Damage, Damage | undefined, boolean, boolean]>([
	[
		"the count of an unsent edit is invalid",
		async (store) => done(store.put(-1, `c/${await headOf(store)}/r`)),
		undefined,
		true,
		false,
	],
	[
		"an unsent edit is gone",
		async (store) => done(store.delete(`c/${await headOf(store)}/d`)),
		undefined,
		true,
		true,
	],
	[
		"the list of edits is gone",
		async (store) => done(store.put(-1, `c/${await headOf(store)}/r`)),
		async (store) => done(store.delete((await groupsOf(store)).key)),
		false,
		true,
	],
	[
		"the list of edits lost its head",
		async (store) => done(store.put(-1, `c/${await headOf(store)}/r`)),
		async (store) => done(store.delete("h/client-groups")),
		false,
		true,
	],
])("tells what it knows when %s", async (_, damage, more, found, unreadable) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID, 2);
	await onChunks(name, damage);
	await startAndReload(userID);
	if (more) await onChunks(name, more);
	const before = await contents(name);

	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(0);
	expect(await scan(client)).toEqual({
		found: found ? [name] : [],
		incomplete: false,
		damaged: { names: [name], unreadable: unreadable ? [name] : [] },
	});
	expect(await contents(name)).toEqual(before);
	await client.close();
});

it("converges on one fresh database when two tabs hit the corruption", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await corruptClients(name);
	openClient(userID);
	openClient(userID);
	await reloads(2);

	const tabs = [openClient(userID), openClient(userID)];
	const groups = await Promise.all(tabs.map((tab) => tab.clientGroupID));
	expect(tabs.map((tab) => tab.idbName)).toEqual([`${name}~1`, `${name}~1`]);
	expect(groups[0]).toBe(groups[1]);
	expect(await scan({ idbName: name })).toMatchObject({ found: [name] });
	await Promise.all(tabs.map((tab) => tab.close()));
	expect(reload).toHaveBeenCalledTimes(2);
});

it("keeps the edit of a tab that still runs on the corrupt database", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID, 0);
	// Not a Zero client: those on one page all close before a reload.
	const tab = openReplicache(/^rep:(.*):7:/.exec(name)?.[1] as string, name);
	tab.onUpdateNeeded = vi.fn();
	await tab.clientGroupID;
	await corruptClients(name);
	await startAndReload(userID);
	const client = openClient(userID);
	await client.pendingMutations();
	await vi.waitFor(() => expect(tab.onUpdateNeeded).toHaveBeenCalled());
	expect(await scan(client)).toEqual(nothing);

	await tab.mutate.write();
	await tab.close();
	expect(await scan(client)).toMatchObject({ found: [name] });
	expect(await client.pendingMutations()).toBe(0);
	await client.close();
});

// The only step is marking the database, so a crash is either before or after.
it("finds the corruption again when marking the database failed", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await corruptClients(name);
	const before = await contents(name);
	const put = IDBObjectStore.prototype.put;
	const full = vi
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(function (this: IDBObjectStore, value, key) {
			if (value?.[name]?.corruptAt !== undefined)
				throw new DOMException("full", "QuotaExceededError");
			return put.call(this, value, key);
		});
	const onStorageFailure = vi.fn();
	const memory = openClient(userID, { onStorageFailure });
	// It works in memory and does not reload into the same corruption.
	expect(
		await scanOnceOpen(
			memory,
			() => inMemoryAfter(onStorageFailure),
			() => {},
		),
	).toEqual({ found: [name], incomplete: false, unopened: name });
	expect(await memory.pendingMutations()).toBe(0);
	await settle();
	expect(onStorageFailure).toHaveBeenCalledOnce();
	expect(reload).not.toHaveBeenCalled();
	expect(await contents(name)).toEqual(before);
	await memory.close();
	full.mockRestore();

	await startAndReload(userID);
	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(0);
	expect(await scan(client)).toMatchObject({ found: [name] });
	expect(await contents(name)).toEqual(before);
	await client.close();
});

it("reports the edits in a healthy database that would not open", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const open = IDBFactory.prototype.open;
	const failing = vi
		.spyOn(IDBFactory.prototype, "open")
		.mockImplementation(function (this: IDBFactory, ...args) {
			if (args[0] !== name) return open.apply(this, args);
			const request = {} as IDBOpenDBRequest & { error: unknown };
			setTimeout(() => {
				request.error = new DOMException("failed", "UnknownError");
				request.onerror?.(new Event("error"));
			});
			return request;
		});
	const onStorageFailure = vi.fn();
	const memory = openClient(userID, { onStorageFailure });
	await memory.pendingMutations();
	failing.mockRestore();
	expect(
		await scanOnceOpen(
			memory,
			() => inMemoryAfter(onStorageFailure),
			() => {},
		),
	).toEqual({ found: [name], incomplete: false, unopened: name });
	await memory.close();
	// As the notice says: the next start has them.
	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(1);
	expect(
		await scanOnceOpen(
			client,
			() => undefined,
			() => {},
		),
	).toEqual(nothing);
	await client.close();
});

it.each([
	["counted its edits", false],
	["was still counting its edits", true],
])(
	"does not take a failure after opening for one to open, when it %s",
	async (_, counting) => {
		const userID = randomUUID();
		await closeWithUnsentEdits(userID);
		const onStorageFailure = vi.fn();
		const client = openClient(userID, { onStorageFailure });
		if (!counting) {
			expect(await client.pendingMutations()).toBe(1);
			vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
				throw new DOMException("full", "QuotaExceededError");
			});
			await add(client);
			await vi.waitFor(() => expect(onStorageFailure).toHaveBeenCalled(), 4000);
		} else {
			await client.clientGroupID;
			await settle();
			vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(
				() => {
					throw new DOMException("failed", "UnknownError");
				},
			);
		}
		const scanned = await scanOnceOpen(
			client,
			() => inMemoryAfter(onStorageFailure),
			() => {},
		);
		expect(onStorageFailure).toHaveBeenCalledOnce();
		expect(scanned).toEqual(nothing);
	},
	10_000,
);

it("goes on in memory when the app cannot reload", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await corruptClients(name);
	vi.stubGlobal("sessionStorage", {
		getItem: () => null,
		removeItem: () => {},
		setItem: () => {
			throw new DOMException("denied", "SecurityError");
		},
	});
	const onStorageFailure = vi.fn();
	const memory = openClient(userID, { onStorageFailure });
	expect(await memory.pendingMutations()).toBe(0);
	await settle();
	expect(onStorageFailure).toHaveBeenCalledOnce();
	expect(await scan(memory, { inMemory: true })).toMatchObject({
		damaged: { names: [name] },
	});
	await memory.close();
}, 5_000);

type Change = (store: IDBObjectStore) => Promise<unknown>;
const listHash = (store: IDBObjectStore, list: string) =>
	done(store.get(`h/${list}`)) as Promise<string>;
const setHead =
	(list: string, value: unknown): Change =>
	(store) =>
		done(store.put(value, `h/${list}`));
const setChunk =
	(list: string, part: string, value: unknown): Change =>
	async (store) =>
		done(store.put(value, `c/${await listHash(store, list)}/${part}`));
const setGroup =
	(change: object): Change =>
	async (store) => {
		const { key, groups } = await groupsOf(store);
		for (const group of Object.values(groups)) Object.assign(group, change);
		await done(store.put(groups, key));
	};
// Commits of the client group, from the newest to the snapshot it builds on.
const setCommit =
	(which: "newest" | "snapshot", change: (data: object) => unknown): Change =>
	async (store) => {
		let hash = Object.values((await groupsOf(store)).groups)[0].headHash;
		const load = async () =>
			(await done(store.get(`c/${hash}/d`))) as {
				meta: { basisHash: string };
			};
		if (which === "snapshot") hash = (await load()).meta.basisHash;
		const value = change(await load());
		if (value === undefined) await done(store.delete(`c/${hash}/d`));
		else await done(store.put(value, `c/${hash}/d`));
	};
const setRows =
	(value: unknown): Change =>
	async (store) => {
		const hash = Object.values((await groupsOf(store)).groups)[0].headHash;
		const { valueHash } = (await done(store.get(`c/${hash}/d`))) as {
			valueHash: string;
		};
		await done(store.put(value, `c/${valueHash}/d`));
	};

// What the scan can still tell about the unsent edit in the damaged copy.
type Left = "readable" | "known" | "unknown";
const damages: [string, Left, Change][] = [
	["no head of edits", "unknown", (s) => done(s.delete("h/client-groups"))],
	["a null head of edits", "unknown", setHead("client-groups", null)],
	["an empty head of edits", "unknown", setHead("client-groups", "")],
	["a numeric head of edits", "unknown", setHead("client-groups", 7)],
	["an invalid head of edits", "unknown", setHead("client-groups", "NO HASH")],
	["a dangling head of edits", "unknown", setHead("client-groups", "0abc")],
	[
		"the list of clients as its list of edits",
		"unknown",
		async (s) => setHead("client-groups", await listHash(s, "clients"))(s),
	],
	[
		"no list of edits",
		"unknown",
		async (s) => done(s.delete(`c/${await listHash(s, "client-groups")}/d`)),
	],
	["a null list of edits", "unknown", setChunk("client-groups", "d", null)],
	["a text list of edits", "unknown", setChunk("client-groups", "d", "x")],
	["an empty list of edits", "unknown", setChunk("client-groups", "d", {})],
	["invalid refs of edits", "readable", setChunk("client-groups", "m", "x")],
	["no counters", "unknown", setGroup({ mutationIDs: null })],
	["invalid counters", "unknown", setGroup({ mutationIDs: { a: "x" } })],
	["no mutators", "readable", setGroup({ mutatorNames: null })],
	["an invalid newest edit", "known", setGroup({ headHash: 5 })],
	["a dangling newest edit", "known", setGroup({ headHash: "0abc" })],
	["a null newest edit", "known", setCommit("newest", () => null)],
	[
		"a newest edit without details",
		"known",
		setCommit("newest", (data) => ({ ...data, meta: null })),
	],
	["no snapshot", "readable", setCommit("snapshot", () => undefined)],
	["a null snapshot", "readable", setCommit("snapshot", () => null)],
	[
		"a snapshot without counters",
		"readable",
		setCommit("snapshot", (data) => ({
			...data,
			meta: { type: 5, basisHash: null, cookieJSON: null },
		})),
	],
	["null rows", "readable", setRows(null)],
	["text rows", "readable", setRows("x")],
	["an invalid head of clients", "readable", setHead("clients", 7)],
	["a dangling head of clients", "readable", setHead("clients", "0abc")],
	["a null list of clients", "readable", setChunk("clients", "d", null)],
	["an invalid client", "readable", setChunk("clients", "d", { a: {} })],
	["invalid refs of clients", "readable", setChunk("clients", "m", 7)],
	[
		"neither list",
		"unknown",
		async (s) => {
			await done(s.delete("h/clients"));
			await done(s.delete("h/client-groups"));
		},
	],
];

it.each(
	damages,
)("sets a database aside that has %s, and never collects it", async (what, left, damage) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await onChunks(name, damage);
	const unused = await closeWithUnsentEdits(randomUUID(), 0);
	await collect();
	expect(await listed()).toContain(name);
	expect(await listed()).not.toContain(unused);
	const before = await contents(name);
	await startAndReload(userID);
	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(0);
	expect(client.idbName).toBe(`${name}~1`);
	expect(await scan(client)).toEqual({
		found: left === "unknown" ? [] : [name],
		incomplete: false,
		damaged: { names: [name], unreadable: left === "readable" ? [] : [name] },
	});
	// Zero reads the rows last, after it listed the new client.
	if (!what.endsWith(" rows")) expect(await contents(name)).toEqual(before);
	await client.close();
});

// None of these stop Zero, and nothing unsent is lost with them.
it.each<[string, Change]>([
	["no list of clients", (s) => done(s.delete("h/clients"))],
	["an empty list of clients", setChunk("clients", "d", {})],
	[
		"no refs",
		async (s) => done(s.delete(`c/${await listHash(s, "clients")}/m`)),
	],
])("goes on in a database that has %s", async (_, damage) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await onChunks(name, damage);
	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(1);
	expect(client.idbName).toBe(name);
	expect(reload).not.toHaveBeenCalled();
	await client.close();
});

it.each([
	["points nowhere", "0abc"],
	["is not valid", 7],
])("connects although the list of deleted clients %s", async (_, head) => {
	const tab = openReplicache(`zero-${randomUUID()}-key`);
	await tab.clientGroupID;
	await settle();
	await onChunks(tab.idbName, setHead("deleted-clients-v2", head));
	const manager = new DeleteClientsManager(
		() => {},
		tab.perdag,
		{} as never,
		tab.clientGroupID,
		tab.clientID,
	);
	expect(await manager.getDeletedClients()).toEqual([]);
	await tab.close();
});

// Every database of this browser is in one list, so each test restores it.
async function withRegistry(change: Change, work: () => Promise<void>) {
	const registry = "replicache-dbs-v0";
	const keys = ["dbs", "profileId"];
	const saved = await onChunks(registry, (store) =>
		Promise.all(keys.map((key) => done(store.get(key)))),
	);
	expect(saved).not.toContain(undefined);
	await onChunks(registry, change);
	try {
		await work();
	} finally {
		await onChunks(registry, (store) =>
			Promise.all(keys.map((key, i) => done(store.put(saved[i], key)))),
		);
	}
}

// Changes the list, or one entry of it, to a value no version ever wrote.
const list =
	(value: unknown): Change =>
	(s) =>
		done(s.put(value, "dbs"));
const entry =
	(change: object): Change =>
	async (s) => {
		const dbs = (await done(s.get("dbs"))) as Record<string, object>;
		const name = Object.keys(dbs).at(-1) as string;
		await done(s.put({ ...dbs, [name]: { ...dbs[name], ...change } }, "dbs"));
	};
const extra =
	(value: unknown): Change =>
	async (s) =>
		done(s.put({ ...((await done(s.get("dbs"))) as object), x: value }, "dbs"));

it.each<[string, Change]>([
	["text", list("x")],
	["empty text", list("")],
	["null", list(null)],
	["undefined", list(undefined)],
	["false", list(false)],
	["zero", list(0)],
	["an empty array", list([])],
	["an array", list([1])],
	["a map", list(new Map())],
	["a set", list(new Set())],
	["a date", list(new Date())],
	["missing an entry", extra(null)],
	["holding an array as an entry", extra([])],
	["holding an entry without a name", extra({})],
	["holding an entry under another name", entry({ name: "other" })],
	["lacking a storage scope", entry({ replicacheName: undefined })],
	["holding an invalid storage scope", entry({ replicacheName: 5 })],
	["lacking a format", entry({ replicacheFormatVersion: undefined })],
	["holding a format as text", entry({ replicacheFormatVersion: "7" })],
	["holding an impossible format", entry({ replicacheFormatVersion: NaN })],
	["lacking a schema version", entry({ schemaVersion: undefined })],
	["holding an invalid schema version", entry({ schemaVersion: null })],
	["holding an invalid opening time", entry({ lastOpenedTimestampMS: "x" })],
	["holding an invalid number of a copy", entry({ generation: null })],
	["holding an invalid time of damage", entry({ corruptAt: "x" })],
	["holding an invalid time of erasure", entry({ erasedAt: {} })],
])("runs in memory and hides nothing while the list of databases is %s", async (_, damage) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const edits = await contents(name);
	await withRegistry(damage, async () => {
		const before = await contents("replicache-dbs-v0");
		const onStorageFailure = vi.fn();
		const memory = openClient(userID, { onStorageFailure });
		expect(await memory.pendingMutations()).toBe(0);
		await settle();
		expect(onStorageFailure).toHaveBeenCalledOnce();
		expect(inMemoryAfter(onStorageFailure)).toEqual({ inMemory: true });
		expect(await scan(memory, { inMemory: true })).toEqual({
			found: [],
			incomplete: true,
			listDamaged: true,
		});
		expect(reload).not.toHaveBeenCalled();
		await memory.close();
		for (const discardEdits of [false, true])
			expect(await removeLocalReplicas(userID, discardEdits)).toEqual({
				dataKept: true,
			});
		await expect(forgetDamagedCopy(name, true)).rejects.toThrow();
		expect(await contents("replicache-dbs-v0")).toEqual(before);
		expect(await contents(name)).toEqual(edits);
	});
});

// Every version so far wrote the first four fields; the rest are optional.
const older = (change: object = {}) => {
	const replicacheName = `zero-${randomUUID()}-abc`;
	const entry = {
		name: `rep:${replicacheName}:7:1.schema`,
		replicacheName,
		replicacheFormatVersion: 7,
		schemaVersion: "1.schema",
		...change,
	};
	return { [entry.name]: entry };
};
it.each<[string, () => object]>([
	["written by earlier versions", older],
	["with an older format", () => older({ replicacheFormatVersion: 5 })],
	["with a newer format", () => older({ replicacheFormatVersion: 8 })],
	["without a schema version", () => older({ schemaVersion: "" })],
	["with an opening time", () => older({ lastOpenedTimestampMS: Date.now() })],
	["with an unknown field", () => older({ later: "x" })],
	["with a damaged copy", () => older({ corruptAt: Date.now() })],
	[
		"with an emptied copy",
		() => older({ generation: 1, corruptAt: 0, erasedAt: Date.now() }),
	],
])("accepts a list of databases %s", async (_, others) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const before = others();
	await withRegistry(
		async (s) =>
			done(
				s.put({ ...((await done(s.get("dbs"))) as object), ...before }, "dbs"),
			),
		async () => {
			const onStorageFailure = vi.fn();
			const client = openClient(userID, { onStorageFailure });
			expect(await client.pendingMutations()).toBe(1);
			expect(client.idbName).toBe(name);
			expect(await scan(client)).toEqual(nothing);
			await client.close();
			expect(onStorageFailure).not.toHaveBeenCalled();
			expect(
				await onChunks("replicache-dbs-v0", (s) => done(s.get("dbs"))),
			).toMatchObject(before);
			expect(await removeLocalReplicas(userID, true)).toEqual({
				dataKept: false,
			});
		},
	);
});

it("starts a new list of databases only when there is none", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await withRegistry(
		(s) => done(s.delete("dbs")),
		async () => {
			expect(await scan({ idbName: name })).toEqual(nothing);
			expect(await removeLocalReplicas(userID)).toEqual({ dataKept: false });
			await forgetDamagedCopy(name, false);
			expect(
				await onChunks("replicache-dbs-v0", (s) => done(s.count("dbs"))),
			).toBe(0);
			const client = openClient(userID);
			expect(await client.pendingMutations()).toBe(1);
			expect(await scan(client)).toEqual(nothing);
			await client.close();
		},
	);
});

it("replaces an invalid profile ID", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await withRegistry(
		(store) => done(store.put(5, "profileId")),
		async () => {
			const client = openClient(userID);
			expect(await client.pendingMutations()).toBe(1);
			expect(client.idbName).toBe(name);
			await client.close();
		},
	);
});

const setAside = async (userID: string) =>
	(
		Object.values(
			(await onChunks("replicache-dbs-v0", (store) =>
				done(store.get("dbs")),
			)) as object,
		) as { name: string; corruptAt?: number }[]
	).filter((db) => db.name.includes(userID) && db.corruptAt !== undefined);

async function expectHealthy(userID: string, clients: Client[], edits = 0) {
	for (const client of clients)
		expect(await client.pendingMutations()).toBe(edits);
	expect(new Set(clients.map(({ idbName }) => idbName)).size).toBe(1);
	expect(clients[0].idbName).not.toContain("~");
	expect(await setAside(userID)).toEqual([]);
	expect(await scan(clients[0])).toEqual(nothing);
	expect(reload).not.toHaveBeenCalled();
	for (const client of clients) await client.close();
}

it.each([
	0, 1,
])("takes no healthy database for a damaged one when tabs start at once, with %s unsent edits", async (edits) => {
	const userID = randomUUID();
	if (edits) await closeWithUnsentEdits(userID, edits);
	const tabs = Array.from({ length: 4 }, () => openClient(userID));
	await expectHealthy(userID, tabs, edits);
});

it("takes no healthy database for a damaged one after an update", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const updated = openClient(userID, {
		mutators: defineMutators({
			item: {
				add: defineMutator(async () => {}),
				extra: defineMutator(async () => {}),
			},
		}),
	});
	await expectHealthy(userID, [updated], 1);
	expect(updated.idbName).toBe(name);

	// A new schema starts an empty database next to the earlier one.
	const other = openClient(userID, {
		schema: createSchema({
			tables: [
				table("item")
					.columns({ id: string(), more: string() })
					.primaryKey("id"),
			],
		}),
	});
	expect(await other.pendingMutations()).toBe(0);
	expect(other.idbName).not.toBe(name);
	expect(await setAside(userID)).toEqual([]);
	expect(await scan(other)).toEqual({ found: [name], incomplete: false });
	await other.close();
});

it.each([
	0, 1,
])("takes no database for a damaged one after a start that broke off, with %s unsent edits", async (edits) => {
	// The browser can stop a start at any write, and the app at any moment.
	const put = IDBObjectStore.prototype.put;
	let writes = 0;
	for (let stop = 0; stop === 0 || stop <= writes; stop++) {
		const userID = randomUUID();
		if (edits) await closeWithUnsentEdits(userID, edits);
		writes = 0;
		const failing = vi
			.spyOn(IDBObjectStore.prototype, "put")
			.mockImplementation(function (this: IDBObjectStore, value, key) {
				if (++writes > stop) {
					this.transaction.abort();
					throw new DOMException("stopped", "AbortError");
				}
				return put.call(this, value, key);
			});
		const broken = openClient(userID);
		await broken.pendingMutations();
		failing.mockRestore();
		await broken.close();
		await expectHealthy(userID, [openClient(userID)], edits);
		if (stop > 50) throw new Error("A start never finished");
	}
	for (let ticks = 0; ticks < 40; ticks++) {
		const userID = randomUUID();
		if (edits) await closeWithUnsentEdits(userID, edits);
		const closed = openClient(userID);
		for (let i = 0; i < ticks; i++)
			await new Promise((resolve) => setImmediate(resolve));
		await closed.close();
		await expectHealthy(userID, [openClient(userID)], edits);
	}
}, 30_000);

const confirm = (tab: InstanceType<typeof ReplicacheImpl>) =>
	tab.poke({
		baseCookie: null,
		pullResponse: {
			cookie: 1,
			lastMutationIDChanges: { [tab.clientID]: 1 },
			patch: [],
		},
	} as never);

it("closes once its edits are confirmed after its database was deleted", async () => {
	const tab = openReplicache(`zero-${randomUUID()}-key`);
	const onStorageFailure = vi.fn();
	tab.onStorageFailure = onStorageFailure;
	await tab.mutate.write();
	await tab.persist();
	await done(indexedDB.deleteDatabase(tab.idbName));
	await expect(tab.close()).rejects.toMatchObject({ pendingMutations: 1 });
	expect(onStorageFailure).toHaveBeenCalledOnce();
	await confirm(tab);
	await tab.close();
	expect(await listed()).not.toContain(tab.idbName);
});

it.each([
	["deleted", (name: string) => done(indexedDB.deleteDatabase(name))],
	["emptied", (name: string) => onChunks(name, (store) => done(store.clear()))],
])("closes when its database was %s before it read its edits", async (_, remove) => {
	const name = `zero-${randomUUID()}-key`;
	const before = openReplicache(name);
	await before.mutate.write();
	await before.close();
	const tab = openReplicache(name);
	tab.onClientStateNotFound = vi.fn();
	await tab.clientGroupID;
	await settle();
	await remove(tab.idbName);
	await tab.close();
});

it("replaces a corrupt replacement, then stops and runs in memory", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const names = [name, `${name}~1`, `${name}~2`];
	for (const current of names) {
		if (current !== name) {
			const client = openClient(userID);
			await add(client);
			await client.close();
			expect(client.idbName).toBe(current);
		}
		await corruptClients(current);
		await startAndReload(userID);
	}
	const onStorageFailure = vi.fn();
	const memory = openClient(userID, { onStorageFailure });
	expect(await memory.pendingMutations()).toBe(0);
	await settle();
	expect(onStorageFailure).toHaveBeenCalledOnce();
	expect(reload).toHaveBeenCalledTimes(names.length);
	const { found, damaged } = await scan(memory);
	expect(found.sort()).toEqual(names);
	expect(damaged?.names.sort()).toEqual(names);
	await memory.close();

	// An hour later it tries again.
	const registered = await onChunks("replicache-dbs-v0", (store) =>
		done(store.get("dbs")),
	);
	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now + DAY / 23);
	const later = openClient(userID);
	await later.pendingMutations();
	expect(later.idbName).toBe(`${name}~3`);
	await later.close();
	vi.restoreAllMocks();
	await done(indexedDB.deleteDatabase(`${name}~3`));
	await onChunks("replicache-dbs-v0", (store) =>
		done(store.put(registered, "dbs")),
	);

	// Or right after the copies were deleted. They no longer count at all.
	for (const copy of names) await discardDamagedCopy(copy, true);
	const left = await listed();
	expect(names.filter((copy) => left.includes(copy))).toEqual([]);
	const client = openClient(userID);
	expect(await client.pendingMutations()).toBe(0);
	// Names of deleted copies are not used again.
	expect(client.idbName).toBe(`${name}~3`);
	expect(await scan(client, { maxCandidates: 1 })).toEqual(nothing);
	expect(await listed()).toContain(client.idbName);
	await client.close();
}, 20_000);

it.each([
	["no tab has it open", DAY, { alone: true }],
	["two days have passed", 2 * DAY, {}],
])("empties a copy another tab has open, and deletes it once %s", async (_, age, options) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID, 0);
	const tab = openReplicache(/^rep:(.*):7:/.exec(name)?.[1] as string, name);
	tab.onUpdateNeeded = vi.fn();
	tab.onClientStateNotFound = vi.fn();
	// The app counts its edits at the start too, which loads the newest state.
	await tab.experimentalPendingMutations();
	await corruptClients(name);
	await startAndReload(userID);
	const client = openClient(userID);
	await client.pendingMutations();

	await discardDamagedCopy(name, false);
	expect(await contents(name)).toEqual([[], []]);
	// It counts no more, although the tab keeps it from being deleted.
	expect(await scan(client, { maxCandidates: 1 })).toEqual(nothing);
	expect(await listed()).toContain(name);
	await tab.persist();
	expect(tab.onClientStateNotFound).toHaveBeenCalled();
	await tab.close();

	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now + DAY);
	await scan(client);
	expect(await listed()).toContain(name);
	clock.mockImplementation(() => now + age);
	await scan(client, options);
	expect(await listed()).not.toContain(name);
	// Deleting it in two tabs at once is no failure.
	await discardDamagedCopy(name, true);
	await client.close();
});

it("keeps a corrupt database without unsent edits only while a tab may use it", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await confirmEdits(name);
	await corruptClients(name);
	await startAndReload(userID);
	const client = openClient(userID);
	await client.pendingMutations();
	expect(await scan(client)).toEqual(nothing);
	expect((await contents(name))[0]).not.toEqual([]);

	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now + 3 * DAY);
	expect(await scan(client)).toEqual(nothing);
	expect(await listed()).not.toContain(name);
	vi.restoreAllMocks();
	await client.close();
	// Its name stays taken: the fresh database is still the one in use.
	const next = openClient(userID);
	await next.pendingMutations();
	expect(next.idbName).toBe(`${name}~1`);
	expect(await scan(next)).toEqual(nothing);
	await next.close();
});

it("keeps one for two days when it cannot tell whether a tab uses it", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await confirmEdits(name);
	await corruptClients(name);
	await startAndReload(userID);
	await onChunks(name, async (store) => done(store.delete("h/clients")));
	const client = openClient(userID);
	await client.pendingMutations();
	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now + DAY);
	expect(await scan(client)).toEqual(nothing);
	expect((await contents(name))[0]).not.toEqual([]);
	vi.spyOn(Date, "now").mockImplementation(() => now + 3 * DAY);
	await scan(client);
	expect(await listed()).not.toContain(name);
	vi.restoreAllMocks();
	await client.close();
});

it("never empties one with unsent or unreadable edits by itself, only on request", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await corruptClients(name);
	await startAndReload(userID);
	const client = openClient(userID);
	await client.pendingMutations();
	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now + 365 * DAY);
	const before = await contents(name);
	expect(await scan(client)).toMatchObject({ found: [name] });
	expect(await contents(name)).toEqual(before);
	vi.restoreAllMocks();

	await discardDamagedCopy(name, true);
	expect(await listed()).not.toContain(name);
	expect(await scan(client)).toEqual(nothing);
	await client.close();
});

it("leaves other accounts alone", async () => {
	const userID = randomUUID();
	const other = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	const otherName = await closeWithUnsentEdits(other);
	await corruptClients(name);
	await startAndReload(userID);
	const client = openClient(other);
	expect(await client.pendingMutations()).toBe(1);
	expect(client.idbName).toBe(otherName);
	expect(await scan(client)).toEqual(nothing);
	await client.close();
});

it("does not let Zero's collector stumble over a damaged copy", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await corruptClients(name);
	await startAndReload(userID);
	await onChunks(name, async (store) =>
		done(store.delete((await groupsOf(store)).key)),
	);
	const idle = await closeWithUnsentEdits(randomUUID(), 0);
	await collect();
	const names = await listed();
	expect(names).toContain(name);
	expect(names).not.toContain(idle);
});

// Corruption found while running: memory still holds the edits.
async function corruptWhileRunning() {
	const rep = openReplicache(`zero-${randomUUID()}-key`);
	rep.onClientStateNotFound = vi.fn();
	await rep.mutate.write();
	await rep.persist();
	const name = rep.idbName;
	await corruptClients(name);
	await writeHeartbeat(rep.clientID, rep.perdag).catch(() => {});
	await vi.waitFor(() => expect(rep.onClientStateNotFound).toHaveBeenCalled());
	return { rep, name };
}

it("waits for the server before leaving a database that turned corrupt", async () => {
	const { rep, name } = await corruptWhileRunning();
	await expect(rep.close()).rejects.toMatchObject({ pendingMutations: 1 });
	// The attempt still saved a copy, should the tab be closed anyway.
	expect(await scan({ idbName: name })).toMatchObject({ found: [name] });

	await rep.poke({
		baseCookie: null,
		pullResponse: {
			cookie: 1,
			lastMutationIDChanges: { [rep.clientID]: 1 },
			patch: [],
		},
	} as never);
	await rep.close();
	// Confirmed edits are not reported as left behind.
	expect(await scan({ idbName: name })).toEqual(nothing);
});

it.each([
	["nothing else", "at once"],
	["its newest edit", "at once"],
	["its newest edit", "at the second try"],
])("records what the server confirmed to another tab on a marked copy that lost %s, closing %s", async (lost, tries) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID, 0);
	const tab = openReplicache(/^rep:(.*):7:/.exec(name)?.[1] as string, name);
	tab.onUpdateNeeded = vi.fn();
	tab.onClientStateNotFound = vi.fn();
	await tab.mutate.write();
	await tab.persist();
	await corruptClients(name);
	await startAndReload(userID);
	if (lost !== "nothing else") {
		const group = await tab.clientGroupID;
		await onChunks(name, async (store) => {
			const { groups } = await groupsOf(store);
			await done(store.delete(`c/${groups[group].headHash}/d`));
		});
	}
	const client = openClient(userID);
	await client.pendingMutations();
	expect(await scan(client)).toMatchObject({ found: [name] });
	if (tries === "at the second try")
		await expect(tab.close()).rejects.toMatchObject({ pendingMutations: 1 });
	await confirm(tab);
	await tab.close();
	expect(await scan(client)).toEqual(nothing);
	await client.close();
});

it.each<[string, Change]>([
	["a list of edits that is not valid", setChunk("client-groups", "d", "x")],
	["a list of clients that is not valid", setChunk("clients", "d", "x")],
	["no newest edit", setCommit("newest", () => undefined)],
])("says that edits are not saved once its database has %s", async (_, damage) => {
	const tab = openReplicache(`zero-${randomUUID()}-key`);
	tab.onClientStateNotFound = vi.fn();
	tab.onStorageFailure = vi.fn();
	await tab.mutate.write();
	await tab.persist();
	expect(tab.onStorageFailure).not.toHaveBeenCalled();
	await onChunks(tab.idbName, damage);
	await tab.mutate.write();
	await tab.persist();
	expect(tab.onStorageFailure).toHaveBeenCalledOnce();
	expect(inMemoryAfter(tab.onStorageFailure as never)).toEqual({
		inMemory: false,
	});
	expect(tab.onClientStateNotFound).not.toHaveBeenCalled();
	// It goes on from memory and closes only when the server has every edit.
	await expect(tab.close()).rejects.toMatchObject({ pendingMutations: 2 });
	await tab.poke({
		baseCookie: null,
		pullResponse: {
			cookie: 1,
			lastMutationIDChanges: { [tab.clientID]: 2 },
			patch: [],
		},
	} as never);
	await tab.close();
});
