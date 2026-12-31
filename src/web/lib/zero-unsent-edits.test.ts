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
import { expect, it } from "vitest";
import { StoreImpl } from "../../../node_modules/@rocicorp/zero/out/replicache/src/dag/store-impl.js";
import {
	assertHash,
	newRandomHash,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/hash.js";
import { IDBStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/idb-store.js";
import { gcClientGroups } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/client-group-gc.js";
import {
	type ClientGroup,
	getClientGroups,
	setClientGroups,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/client-groups.js";
import { setClients } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/clients.js";
import { collectIDBDatabases } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/collect-idb-databases.js";
import { IDBDatabasesStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/idb-databases-store.js";
import {
	withRead,
	withWrite,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/with-transactions.js";

const schema = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
});
const upsert = defineMutator(async ({ tx, args }) => {
	const { id } = args as unknown as { id: string };
	// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
	await tx.mutate.item.upsert({ id });
});
const before = defineMutators({ item: { add: upsert } });

function openClient(userID: string, mutators: unknown = before) {
	return new Zero({
		userID,
		cacheURL: null,
		schema,
		mutators,
		logLevel: "error",
	} as never) as unknown as {
		idbName: string;
		mutate(request: unknown): { client: Promise<unknown> };
		pendingMutations(): Promise<number>;
		close(): Promise<void>;
	};
}

async function closeWithUnsentEdit(userID: string): Promise<string> {
	const zero = openClient(userID);
	const add = before.item.add as unknown as (args: object) => unknown;
	await zero.mutate(add({ id: "unsent" })).client;
	await zero.close();
	return zero.idbName;
}

async function onStore<T>(
	name: string,
	work: (store: StoreImpl) => Promise<T>,
): Promise<T> {
	const store = new StoreImpl(new IDBStore(name), newRandomHash, assertHash);
	try {
		return await work(store);
	} finally {
		await store.close();
	}
}

const groupsOf = (store: StoreImpl) => withRead(store, getClientGroups);

const changeGroups = (
	name: string,
	change: (group: ClientGroup) => ClientGroup,
) =>
	onStore(name, (store) =>
		withWrite(store, async (write) => {
			const groups = await getClientGroups(write);
			await setClientGroups(
				new Map([...groups].map(([id, group]) => [id, change(group)])),
				write,
			);
		}),
	);

// Marks every edit confirmed, as the server's answer would.
const confirmEdits = (name: string) =>
	changeGroups(name, (group) => ({
		...group,
		lastServerAckdMutationIDs: group.mutationIDs,
	}));

it.each([
	["adds", defineMutators({ item: { add: upsert, rename: upsert } })],
	["renames", defineMutators({ item: { create: upsert } })],
])("still queues unsent edits after an update that %s a mutator", async (_, version) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdit(userID);
	const updated = openClient(userID, version);
	expect(updated.idbName).toBe(name);
	expect(await updated.pendingMutations()).toBe(1);
	await updated.close();
	expect(await onStore(name, groupsOf)).toHaveProperty("size", 1);
});

it("returns to edits an earlier update left behind", async () => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdit(userID);
	const version = defineMutators({ item: { add: upsert, rename: upsert } });
	// A disabled group makes the update start a second one, as it used to.
	await changeGroups(name, (group) => ({ ...group, disabled: true }));
	await openClient(userID, version).close();
	expect(await onStore(name, groupsOf)).toHaveProperty("size", 2);
	await changeGroups(name, (group) => ({ ...group, disabled: false }));

	const updated = openClient(userID, version);
	expect(await updated.pendingMutations()).toBe(1);
	await updated.close();
});

it("removes an idle replica only once its edits are confirmed", async () => {
	const name = await closeWithUnsentEdit(randomUUID());
	const create = (store: string) => new IDBStore(store);
	const drop = (store: string) =>
		new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(store);
			request.onsuccess = () => resolve();
			request.onerror = () => reject(request.error);
		});
	const collect = async () => {
		const registry = new IDBDatabasesStore(create);
		const inAYear = Date.now() + 365 * 24 * 60 * 60 * 1000;
		await collectIDBDatabases(
			registry,
			inAYear,
			2 * 24 * 60 * 60 * 1000,
			{ create, drop },
			false,
			async () => {},
		);
		await registry.close();
		return (await indexedDB.databases()).map((db) => db.name);
	};
	expect(await collect()).toContain(name);
	await confirmEdits(name);
	expect(await collect()).not.toContain(name);
});

it("removes an abandoned client group only once its edits are confirmed", async () => {
	const name = await closeWithUnsentEdit(randomUUID());
	const collect = () => onStore(name, (store) => gcClientGroups(store, false));
	await onStore(name, (store) =>
		withWrite(store, (write) => setClients(new Map(), write)),
	);
	expect((await collect()).size).toBe(1);
	await confirmEdits(name);
	expect((await collect()).size).toBe(0);
});
