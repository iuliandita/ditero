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
import {
	discardDamagedCopy,
	type EarlierEditsScan,
	type EarlierEditsScanOptions,
	scanEarlierUnsyncedEdits,
	scanOnceOpen,
} from "./earlier-edits.ts";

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

it.each([
	["the head of its list of edits", "h/client-groups", "h", false],
	["its list of edits", "h/client-groups", "c", false],
	["its list of clients", "h/clients", "c", true],
	["both lists", "h/clients", "both", false],
])("sets a database aside that lost %s, and never collects it", async (_, head, part, readable) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdits(userID);
	await onChunks(name, async (store) => {
		const key = part === "c" ? `c/${await done(store.get(head))}/d` : head;
		await done(store.delete(key));
		if (part === "both") await done(store.delete("h/client-groups"));
	});
	const unused = await closeWithUnsentEdits(randomUUID(), 0);
	await collect();
	expect(await listed()).toContain(name);
	expect(await listed()).not.toContain(unused);
	const before = await contents(name);
	await startAndReload(userID);
	const client = openClient(userID);
	await client.pendingMutations();
	expect(client.idbName).toBe(`${name}~1`);
	expect(await scan(client)).toEqual({
		found: readable ? [name] : [],
		incomplete: false,
		damaged: { names: [name], unreadable: readable ? [] : [name] },
	});
	expect(await contents(name)).toEqual(before);
	await client.close();
});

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
