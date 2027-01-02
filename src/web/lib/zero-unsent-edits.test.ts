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
import {
	getClients,
	setClients,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/clients.js";
import { collectIDBDatabases } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/collect-idb-databases.js";
import { IDBDatabasesStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/idb-databases-store.js";
import {
	withRead,
	withWrite,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/with-transactions.js";
import { PusherService } from "../../../node_modules/@rocicorp/zero/out/zero-cache/src/services/mutagen/pusher.js";
import { reloadScheduled } from "../../../node_modules/@rocicorp/zero/out/zero-client/src/client/reload-error-handler.js";
import { deriveTextKey, sealText } from "../../domain/e2e/text.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mutators } from "../../zero/mutators.ts";
import { queries } from "../../zero/queries.ts";
import { findEarlierUnsyncedEdits } from "./earlier-edits.ts";
import { createZeroClient } from "./zero-client.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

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

// The app's own client, connected to a server that sends one private workspace.
function openApp(userID: string, cacheURL: string | null) {
	return createZeroClient({
		userID,
		cacheURL,
		token: cacheURL ? "unused" : undefined,
		privateWorkspaces: true,
		onStorageFailure: () => {},
		onLocalDamage: () => {},
	});
}

function serveRows(rows: [tableName: string, value: object][]) {
	const pushed: string[] = [];
	const sockets: EventTarget[] = [];
	vi.stubGlobal(
		"WebSocket",
		class extends EventTarget {
			readyState = 1;
			constructor(readonly url: string) {
				super();
				sockets.push(this);
				setTimeout(() => this.#say(["connected", { wsid: "w" }]));
			}
			#say(message: unknown) {
				const data = JSON.stringify(message);
				this.dispatchEvent(Object.assign(new Event("message"), { data }));
			}
			send(data: string) {
				const [type, body] = JSON.parse(data);
				if (type === "push")
					pushed.push(
						...body.mutations.map(({ name }: { name: string }) => name),
					);
				const hashes = (body.desiredQueriesPatch ?? []).flatMap(
					({ op, hash }: { op: string; hash: string }) =>
						op === "put" ? [{ op, hash }] : [],
				);
				if (hashes.length === 0) return;
				const pokeID = randomUUID();
				this.#say(["pokeStart", { pokeID, baseCookie: null }]);
				this.#say([
					"pokePart",
					{
						pokeID,
						gotQueriesPatch: hashes,
						rowsPatch: rows.map(([tableName, value]) => ({
							op: "put",
							tableName,
							value,
						})),
					},
				]);
				this.#say(["pokeEnd", { pokeID, cookie: "00" }]);
			}
			close() {}
		},
	);
	return { pushed, sockets };
}

it("opens the same replica, edits and rows without a server, and sends them later", async () => {
	const userID = randomUUID();
	const workspaceId = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32), workspaceId, 1);
	const mine = queries.privateWorkspaces.mine();
	const { pushed, sockets } = serveRows([
		[
			"workspace",
			{ id: workspaceId, owner_id: userID, kind: "shared", name: "sealed" },
		],
		[
			"membership",
			{
				id: workspaceId,
				workspace_id: workspaceId,
				user_id: userID,
				role: "owner",
			},
		],
	]);
	const online = openApp(userID, "http://localhost:4848");
	const view = online.materialize(mine);
	await vi.waitFor(() => expect(view.data).toHaveLength(1));
	const group = await online.clientGroupID;
	const listId = newPrivateId();
	const edits = [
		mutators.userPref.set({ keymapProfile: "vim" }),
		mutators.privateList.create({
			id: listId,
			workspaceId,
			keyVersion: 1,
			kind: "tasks",
			sortKey: "a0",
			title: await sealText("Waiting", key, "list.title", listId),
		}),
	];
	for (const edit of edits)
		expect(await online.mutate(edit as never).client).toMatchObject({
			type: "success",
		});
	await online.close();
	const connected = sockets.length;
	expect(connected).toBeGreaterThan(0);

	const fetched = vi.fn();
	vi.stubGlobal("fetch", fetched);
	// Twice: reading offline must leave everything as it was.
	for (let start = 0; start < 2; start++) {
		const offline = openApp(userID, null);
		expect(offline.idbName).toBe(online.idbName);
		expect(await offline.clientGroupID).toBe(group);
		expect(await offline.pendingMutations()).toBe(2);
		expect(await offline.run(mine)).toMatchObject([{ id: workspaceId }]);
		expect(await offline.run(queries.privateLists.mine())).toMatchObject([
			{ id: listId },
		]);
		const states: string[] = [];
		const again = offline.materialize(mine);
		again.addListener((_, type) => states.push(type));
		await vi.waitFor(() => expect(states.at(-1)).toBe("cached"));
		expect(offline.connection.state.current.name).toBe("disconnected");
		await offline.close();
	}
	expect(sockets).toHaveLength(connected);
	expect(fetched).not.toHaveBeenCalled();

	pushed.length = 0;
	const back = openApp(userID, "http://localhost:4848");
	expect(await back.clientGroupID).toBe(group);
	await vi.waitFor(() =>
		expect(pushed).toEqual(["userPref.set", "privateList.create"]),
	);
	await back.close();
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

// Resolves when Zero reloads the page. A reload does not close the client first.
function watchReload() {
	const items = new Map<string, string>();
	vi.stubGlobal("sessionStorage", {
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => items.set(key, value),
		removeItem: (key: string) => items.delete(key),
	});
	const reload = vi.fn();
	vi.stubGlobal("location", { reload, host: "localhost" });
	return {
		reload,
		reloaded: () =>
			vi.waitFor(() => expect(reload).toHaveBeenCalledOnce(), 8000),
	};
}

// Connects to a server that lost or restored its sync state. `refuse` sends its
// answer.
function openRefused(userID: string, options: object = {}) {
	let socket!: EventTarget;
	let opened!: () => void;
	const connecting = new Promise<void>((resolve) => {
		opened = resolve;
	});
	vi.stubGlobal(
		"WebSocket",
		class extends EventTarget {
			readyState = 1;
			constructor() {
				super();
				socket = this;
				setTimeout(opened);
			}
			send() {}
			close() {}
		},
	);
	const zero = openClient(userID, before, {
		cacheURL: "http://localhost:4848",
		logSink: { log: () => {} },
		...options,
	});
	return {
		zero,
		connecting,
		async refuse(kind: string, body: object = {}) {
			await connecting;
			const data = JSON.stringify([
				"error",
				{ kind, origin: "zeroCache", message: "reset", ...body },
			]);
			socket.dispatchEvent(Object.assign(new Event("message"), { data }));
		},
	};
}

const addItem = (zero: ReturnType<typeof openClient>) =>
	zero.mutate(
		(before.item.add as unknown as (args: object) => unknown)({
			id: randomUUID(),
		}),
	).client;

// Drops every client row, as garbage collection in another tab would.
async function removeClients(name: string) {
	const clients = await onStore(name, (store) => withRead(store, getClients));
	const write = (value: typeof clients) =>
		onStore(name, (store) =>
			withWrite(store, (write) => setClients(new Map(value), write)),
		);
	await write(new Map());
	return () => write(clients);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

const unsentOnDisk = async (name: string) =>
	[...(await onStore(name, groupsOf)).values()].flatMap((group) =>
		Object.entries(group.mutationIDs).filter(
			([client, id]) => id > (group.lastServerAckdMutationIDs[client] ?? 0),
		),
	).length;

it.each([
	"InvalidConnectionRequestBaseCookie",
	"InvalidConnectionRequestLastMutationID",
	"ClientNotFound",
	"SchemaVersionNotSupported",
])("keeps and reports unsent edits when the server answers %s", async (kind) => {
	const { reloaded } = watchReload();
	const userID = randomUUID();
	const { zero, refuse } = openRefused(userID);
	const name = zero.idbName;
	// Accepted, but not saved to disk yet.
	await addItem(zero);
	await refuse(kind);
	await reloaded();

	const next = openClient(userID);
	expect(next.idbName).toBe(name);
	expect(await next.pendingMutations()).toBe(0);
	expect(await findEarlierUnsyncedEdits(name)).toEqual([name]);
	await Promise.all([zero.close(), next.close()]);
});

it.each([
	["an unsent edit", 1],
	["nothing unsent", 0],
])(
	"reloads a refused tab with %s only once storage works again",
	async (_, edits) => {
		const { reload, reloaded } = watchReload();
		const onStorageFailure = vi.fn();
		const { zero, refuse } = openRefused(randomUUID(), { onStorageFailure });
		await zero.pendingMutations();
		if (edits) await addItem(zero);
		const full = vi
			.spyOn(IDBObjectStore.prototype, "put")
			.mockImplementation(() => {
				throw new DOMException("full", "QuotaExceededError");
			});
		await refuse("InvalidConnectionRequestBaseCookie");
		await vi.waitFor(() => expect(full).toHaveBeenCalled());
		await settle();
		expect(reload).not.toHaveBeenCalled();
		expect(onStorageFailure).toHaveBeenCalled();
		expect(await zero.pendingMutations()).toBe(edits);
		full.mockRestore();
		await reloaded();
		expect(await unsentOnDisk(zero.idbName)).toBe(edits);
		const groups = [...(await onStore(zero.idbName, groupsOf)).values()];
		expect(groups.map((group) => group.disabled)).toEqual([true]);
	},
	10_000,
);

it.each([
	["reports an unsent edit", 1],
	["reloads with nothing unsent", 0],
])("when another tab removed this client, %s", async (_, edits) => {
	const { reload, reloaded } = watchReload();
	const onStorageFailure = vi.fn();
	const { zero, refuse } = openRefused(randomUUID(), { onStorageFailure });
	await zero.pendingMutations();
	const restore = await removeClients(zero.idbName);
	if (edits) await addItem(zero);
	await refuse("ClientNotFound");
	if (!edits) return reloaded();
	await vi.waitFor(() => expect(onStorageFailure).toHaveBeenCalled());
	await settle();
	expect(reload).not.toHaveBeenCalled();
	expect(await zero.pendingMutations()).toBe(1);
	await restore();
	await zero.close();
});

it("does not reload by itself when a save finds this client removed", async () => {
	const { reload } = watchReload();
	const onStorageFailure = vi.fn();
	const zero = openClient(randomUUID(), before, { onStorageFailure });
	await zero.pendingMutations();
	const restore = await removeClients(zero.idbName);
	await addItem(zero);
	await vi.waitFor(() => expect(onStorageFailure).toHaveBeenCalled(), 4000);
	await settle();
	expect(reload).not.toHaveBeenCalled();
	expect(await zero.pendingMutations()).toBe(1);
	await restore();
	await zero.close();
});

it("reloads a refused tab whose corrupt database was removed", async () => {
	const { reloaded } = watchReload();
	const { zero, refuse } = openRefused(randomUUID());
	await zero.pendingMutations();
	const store = new IDBStore(zero.idbName);
	const write = await store.write();
	const head = await write.get("h/client-groups");
	await write.put(`c/${head}/r`, -1);
	await write.commit();
	write.release();
	await store.close();
	await refuse("ClientNotFound");
	await reloaded();
});

it("saves another client's edit on the same page before reloading", async () => {
	const { reloaded } = watchReload();
	const other = openClient(randomUUID());
	await addItem(other);
	await openRefused(randomUUID()).refuse("ClientNotFound");
	await reloaded();
	expect(await unsentOnDisk(other.idbName)).toBe(1);
});

it("does not reload over the client that replaced a waiting one", async () => {
	const { reload } = watchReload();
	const { zero, refuse } = openRefused(randomUUID());
	await zero.pendingMutations();
	const full = vi
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
	await refuse("ClientNotFound");
	await settle();
	full.mockRestore();
	await zero.close();
	const next = openClient(randomUUID());
	await addItem(next);
	await new Promise((resolve) => setTimeout(resolve, 5500));
	expect(reload).not.toHaveBeenCalled();
	await next.close();
}, 10_000);

it("saves an edit before a new client group in another tab reloads this one", async () => {
	const { reloaded } = watchReload();
	const userID = randomUUID();
	const zero = openClient(userID);
	await zero.pendingMutations();
	const updated = openClient(
		userID,
		defineMutators({ item: { add: upsert, rename: upsert } }),
	);
	// Before the update looks for a group to join, and not saved yet.
	await addItem(zero);
	await reloaded();
	expect(await unsentOnDisk(zero.idbName)).toBe(1);
	await updated.close();
});

it("reloads for a second client while a closed one holds the reload timer", async () => {
	const { reloaded } = watchReload();
	// Zero spaces repeated reloads.
	sessionStorage.setItem(
		"_zeroReloadBackoffState",
		JSON.stringify({ lastReloadTime: Date.now(), nextIntervalMs: 1500 }),
	);
	const second = openRefused(randomUUID());
	await addItem(second.zero);
	await second.connecting;
	const first = openRefused(randomUUID());
	await first.refuse("ClientNotFound");
	await vi.waitFor(() => expect(reloadScheduled()).toBe(true));
	await first.zero.close();
	await second.refuse("ClientNotFound");
	await settle();
	expect(reloadScheduled()).toBe(true);
	await reloaded();
	expect(await unsentOnDisk(second.zero.idbName)).toBe(1);
});

it("leaves another tab's unsaved edit alone when the server refuses this one", async () => {
	const { reloaded } = watchReload();
	const userID = randomUUID();
	const other = openClient(userID);
	await other.pendingMutations();
	const { refuse } = openRefused(userID);
	await addItem(other);
	await refuse("InvalidConnectionRequestBaseCookie");
	await reloaded();
	await other.close();
	expect(await findEarlierUnsyncedEdits(other.idbName)).toEqual([
		other.idbName,
	]);
});

it.each([
	["internal", true],
	["oooMutation", false],
])("on a failed push (%s), tells the tab that sent a closed tab's edit: %s", async (reason, told) => {
	const failure = {
		kind: "PushFailed",
		origin: "server",
		reason,
		message: "failed",
		mutationIDs: [{ clientID: "closed", id: 3 }],
	};
	vi.stubGlobal("fetch", async () => Response.json(failure));
	const log = { withContext: () => log };
	const connection = (clientID: string) => ({
		clientID,
		wsID: `${clientID}-socket`,
		revision: 0,
		user: { id: "user" },
		mutateContext: {
			url: "http://localhost/api/zero/mutate",
			allowedUrlPatterns: [new URLPattern("http://localhost/*")],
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
	const seen: unknown[] = [];
	const watch = async (stream: AsyncIterable<unknown>) => {
		try {
			for await (const _ of stream);
		} catch (error) {
			seen.push((error as { errorBody?: unknown }).errorBody);
		}
	};
	const watched = [watch(sender), watch(bystander)];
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
	await service.stop();
	await stopped;
	sender.cancel();
	bystander.cancel();
	await Promise.all(watched);
	expect(seen).toEqual(told ? [failure] : []);
});

it("ships the same push fix in the server image", async () => {
	const read = (path: string) =>
		readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
	expect(read("patches/@rocicorp%252Fzero@1.11.6.patch")).toContain(
		read("deploy/docker/zero-runtime/patches/@rocicorp__zero@1.11.6.patch"),
	);
});

// Late: this client can never close, and a page with it never reloads.
it("does not reload a refused tab that runs in memory over an unsent edit", async () => {
	const { reload } = watchReload();
	vi.spyOn(indexedDB, "open").mockImplementation(() => {
		const request = {
			error: new DOMException("denied", "UnknownError"),
		} as IDBOpenDBRequest;
		setTimeout(() => request.onerror?.(new Event("error")));
		return request;
	});
	const { zero, refuse } = openRefused(randomUUID());
	await addItem(zero);
	await refuse("InvalidConnectionRequestBaseCookie");
	await settle();
	expect(reload).not.toHaveBeenCalled();
	expect(await zero.pendingMutations()).toBe(1);
});

it("stays responsive when an update in another tab makes a retrying tab reload", async () => {
	// Without it, Zero delays the reload as it does for a repeated one.
	vi.stubGlobal("sessionStorage", undefined);
	const userID = randomUUID();
	const { zero, refuse } = openRefused(userID);
	await zero.pendingMutations();
	const updated = openClient(
		userID,
		defineMutators({ item: { add: upsert, rename: upsert } }),
	);
	await vi.waitFor(() => expect(reloadScheduled()).toBe(true));
	await refuse("ServerOverloaded", { minBackoffMs: 1, maxBackoffMs: 1 });
	// The timer never fires if the connection loop spins.
	await new Promise((resolve) => setTimeout(resolve, 50));
	await Promise.all([zero.close(), updated.close()]);
});
