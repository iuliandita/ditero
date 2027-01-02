import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { createSchema, string, table, Zero } from "@rocicorp/zero";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/idb-store.js";
import { MemStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/mem-store.js";
import { IDBDatabasesStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/persist/idb-databases-store.js";
import { ReplicacheImpl } from "../../../node_modules/@rocicorp/zero/out/replicache/src/replicache-impl.js";
import { newPrivateId } from "../../domain/private-workspace.ts";
import {
	loadWrappedPrivateKey,
	storeWrappedPrivateKey,
} from "./e2e/device-store.ts";
import {
	createOfflineKeyStore,
	readOfflineAccount,
	recordOfflineAccount,
} from "./e2e/offline-store.ts";
import {
	accountDatabases,
	eraseDatabase,
	mayHoldUnsyncedEdits,
} from "./earlier-edits.ts";
import { createPrivateQueue } from "./private-edit-queue.ts";
import {
	edits,
	gatedSeal,
	settle,
	unlocked,
} from "./private-queue.test-util.ts";
import { answerReplicaRemoval, withPeersClosed } from "./replica-peers.ts";
import {
	clearBrowserEncryptionAccount,
	hasUnsyncedReplicas,
	removeLocalReplicas,
	signOutAndRemoveReplicas,
} from "./sign-out.ts";
import {
	createAfterZeroRetirement,
	discardZeroClients,
	duringReplicaRemoval,
	liveClientIDs,
	onlyPageWithReplica,
	openPrivateQueues,
	registerZeroClient,
	replicaLockName,
	retireZeroClients,
} from "./zero-lifecycle.ts";

type LockOptions = { mode?: "shared" | "exclusive"; signal?: AbortSignal };

// The Web Locks queue, which older Node versions do not have.
function createLocks() {
	const queues = new Map<string, { shared: boolean; start?: () => void }[]>();
	const advance = (name: string) => {
		const queue = queues.get(name) ?? [];
		for (const [index, entry] of queue.entries()) {
			if (index > 0 && !(entry.shared && queue[0].shared)) return;
			entry.start?.();
			entry.start = undefined;
		}
	};
	return {
		async query() {
			const held = [...queues].flatMap(([name, queue]) =>
				queue.map(({ shared }) => ({
					name,
					mode: shared ? "shared" : "exclusive",
				})),
			);
			return { held };
		},
		async request<T>(
			name: string,
			options: LockOptions,
			work: () => T | Promise<T>,
		): Promise<T> {
			const queue = queues.get(name) ?? [];
			queues.set(name, queue);
			const entry: (typeof queue)[number] = {
				shared: options.mode === "shared",
			};
			queue.push(entry);
			const leave = () => {
				queue.splice(queue.indexOf(entry), 1);
				advance(name);
			};
			await new Promise<void>((resolve, reject) => {
				entry.start = resolve;
				options.signal?.addEventListener("abort", () => {
					if (!entry.start) return;
					leave();
					reject(options.signal?.reason);
				});
				advance(name);
			});
			try {
				return await work();
			} finally {
				leave();
			}
		},
	};
}

const locks = createLocks();
beforeEach(() => {
	vi.stubGlobal("navigator", { locks });
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("clears the previous browser account's offline copy and device key when switching accounts", async () => {
	const old = createOfflineKeyStore("old-key-owner");
	const next = createOfflineKeyStore("next-key-owner");
	const copies = new Map([
		[old.key, "old saved ciphertext"],
		[old.privateKey, "old private ciphertext"],
		[next.key, "next saved ciphertext"],
		[next.privateKey, "next private ciphertext"],
	]);
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => copies.get(key) ?? null,
		setItem: (key: string, value: string) => copies.set(key, value),
		removeItem: (key: string) => copies.delete(key),
	});
	recordOfflineAccount("old-key-owner", 60);
	await storeWrappedPrivateKey(
		"old-key-owner",
		"device-test",
		new Uint8Array(32).fill(5),
	);
	expect(copies.get(old.key)).toBe("old saved ciphertext");
	expect(readOfflineAccount()?.userId).toBe("old-key-owner");
	await clearBrowserEncryptionAccount("old-key-owner");
	expect(old.read().kind).toBe("forgotten");
	expect(copies.has(old.privateKey)).toBe(false);
	expect(copies.get(next.key)).toBe("next saved ciphertext");
	expect(copies.get(next.privateKey)).toBe("next private ciphertext");
	expect(readOfflineAccount()).toBeNull();
	await expect(
		loadWrappedPrivateKey("old-key-owner", "device-test"),
	).rejects.toMatchObject({ reason: "absent" });
});

const olderSchema = createSchema({
	tables: [table("note").columns({ id: string() }).primaryKey("id")],
	enableLegacyMutators: true,
});
const schema = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
	enableLegacyMutators: true,
});

// A real client writing to IndexedDB. `ack` applies what the server would send
// back once it has confirmed the edits. This page does not know a `detached` one.
async function openClient(
	userID: string,
	{
		detached = false,
		...options
	}: { storageKey?: string; schema?: unknown; detached?: boolean } = {},
) {
	let storageFailed = false;
	// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
	const zero = new Zero<typeof schema>({
		userID,
		cacheURL: null,
		schema,
		logLevel: "error",
		onStorageFailure: () => {
			storageFailed = true;
		},
		...options,
	});
	let rep: ReplicacheImpl | undefined;
	const original = ReplicacheImpl.prototype.experimentalPendingMutations;
	const spy = vi
		.spyOn(ReplicacheImpl.prototype, "experimentalPendingMutations")
		.mockImplementation(function (this: ReplicacheImpl) {
			rep = this;
			return original.call(this);
		});
	await zero.pendingMutations();
	spy.mockRestore();
	if (!detached)
		registerZeroClient(
			userID,
			zero,
			() => {},
			() => false,
			{
				storageFailed: () => storageFailed,
				pendingMutations: () => zero.pendingMutations(),
			},
		);
	return {
		close: () => zero.close(),
		abandon: () => zero.abandon(),
		pending: () => zero.pendingMutations(),
		persist: () => zero.persistNow(),
		rows: async () =>
			(await rep?.query((tx) => tx.scan({ prefix: "e/" }).keys().toArray())) as
				| string[]
				| undefined,
		name: zero.idbName,
		edit: (id: string) =>
			options.schema
				? // @ts-expect-error The older schema has its own table.
					zero.mutate.note.upsert({ id })
				: zero.mutate.item.upsert({ id }),
		ack: (count: number) => {
			if (!rep) throw new Error("missing Replicache instance");
			return rep.poke({
				baseCookie: null,
				pullResponse: {
					cookie: "1",
					lastMutationIDChanges: { [rep.clientID]: count },
					patch: [{ op: "put", key: "e/item/canary", value: { id: "canary" } }],
				},
			});
		},
	};
}

async function databases() {
	return (await indexedDB.databases()).map((db) => db.name);
}

async function holdsData(name: string): Promise<boolean> {
	if (!(await databases()).includes(name)) return false;
	const db = await openRaw(name);
	const rows = db.transaction("chunks").objectStore("chunks").count();
	await new Promise((resolve) => {
		rows.onsuccess = resolve;
	});
	db.close();
	return rows.result > 0;
}

function openRaw(name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(name);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

const signOut = async () => {};

const locksHeld = async (userID: string) =>
	(await locks.query()).held.filter(
		(lock) => lock.name === replicaLockName(userID),
	);

it("removes the account's synced data once every edit is confirmed", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await client.edit("a");
	await client.ack(1);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
	expect(await holdsData(client.name)).toBe(true);
	expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
		dataKept: false,
	});
	expect(await holdsData(client.name)).toBe(false);
});

// The browser opens none of the accounts' databases, so Zero uses memory.
function refuseReplicas() {
	const open = indexedDB.open.bind(indexedDB);
	return vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
		if (!name.startsWith("rep:")) return open(name, version);
		const request = {
			error: new DOMException("refused", "UnknownError"),
		} as IDBOpenDBRequest;
		setTimeout(() => request.onerror?.(new Event("error")));
		return request;
	});
}

async function namesInMemory(): Promise<string[]> {
	const registry = new IDBDatabasesStore((name: string) => new MemStore(name));
	return Object.keys(await registry.getDatabases());
}

it.each([
	"first",
	"replacement",
])("leaves none of an account's %s data in memory once its changes are deleted", async (kind) => {
	const [userID, otherID] = [randomUUID(), randomUUID()];
	if (kind === "replacement") {
		const damaged = await openClient(userID, { detached: true });
		await damaged.close();
		const registry = new IDBDatabasesStore(
			(name: string) => new IDBStore(name),
		);
		// @ts-expect-error The patched method is not in Zero's types.
		await registry.markCorrupt(damaged.name);
		await registry.close();
	}
	const refused = refuseReplicas();
	try {
		const fill = async (owner: string) => {
			const client = await openClient(owner);
			await client.edit("synced");
			await client.ack(1);
			await client.edit("unsent");
			await client.persist();
			return client;
		};
		await fill(userID);
		const other = await fill(otherID);
		await signOutAndRemoveReplicas(signOut, userID, true);

		const again = await openClient(userID);
		expect(await again.pending()).toBe(0);
		expect(await again.rows()).toEqual([]);
		await again.close();
		expect(await other.pending()).toBe(1);
		const beside = await openClient(otherID, { detached: true });
		expect(await beside.rows()).toContain("e/item/unsent");
		beside.abandon();
		await discardZeroClients(userID);
		await discardZeroClients(otherID);
	} finally {
		refused.mockRestore();
	}
});

it("clears synced data from memory on an ordinary sign-out, but never an unsent edit", async () => {
	const userID = randomUUID();
	const refused = refuseReplicas();
	try {
		const client = await openClient(userID);
		await client.edit("a");
		await client.persist();
		await expect(signOutAndRemoveReplicas(signOut, userID)).rejects.toThrow();
		expect(await client.pending()).toBe(1);
		expect(await namesInMemory()).toContain(client.name);

		await client.ack(1);
		await client.persist();
		await signOutAndRemoveReplicas(signOut, userID);
		expect(await namesInMemory()).not.toContain(client.name);
		const again = await openClient(userID);
		expect(await again.rows()).toEqual([]);
		await discardZeroClients(userID);
	} finally {
		refused.mockRestore();
	}
});

it("keeps unconfirmed edits by default and deletes them only on request", async () => {
	const userID = randomUUID();
	const kept = await openClient(userID);
	await kept.edit("a");
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
		dataKept: true,
	});
	expect(await holdsData(kept.name)).toBe(true);

	const reopened = await openClient(userID);
	expect(reopened.name).toBe(kept.name);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	expect(await signOutAndRemoveReplicas(signOut, userID, true)).toEqual({
		dataKept: false,
	});
	expect(await holdsData(kept.name)).toBe(false);
});

it("signs out over a private edit that cannot be saved only when told to delete it", async () => {
	const userID = randomUUID();
	const gate = gatedSeal();
	const { keys } = unlocked(userID);
	registerZeroClient(
		userID,
		{ userID, mutate: vi.fn(), close: async () => {} },
		() => {},
		undefined,
		undefined,
		(mutate) =>
			createPrivateQueue({
				userId: userID,
				mutate,
				isStored: () => false,
				seal: gate.seal,
			}),
	);
	const [queue] = openPrivateQueues(userID);
	gate.hold("Broken").fail();
	queue?.enqueue(edits.list(newPrivateId(), "Broken"), keys);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	const leave = vi.fn(async () => {});
	await expect(signOutAndRemoveReplicas(leave, userID)).rejects.toThrow();
	expect(leave).not.toHaveBeenCalled();
	expect(queue?.getSnapshot().pending).toBe(1);

	await signOutAndRemoveReplicas(leave, userID, true);
	expect(leave).toHaveBeenCalledOnce();
	expect(openPrivateQueues(userID)).toEqual([]);
});

const never = new Promise<never>(() => {});

// Clients that retirement refuses: one whose store never opened, and one whose
// store failed while the server had not confirmed an edit.
const refusing = {
	"never opened": {
		storeState: "opening" as const,
		pendingMutations: () => never,
		close: () => never,
		client: never,
	},
	"cannot save": {
		storeState: "open" as const,
		pendingMutations: async () => 1,
		close: async () => {
			throw Object.assign(new Error("unsaved"), { pendingMutations: 1 });
		},
		client: Promise.resolve({ type: "success" }),
	},
};

function registerRefusing(userID: string, kind: keyof typeof refusing) {
	const { storeState, pendingMutations, close, client } = refusing[kind];
	const zero = {
		userID,
		storeState,
		close: vi.fn(close),
		abandon: vi.fn(),
		mutate: vi.fn((_request?: unknown) => ({ client, server: never })),
	};
	const sent = zero.mutate;
	const gate = gatedSeal();
	registerZeroClient(
		userID,
		zero,
		() => {},
		undefined,
		{ storageFailed: () => false, pendingMutations },
		(mutate) =>
			createPrivateQueue({
				userId: userID,
				mutate,
				isStored: () => false,
				seal: gate.seal,
			}),
	);
	zero.mutate();
	return { zero, sent, gate };
}

it.each(
	Object.keys(refusing) as (keyof typeof refusing)[],
)("deletes the changes of a client that %s and signs out, for this account only", async (kind) => {
	const [userID, otherID] = [randomUUID(), randomUUID()];
	const { zero } = registerRefusing(userID, kind);
	const other = registerRefusing(otherID, kind);
	const held = vi.fn();
	const leave = vi.fn(async () => {
		held(zero.abandon.mock.calls.length, (await locksHeld(userID)).length);
	});
	expect(await signOutAndRemoveReplicas(leave, userID, true)).toEqual({
		dataKept: false,
	});
	// Nothing was dropped before the server had ended the session.
	expect(held).toHaveBeenCalledExactlyOnceWith(0, 1);
	expect(zero.abandon).toHaveBeenCalledOnce();
	expect(openPrivateQueues(userID)).toEqual([]);
	expect(await locksHeld(userID)).toEqual([]);

	expect(other.zero.abandon).not.toHaveBeenCalled();
	expect(other.zero.close).not.toHaveBeenCalled();
	expect(openPrivateQueues(otherID)).toHaveLength(1);
	await discardZeroClients(otherID);
});

it.each(
	Object.keys(refusing) as (keyof typeof refusing)[],
)("keeps every change of a client that %s when signing out fails", async (kind) => {
	const userID = randomUUID();
	const { zero, sent, gate } = registerRefusing(userID, kind);
	const [queue] = openPrivateQueues(userID);
	gate.hold("Kept");
	queue?.enqueue(edits.list(newPrivateId(), "Kept"), unlocked(userID).keys);
	const offline = async () => {
		throw new Error("offline");
	};
	await expect(signOutAndRemoveReplicas(offline, userID, true)).rejects.toThrow(
		"offline",
	);
	expect(zero.abandon).not.toHaveBeenCalled();
	expect(queue?.getSnapshot()).toMatchObject({ pending: 1, frozen: false });
	// The user goes on working.
	sent.mockClear();
	zero.mutate();
	expect(sent).toHaveBeenCalledOnce();
	await discardZeroClients(userID);
});

it.each([
	["holds back", "succeeds"],
	["sends", "fails"],
] as const)("%s a private edit that is sealed while a sign-out runs that %s", async (_, outcome) => {
	const userID = randomUUID();
	const client = Promise.resolve({ type: "success" });
	const mutate = vi.fn((_request: unknown) => ({ client, server: never }));
	const gate = gatedSeal();
	registerZeroClient(
		userID,
		{ userID, mutate, close: async () => {} },
		() => {},
		undefined,
		undefined,
		(mutate) =>
			createPrivateQueue({
				userId: userID,
				mutate,
				isStored: () => false,
				seal: gate.seal,
			}),
	);
	const sent = mutate;
	const [queue] = openPrivateQueues(userID);
	const held = gate.hold("Slow");
	const { keys } = unlocked(userID);
	queue?.enqueue(edits.list(newPrivateId(), "Slow"), keys);
	queue?.enqueue(edits.list(newPrivateId(), "Next"), keys);
	const leaving = signOutAndRemoveReplicas(
		async () => {
			held.release();
			await settle();
			expect(sent).not.toHaveBeenCalled();
			if (outcome === "fails") throw new Error("offline");
		},
		userID,
		true,
	);
	if (outcome === "fails") {
		await expect(leaving).rejects.toThrow("offline");
		await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
		await discardZeroClients(userID);
	} else {
		await leaving;
		await settle();
		expect(sent).not.toHaveBeenCalled();
	}
	expect(queue?.getSnapshot().pending).toBe(0);
});

it("waits for edits another client left behind while the server confirms them", async () => {
	const userID = randomUUID();
	const earlier = await openClient(userID, { detached: true });
	const unsynced = (graceMs: number) => hasUnsyncedReplicas(userID, graceMs);
	await earlier.edit("a");
	await expect.poll(() => unsynced(0), { timeout: 5_000 }).toBe(true);
	const waiting = unsynced(10_000);
	await earlier.ack(1);
	expect(await waiting).toBe(false);

	await earlier.edit("b");
	await expect.poll(() => unsynced(0), { timeout: 5_000 }).toBe(true);
	expect(await unsynced(150)).toBe(true);
	vi.stubGlobal("navigator", { locks, onLine: false });
	const started = Date.now();
	expect(await unsynced(10_000)).toBe(true);
	expect(Date.now() - started).toBeLessThan(5_000);
	await earlier.close();
}, 30_000);

it("counts edits an earlier schema version left behind", async () => {
	const userID = randomUUID();
	const older = await openClient(userID, { schema: olderSchema });
	await older.edit("a");
	await retireZeroClients();
	const current = await openClient(userID);
	expect(current.name).not.toBe(older.name);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
		dataKept: true,
	});
	expect(await holdsData(older.name)).toBe(true);
	expect(await holdsData(current.name)).toBe(false);
});

it("leaves other accounts and other servers alone", async () => {
	const userID = randomUUID();
	const neighbor = await openClient(`${userID}-x`);
	await retireZeroClients();
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: false });
	expect(await holdsData(neighbor.name)).toBe(true);

	// A native app switches servers without reloading the page.
	const otherServer = await openClient(userID, { storageKey: "a" });
	await otherServer.edit("a");
	await retireZeroClients();
	const current = await openClient(userID, { storageKey: "b" });
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
	expect(await signOutAndRemoveReplicas(signOut, userID, true)).toEqual({
		dataKept: false,
	});
	expect(await holdsData(current.name)).toBe(false);
	expect(await holdsData(otherServer.name)).toBe(true);
});

const damageCases: [string, boolean, (name: string) => Promise<void>][] = [
	["holding an unsent edit", true, async () => {}],
	[
		"whose edits cannot be read",
		true,
		(name) => changeChunks(name, (rows) => rows.delete("h/client-groups")),
	],
	[
		"whose list of edits is not valid",
		true,
		(name) =>
			changeChunks(name, (rows) =>
				rows.set(`c/${rows.get("h/client-groups")}/d`, "x"),
			),
	],
	["holding nothing unsent", false, confirmEdits],
];

async function changeChunks(
	name: string,
	change: (rows: Map<string, unknown>) => void,
) {
	const db = await openRaw(name);
	const tx = db.transaction("chunks", "readwrite");
	const store = tx.objectStore("chunks");
	const keys = store.getAllKeys();
	const values = store.getAll();
	values.onsuccess = () => {
		const rows = new Map(
			keys.result.map((key, i) => [key as string, values.result[i] as unknown]),
		);
		change(rows);
		store.clear();
		for (const [key, value] of rows) store.put(value, key);
	};
	await new Promise((resolve) => {
		tx.oncomplete = resolve;
	});
	db.close();
}

function confirmEdits(name: string) {
	return changeChunks(name, (rows) => {
		const groups = rows.get(`c/${rows.get("h/client-groups")}/d`) as Record<
			string,
			{ mutationIDs: object; lastServerAckdMutationIDs: object }
		>;
		for (const group of Object.values(groups))
			group.lastServerAckdMutationIDs = group.mutationIDs;
	});
}

// Leaves a copy that Zero set aside as corrupt, with one unsent edit.
async function leaveDamagedCopy(userID: string): Promise<string> {
	const { name, edit } = await openClient(userID);
	await edit("a");
	await retireZeroClients();
	await changeChunks(name, (rows) =>
		rows.set(`c/${rows.get("h/clients")}/r`, -1),
	);
	await new Promise<void>((resolve) => {
		// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
		new Zero<typeof schema>({
			userID,
			cacheURL: null,
			schema,
			logSink: { log: () => {} },
			onClientStateNotFound: resolve,
		});
	});
	return name;
}

it.each(damageCases)(
	"treats a damaged copy %s like a healthy one",
	async (_, unsynced, prepare) => {
		const userID = randomUUID();
		const damaged = await leaveDamagedCopy(userID);
		await prepare(damaged);
		const current = await openClient(userID);
		expect(
			(await accountDatabases(userID)).map(({ name }) => name).sort(),
		).toEqual([damaged, `${damaged}~1`]);
		await current.ack(0);
		expect(await hasUnsyncedReplicas(userID, 0)).toBe(unsynced);
		expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
			dataKept: unsynced,
		});
		expect(await holdsData(damaged)).toBe(unsynced);
		expect(await holdsData(`${damaged}~1`)).toBe(false);
		expect((await databases()).includes(damaged)).toBe(unsynced);

		expect(await removeLocalReplicas(userID, true)).toEqual({
			dataKept: false,
		});
		expect(await databases()).not.toContain(damaged);
		// Nothing left counts as unsynced, and the name is not used again.
		expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
		expect((await openClient(userID)).name).toBe(`${damaged}~1`);
		await retireZeroClients();
	},
	30_000,
);

it.each([
	"h/client-groups",
	"its chunk",
])("keeps a copy whose list of edits is missing: %s", async (lost) => {
	const userID = randomUUID();
	const { name } = await openClient(userID);
	await retireZeroClients();
	await changeChunks(name, (rows) =>
		rows.delete(
			lost.startsWith("h/") ? lost : `c/${rows.get("h/client-groups")}/d`,
		),
	);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: true });
	expect(await holdsData(name)).toBe(true);
});

it("knows whether another page runs a client of the account", async () => {
	const userID = randomUUID();
	await openClient(userID);
	await openClient(randomUUID());
	expect(await onlyPageWithReplica(userID)).toBe(true);
	let leave!: () => void;
	const otherPage = locks.request(
		replicaLockName(userID),
		{ mode: "shared" },
		() =>
			new Promise<void>((resolve) => {
				leave = resolve;
			}),
	);
	await vi.waitFor(async () => expect(await locksHeld(userID)).toHaveLength(2));
	expect(await onlyPageWithReplica(userID)).toBe(false);
	leave();
	await otherPage;
	// Nobody else is here now, but a browser that cannot tell never says so.
	vi.spyOn(console, "error").mockImplementation(() => {});
	for (const query of [undefined, () => Promise.reject(new Error("denied"))]) {
		vi.stubGlobal("navigator", { locks: { ...locks, query } });
		expect(await onlyPageWithReplica(userID)).toBe(false);
	}
	vi.stubGlobal("navigator", {});
	expect(await onlyPageWithReplica(userID)).toBe(false);
	vi.stubGlobal("navigator", { locks });
	await retireZeroClients();
});

it.each([
	["does not answer", true],
	["cannot be noticed without Web Locks", false],
])(
	"empties a damaged copy but does not delete it under a tab that %s",
	async (_, withLocks) => {
		const userID = randomUUID();
		const damaged = await leaveDamagedCopy(userID);
		let close!: () => void;
		const silentTab = locks.request(
			replicaLockName(userID),
			{ mode: "shared" },
			() =>
				new Promise<void>((resolve) => {
					close = resolve;
				}),
		);
		if (!withLocks) vi.stubGlobal("navigator", {});
		expect(await removeLocalReplicas(userID, true)).toEqual({
			dataKept: withLocks,
		});
		expect(await holdsData(damaged)).toBe(false);
		expect(await databases()).toContain(damaged);
		close();
		await silentTab;
		vi.stubGlobal("navigator", { locks });
		expect(await removeLocalReplicas(userID, true)).toEqual({
			dataKept: false,
		});
		expect(await databases()).not.toContain(damaged);
	},
	30_000,
);

it("signs out after another tab deleted the database", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await client.edit("a");
	await client.ack(1);
	await new Promise((resolve) => {
		indexedDB.deleteDatabase(client.name).onsuccess = resolve;
	});
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
	expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
		dataKept: false,
	});
});

it("leaves another account's damaged copy alone", async () => {
	const other = randomUUID();
	const damaged = await leaveDamagedCopy(other);
	const userID = randomUUID();
	const current = await openClient(userID);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
	expect(await signOutAndRemoveReplicas(signOut, userID, true)).toEqual({
		dataKept: false,
	});
	expect(await holdsData(current.name)).toBe(false);
	expect(await holdsData(damaged)).toBe(true);
	expect(await hasUnsyncedReplicas(other, 0)).toBe(true);
}, 30_000);

it("offers edits a closed tab saved in the replica this page still has open", async () => {
	const userID = randomUUID();
	const closedTab = await openClient(userID);
	await closedTab.edit("a");
	await retireZeroClients();
	const current = await openClient(userID);
	expect(current.name).toBe(closedTab.name);
	await current.ack(0);
	const [listed] = await accountDatabases(userID);
	expect(await mayHoldUnsyncedEdits(listed, liveClientIDs())).toBe(true);
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(true);
	await retireZeroClients();
});

it("keeps the data when signing out fails and removes it on the retry", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await expect(
		signOutAndRemoveReplicas(async () => {
			throw new Error("refused");
		}, userID),
	).rejects.toThrow("refused");
	expect(await holdsData(client.name)).toBe(true);
	expect(await signOutAndRemoveReplicas(signOut, userID)).toEqual({
		dataKept: false,
	});
	expect(await holdsData(client.name)).toBe(false);
});

it("keeps an edit another tab saves just before the removal", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await retireZeroClients();
	const [listed] = await accountDatabases(userID);
	const otherTab = await openRaw(client.name);
	otherTab.onversionchange = () => {
		const store = otherTab
			.transaction("chunks", "readwrite")
			.objectStore("chunks");
		store.put("late", "h/client-groups");
		store.put({ group: { mutationIDs: { tab: 1 } } }, "c/late/d");
		otherTab.close();
	};
	expect(await eraseDatabase(listed, false)).toBe(false);
	const after = await openRaw(client.name);
	const saved = after
		.transaction("chunks")
		.objectStore("chunks")
		.get("h/client-groups");
	await new Promise((resolve) => {
		saved.onsuccess = resolve;
	});
	expect(saved.result).toBe("late");
	after.close();
});

it("gives up on a connection that will not close, without erasing later", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await retireZeroClients();
	const [listed] = await accountDatabases(userID);
	const stuck = await openRaw(client.name);
	expect(await eraseDatabase(listed, true, 50)).toBe(false);
	stuck.close();
	// Opens only once the abandoned request has run.
	const after = await openRaw(client.name);
	const rows = after.transaction("chunks").objectStore("chunks").count();
	await new Promise((resolve) => {
		rows.onsuccess = resolve;
	});
	expect(rows.result).toBeGreaterThan(0);
	expect(after.version).toBe(listed.version);
	after.close();
});

it("holds a new client until the removal finishes", async () => {
	const userID = randomUUID();
	let finish!: () => void;
	const removal = duringReplicaRemoval(
		new Promise<void>((resolve) => {
			finish = resolve;
		}),
	);
	const create = vi.fn(() => "client");
	const created = createAfterZeroRetirement(userID, create, () => false);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(create).not.toHaveBeenCalled();
	finish();
	await removal;
	await expect(created).resolves.toBe("client");
	// Nothing registered, so nothing may keep the account locked.
	expect(await locksHeld(userID)).toEqual([]);
});

it("starts no client while another tab removes the account's replica", async () => {
	const userID = randomUUID();
	let finish!: () => void;
	const removal = locks.request(
		replicaLockName(userID),
		{},
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const create = vi.fn(() => {
		registerZeroClient(
			userID,
			{ userID, mutate: () => {}, close: async () => {} },
			() => {},
		);
		return "client";
	});
	const created = createAfterZeroRetirement(userID, create, () => false);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(create).not.toHaveBeenCalled();
	finish();
	await removal;
	await expect(created).resolves.toBe("client");
	// The running client keeps the lock it started with until it closes.
	expect(await locksHeld(userID)).toHaveLength(1);
	await retireZeroClients();
	expect(await locksHeld(userID)).toEqual([]);
});

it("answers another tab while its own client is still starting", async () => {
	const userID = randomUUID();
	const left = vi.fn();
	const stop = answerReplicaRemoval(userID, left, "other-tab");
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: false });
	await vi.waitFor(() => expect(left).toHaveBeenCalledOnce());
	stop();
});

it("does not hold up signing out when the replicas cannot be listed", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const userID = randomUUID();
	vi.spyOn(indexedDB, "databases").mockRejectedValue(new Error("unavailable"));
	expect(await hasUnsyncedReplicas(userID, 0)).toBe(false);
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: true });
});

it("does not report a replica erased when its version moved on", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await retireZeroClients();
	const [listed] = await accountDatabases(userID);
	expect(await eraseDatabase(listed, false)).toBe(true);
	const next = await openClient(userID);
	expect(next.name).toBe(client.name);
	await next.edit("late");
	await retireZeroClients();
	expect(await eraseDatabase(listed, true)).toBe(false);
	expect(await holdsData(client.name)).toBe(true);
});

it("keeps the data while a tab that never answers has it open", async () => {
	const userID = randomUUID();
	const client = await openClient(userID);
	await retireZeroClients();
	let close!: () => void;
	const silentTab = locks.request(
		replicaLockName(userID),
		{ mode: "shared" },
		() =>
			new Promise<void>((resolve) => {
				close = resolve;
			}),
	);
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: true });
	expect(await holdsData(client.name)).toBe(true);
	close();
	await silentTab;
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: false });
	expect(await holdsData(client.name)).toBe(false);
}, 15_000);

it("closes the account's other tabs, with and without Web Locks", async () => {
	for (const available of [locks, undefined]) {
		vi.stubGlobal("navigator", { locks: available });
		const userID = randomUUID();
		const client = await openClient(userID);
		const left = vi.fn();
		const stop = answerReplicaRemoval(userID, left, "other-tab");
		expect(await removeLocalReplicas(userID)).toEqual({ dataKept: false });
		expect(left).toHaveBeenCalledOnce();
		expect(await holdsData(client.name)).toBe(false);
		stop();
	}
});

it("still answers when the other tab's session ends while it is closing", async () => {
	vi.stubGlobal("navigator", {});
	const userID = randomUUID();
	const left = vi.fn();
	const stop = answerReplicaRemoval(userID, left, "other-tab");
	registerZeroClient(
		userID,
		{
			userID,
			mutate: () => {},
			close: async () => {
				stop();
				await new Promise((resolve) => setTimeout(resolve, 1_200));
			},
		},
		() => {},
	);
	expect(await withPeersClosed(userID, async (closed) => closed)).toBe(true);
	expect(left).not.toHaveBeenCalled();
});

// Its client never closes, which would fail every later retirement: keep last.
it("keeps the data if another tab cannot save and close", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const userID = randomUUID();
	const client = await openClient(userID);
	const left = vi.fn();
	const stop = answerReplicaRemoval(userID, left, "other-tab");
	registerZeroClient(
		userID,
		{
			userID,
			idbName: client.name,
			mutate: () => {},
			close: async () => {
				throw new Error("disk full");
			},
		},
		() => {},
	);
	expect(await removeLocalReplicas(userID)).toEqual({ dataKept: true });
	expect(left).not.toHaveBeenCalled();
	expect(await holdsData(client.name)).toBe(true);
	stop();
}, 15_000);
