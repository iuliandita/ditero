import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	createSchema,
	defineMutator,
	defineMutators,
	string,
	table,
	Zero,
} from "@rocicorp/zero";
import { afterEach, expect, it, vi } from "vitest";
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
import { PusherService } from "../../../node_modules/@rocicorp/zero/out/zero-cache/src/services/mutagen/pusher.js";
import { findEarlierUnsyncedEdits } from "./earlier-edits.ts";

afterEach(() => vi.unstubAllGlobals());

const schema = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
});
const upsert = defineMutator(async ({ tx, args }) => {
	const { id } = args as unknown as { id: string };
	// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
	await tx.mutate.item.upsert({ id });
});
const before = defineMutators({ item: { add: upsert } });

function openClient(
	userID: string,
	mutators: unknown = before,
	options: object = {},
) {
	return new Zero({
		userID,
		cacheURL: null,
		schema,
		mutators,
		logLevel: "error",
		...options,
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

// The server's answer to a client whose sync state it lost or restored.
async function resetByServer(userID: string, kind: string): Promise<string> {
	class RefusingSocket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			setTimeout(() => {
				const data = JSON.stringify(["error", { kind, message: "reset" }]);
				this.dispatchEvent(Object.assign(new Event("message"), { data }));
			});
		}
		send() {}
		close() {}
	}
	vi.stubGlobal("WebSocket", RefusingSocket);
	let reset!: () => void;
	const done = new Promise<void>((resolve) => {
		reset = resolve;
	});
	const zero = openClient(userID, before, {
		cacheURL: "http://localhost:4848",
		logLevel: "error",
		logSink: { log: () => {} },
		onClientStateNotFound: reset,
	});
	await done;
	// Closing fails once the database is gone; the app reloads instead.
	await zero.close().catch(() => {});
	vi.unstubAllGlobals();
	return zero.idbName;
}

it.each([
	"InvalidConnectionRequestBaseCookie",
	"InvalidConnectionRequestLastMutationID",
	"ClientNotFound",
])("keeps and reports unsent edits when the server answers %s", async (kind) => {
	const userID = randomUUID();
	const name = await closeWithUnsentEdit(userID);
	expect(await findEarlierUnsyncedEdits(name)).toEqual([]);
	expect(await resetByServer(userID, kind)).toBe(name);

	const next = openClient(userID);
	expect(await next.pendingMutations()).toBe(0);
	expect(await findEarlierUnsyncedEdits(name)).toEqual([name]);
	await next.close();
});

it("still drops a rejected replica that holds no unsent edits", async () => {
	const userID = randomUUID();
	await confirmEdits(await closeWithUnsentEdit(userID));
	const name = await resetByServer(
		userID,
		"InvalidConnectionRequestBaseCookie",
	);
	expect((await indexedDB.databases()).map((db) => db.name)).not.toContain(
		name,
	);
});

it("tells the tab that sent a closed tab's edit when the push fails", async () => {
	const log = { withContext: () => log };
	const connection = (clientID: string) => ({
		clientID,
		wsID: `${clientID}-socket`,
		revision: 0,
		user: { id: "user" },
		mutateContext: {
			url: "http://localhost/api/zero/mutate",
			allowedUrlPatterns: [],
			headerOptions: {},
		},
	});
	const service = new PusherService(
		{ app: { id: "zero" }, shard: { num: 0 } } as never,
		log as never,
		"group",
		{
			getConnectionContext: ({ clientID }: { clientID: string }) =>
				connection(clientID),
		} as never,
	);
	const sender = service.initConnection(connection("open") as never);
	const bystander = service.initConnection(connection("other") as never);
	const outcome = async (stream: AsyncIterable<unknown>) => {
		for await (const _ of stream);
	};
	const failed = outcome(sender);
	const untouched = outcome(bystander);
	service.enqueuePush(
		connection("open") as never,
		{
			clientGroupID: "group",
			mutations: [
				{
					type: "custom",
					id: 3,
					clientID: "closed",
					name: "item.add",
					args: [],
				},
			],
			pushVersion: 1,
			requestID: "request",
			timestamp: 0,
		} as never,
	);
	const stopped = service.run();
	await expect(failed).rejects.toMatchObject({
		errorBody: {
			kind: "PushFailed",
			mutationIDs: [{ clientID: "closed", id: 3 }],
		},
	});
	bystander.cancel();
	await untouched;
	await service.stop();
	await stopped;
});

it("ships the same push fix in the server image", async () => {
	const read = (path: string) =>
		readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
	expect(read("patches/@rocicorp%252Fzero@1.11.1.patch")).toContain(
		read("deploy/docker/zero-runtime/patches/@rocicorp__zero@1.11.1.patch"),
	);
});
