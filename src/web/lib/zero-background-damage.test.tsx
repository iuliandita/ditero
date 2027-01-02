import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount } from "./hook-renderer.test-util.ts";
import { signOutAndRemoveReplicas } from "./sign-out.ts";
import type { SyncTracker } from "./sync-status.ts";
import { AppZeroProvider } from "./zero.tsx";
import { createZeroClient, type ZeroClient } from "./zero-client.ts";
import { retireZeroClients } from "./zero-lifecycle.ts";

const made = vi.hoisted(() => ({
	trackers: [] as unknown[],
	clients: [] as unknown[],
	useQuery: vi.fn((_request: { query: { queryName: string } }) => [
		[],
		{ type: "complete" },
	]),
}));
vi.mock("react", async (original) => {
	const { hookMocks } = await import("./hook-renderer.test-util.ts");
	return {
		...(await original<typeof import("react")>()),
		...hookMocks,
		useLayoutEffect: hookMocks.useEffect,
	};
});
vi.mock("@rocicorp/zero/react", () => ({
	ZeroProvider: ({ children }: { children: unknown }) => children,
	useQuery: made.useQuery,
}));
vi.mock("../components/shell/AppSkeleton.tsx", () => ({
	ShellSkeleton: () => null,
}));
vi.mock("../components/shell/EarlierEditsNotice.tsx", () => ({
	EarlierEditsNotice: () => null,
}));
vi.mock("./sync-status.ts", async (original) => {
	const actual = await original<typeof import("./sync-status.ts")>();
	return {
		...actual,
		createSyncTracker: () => {
			const tracker = actual.createSyncTracker();
			made.trackers.push(tracker);
			return tracker;
		},
	};
});
vi.mock("./zero-client.ts", async (original) => {
	const actual = await original<typeof import("./zero-client.ts")>();
	return {
		...actual,
		createZeroClient: (
			options: Parameters<typeof actual.createZeroClient>[0],
		) => {
			const client = actual.createZeroClient(options);
			made.clients.push(client);
			return client;
		},
	};
});

const HEARTBEAT = 60_000;
const COLLECT = 5 * 60_000;
// The five-minute timers, in the order Zero starts them.
const PROCESSES = ["ClientGC", "CollectIDBDatabases", "ClientGroupGC"];
const REFRESH_FAILED = "Error during refresh from storage";
const RETRY = 5_000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

// Zero's background work waits for minutes, so the tests start it.
let waiting: { run: () => void; ms: number }[];
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	waiting = [];
	const later = globalThis.setTimeout;
	vi.stubGlobal("setTimeout", (run: () => void, ms = 0, ...args: []) => {
		if (ms < HEARTBEAT) return later(run, ms, ...args);
		waiting.push({ run, ms });
		return later(() => {}, 0);
	});
	// A connection attempt that never ends, so nothing refreshes by itself.
	vi.stubGlobal(
		"WebSocket",
		class {
			url: string;
			constructor(url: string) {
				this.url = url;
			}
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	);
	const document = new EventTarget();
	vi.stubGlobal(
		"document",
		Object.assign(document, { visibilityState: "visible" }),
	);
	vi.stubGlobal("window", {
		addEventListener: () => {},
		removeEventListener: () => {},
		location: { reload: vi.fn(), host: "localhost" },
	});
	vi.stubGlobal("location", { reload: vi.fn(), host: "localhost" });
	errors = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
let leave: (() => void) | undefined;
afterEach(async () => {
	leave?.();
	leave = undefined;
	await retireZeroClients().catch(() => {});
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const timers = (ms: number) => waiting.filter((timer) => timer.ms === ms);
function run(process: string) {
	const due =
		process === "Heartbeat"
			? timers(HEARTBEAT)
			: [timers(COLLECT)[PROCESSES.indexOf(process)]];
	for (const timer of due) timer.run();
}
// Every text has to be in the same line of the log.
const logged = (...texts: string[]) =>
	(errors.mock.calls as unknown[][]).some((call) =>
		texts.every((text) => call.some((part) => String(part).includes(text))),
	);
const logs = (...texts: string[]) =>
	vi.waitFor(() => expect(logged(...texts)).toBe(true), 3000);

const privateRefusedEdits = vi.fn(() => ({
	load: async () => ({ version: null, edits: [] }),
	dismiss: async () => {},
}));

async function startApp(userID = randomUUID(), privateWorkspaces?: true) {
	let shown = true;
	const runtime = {
		kind: "browser" as const,
		bootstrap: async () => {},
		// Nothing listens here, so every one of these tests also runs offline.
		fetchConfig: async () =>
			({
				zeroURL: "http://127.0.0.1:9",
				privateWorkspaces,
			}) as never,
		getAuth: async () => "unused",
		privateRefusedEdits,
	};
	const App = () =>
		shown ? (
			<AppZeroProvider userID={userID} runtime={runtime}>
				<p>app</p>
			</AppZeroProvider>
		) : null;
	const view = mount(<App />);
	leave = () => {
		shown = false;
		view.render();
	};
	await view.until((output) => output.length > 0);
	const zero = made.clients.at(-1) as ZeroClient;
	const tracker = made.trackers.at(-1) as SyncTracker;
	await vi.waitFor(() => expect(timers(COLLECT)).toHaveLength(3));
	return {
		zero,
		name: zero.idbName,
		failed: () => tracker.getSnapshot().storageFailed,
	};
}

it.each([
	true,
	undefined,
] as const)("mounts the private Karma subscription and refusal list according to the server capability (%s)", async (capability) => {
	made.useQuery.mockClear();
	privateRefusedEdits.mockClear();
	await startApp(randomUUID(), capability);
	expect(
		made.useQuery.mock.calls.map(([request]) => request.query.queryName),
	).toEqual(capability ? ["karma.mine", "privateKarmaEvents.mine"] : []);
	expect(privateRefusedEdits).toHaveBeenCalledTimes(capability ? 1 : 0);
});

function done<T>(request: IDBRequest<T>) {
	return new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}
type Change = (store: IDBObjectStore) => Promise<unknown>;
async function onChunks(name: string, change: Change) {
	const db = await done(indexedDB.open(name));
	try {
		await change(db.transaction("chunks", "readwrite").objectStore("chunks"));
	} finally {
		db.close();
	}
}
const lose =
	(list: string): Change =>
	async (store) =>
		done(store.delete(`c/${await done(store.get(`h/${list}`))}/d`));

it.each([
	["Heartbeat", "clients"],
	["ClientGC", "clients"],
	["ClientGroupGC", "client-groups"],
])("says that edits are not saved when %s finds damage", async (process, list) => {
	const app = await startApp();
	await onChunks(app.name, lose(list));
	await settle();
	expect(app.failed()).toBe(false);
	run(process);
	await logs(`bgIntervalProcess=${process}`, "ChunkNotFoundError");
	expect(app.failed()).toBe(true);
});

it("says so when a refresh after a failed connection finds damage", async () => {
	let dropped = 0;
	class DroppedSocket extends EventTarget {
		constructor(readonly url: string) {
			super();
			setTimeout(() => {
				dropped++;
				const details = { code: 1006, reason: "", wasClean: false };
				this.dispatchEvent(Object.assign(new Event("close"), details));
			});
		}
		close() {}
	}
	vi.stubGlobal("WebSocket", DroppedSocket);
	const later = globalThis.setTimeout;
	const retries: (() => void)[] = [];
	vi.stubGlobal("setTimeout", (run: () => void, ms = 0, ...args: []) => {
		if (ms !== RETRY) return later(run, ms, ...args);
		retries.push(run);
		return later(() => {}, 0);
	});
	const app = await startApp();
	await vi.waitFor(() => expect(dropped).toBe(1));
	await settle();
	await onChunks(app.name, lose("clients"));
	expect(app.failed()).toBe(false);
	for (const retry of retries) retry();
	await logs(REFRESH_FAILED, "clientID=", "ChunkNotFoundError");
	expect(app.failed()).toBe(true);
});

// A client without the app around it.
async function startClient(cacheURL: string | null = "http://127.0.0.1:9") {
	const onStorageFailure = vi.fn();
	const onLocalDamage = vi.fn();
	const zero = createZeroClient({
		userID: randomUUID(),
		token: "unused",
		cacheURL: cacheURL as string,
		onStorageFailure,
		onLocalDamage,
	});
	await vi.waitFor(() => expect(timers(COLLECT)).toHaveLength(3));
	return { zero, onStorageFailure, onLocalDamage };
}

it("reports damage found by a refresh after another tab's save", async () => {
	// Zero does this only once it stopped connecting, as it has with no server.
	const { zero, onLocalDamage } = await startClient(null);
	await settle();
	await onChunks(zero.idbName, lose("clients"));
	expect(onLocalDamage).not.toHaveBeenCalled();
	const name = /^rep:(.*):7:/.exec(zero.idbName)?.[1];
	const tab = new BroadcastChannel(`replicache-on-persist:${name}`);
	tab.postMessage({
		clientGroupID: await zero.clientGroupID,
		clientID: "another-tab",
	});
	await logs(REFRESH_FAILED, `name=${name}`, "ChunkNotFoundError");
	tab.close();
	expect(onLocalDamage).toHaveBeenCalled();
	await zero.close();
});

// Leaves a changed database of another account behind.
async function otherAccount(change: Change) {
	const { zero } = await startClient();
	await zero.close();
	await onChunks(zero.idbName, change);
	waiting = [];
	return zero.idbName;
}

it("does not report another account's damage that the collector finds", async () => {
	await otherAccount((store) => done(store.put(7, "h/deleted-clients-v2")));
	// Unused for long enough to be collected, which the others are told about.
	const unused = await otherAccount(async (store) => {
		const key = `c/${await done(store.get("h/clients"))}/d`;
		const clients = (await done(store.get(key))) as Record<string, object>;
		for (const client of Object.values(clients))
			Object.assign(client, { heartbeatTimestampMs: 0 });
		return done(store.put(clients, key));
	});
	const app = await startApp();
	run("CollectIDBDatabases");
	await logs("bgIntervalProcess=CollectIDBDatabases", "ChunkNotFoundError");
	expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(
		unused,
	);
	expect(app.failed()).toBe(false);
});

it.each([
	["an error that is not about storage", new TypeError("failed")],
	["data that cannot be stored", new DOMException("no", "DataCloneError")],
])("does not take %s in the background for damage", async (_, error) => {
	const app = await startApp();
	const put = vi
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(() => {
			throw error;
		});
	run("Heartbeat");
	await logs("bgIntervalProcess=Heartbeat");
	put.mockRestore();
	expect(app.failed()).toBe(false);
});

it.each([
	"QuotaExceededError",
	"AbortError",
])("leaves %s in the background to Zero's own report", async (name) => {
	const { zero, onLocalDamage, onStorageFailure } = await startClient();
	const put = vi
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(() => {
			throw new DOMException("failed", name);
		});
	run("Heartbeat");
	await vi.waitFor(() => expect(onStorageFailure).toHaveBeenCalledOnce());
	put.mockRestore();
	expect(onLocalDamage).not.toHaveBeenCalled();
	await zero.close();
});

it("says nothing while signing out empties the database", async () => {
	const userID = randomUUID();
	const app = await startApp(userID);
	// The work is under way when the user leaves, and due again afterwards.
	run("Heartbeat");
	run("ClientGC");
	const { dataKept } = await signOutAndRemoveReplicas(async () => {
		run("ClientGroupGC");
	}, userID);
	expect(dataKept).toBe(false);
	for (const { run } of waiting) run();
	await settle();
	expect(app.failed()).toBe(false);
});

it("takes no database that another tab's sign-out emptied for a damaged one", async () => {
	const { zero, onLocalDamage } = await startClient();
	await onChunks(zero.idbName, (store) => done(store.clear()));
	for (const process of ["Heartbeat", ...PROCESSES]) run(process);
	await logs("Client state not found");
	await settle();
	expect(onLocalDamage).not.toHaveBeenCalled();
	await zero.close();
});
