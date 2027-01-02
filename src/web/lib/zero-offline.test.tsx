import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sealText } from "../../domain/e2e/text.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mutators } from "../../zero/mutators.ts";
import { queries } from "../../zero/queries.ts";
import { ConnectionRequiredError } from "./connection-required.ts";
import { createOfflineKeyStore } from "./e2e/offline-store.ts";
import { find, mount, text } from "./hook-renderer.test-util.ts";
import { markPrivateEdits } from "./private-edit-marker.ts";
import {
	edits,
	offlineZero,
	unlocked,
	workspaceId,
} from "./private-queue.test-util.ts";
import { AppZeroProvider } from "./zero.tsx";
import { SessionExpiredError } from "./zero-auth.ts";
import type { createZeroClient, ZeroClient } from "./zero-client.ts";
import {
	createLocks,
	privateWorkspaceRows,
	serveRows,
} from "./zero-fakes.test-util.ts";
import {
	createAfterZeroRetirement,
	createReaderAfterZeroRetirement,
	openPrivateQueues,
	privateEditsElsewhere,
	registerZeroClient,
	retireZeroClients,
} from "./zero-lifecycle.ts";
import { OfflineZeroProvider } from "./zero-offline.tsx";

const made = vi.hoisted(() => ({
	clients: [] as { zero: ZeroClient; cacheURL: string | null }[],
	onCreate: () => {},
	gates: new Map<string, Promise<void>>(),
	overlapped: false,
	kvStore: undefined as unknown,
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
}));
vi.mock("../components/shell/AppSkeleton.tsx", () => ({
	ShellSkeleton: () => null,
}));
vi.mock("../components/private/PrivateRowsProvider.tsx", () => ({
	PrivateRowsProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("../hooks/useKarma.ts", () => ({
	PrivateKarmaEventsProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("./zero-client.ts", async (original) => {
	const actual = await original<typeof import("./zero-client.ts")>();
	return {
		...actual,
		createZeroClient: (options: Parameters<typeof createZeroClient>[0]) => {
			made.onCreate();
			made.overlapped ||= made.clients.some(({ zero }) => !zero.closed);
			const zero = actual.createZeroClient({
				...options,
				kvStore: made.kvStore as never,
			});
			made.clients.push({ zero, cacheURL: options.cacheURL });
			return zero;
		},
	};
});
vi.mock("./private-edit-queue.ts", async (original) => {
	const actual = await original<typeof import("./private-edit-queue.ts")>();
	return {
		...actual,
		createPrivateQueue: (
			options: Parameters<typeof actual.createPrivateQueue>[0],
		) =>
			actual.createPrivateQueue({
				...options,
				seal: async (value, ...rest) => {
					await made.gates.get(value);
					return sealText(value, ...rest);
				},
			}),
	};
});

const sockets = vi.fn();
let storage: Map<string, string>;
beforeEach(() => {
	made.clients = [];
	made.onCreate = () => {};
	made.gates.clear();
	made.overlapped = false;
	made.kvStore = undefined;
	sockets.mockClear();
	vi.stubGlobal(
		"WebSocket",
		class {
			constructor(readonly url: string) {
				sockets(url);
			}
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	);
	vi.stubGlobal("navigator", { locks: createLocks(), onLine: true });
	storage = new Map();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
		removeItem: (key: string) => storage.delete(key),
	});
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), {
			cookie: "",
			visibilityState: "visible",
		}),
	);
	const location = { reload: vi.fn(), host: "localhost" };
	vi.stubGlobal("window", Object.assign(new EventTarget(), { location }));
	vi.stubGlobal("location", location);
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
let stop: (() => void) | undefined;
afterEach(async () => {
	stop?.();
	await retireZeroClients().catch(() => {});
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const SERVER = "http://127.0.0.1:9";
function start(
	userID: string,
	bootstrap: () => Promise<void> = async () => {},
	config: object = {},
	requests: object = {},
) {
	const runtime = {
		kind: "browser" as const,
		bootstrap: vi.fn(() => bootstrap()),
		fetchConfig: async () => ({ zeroURL: SERVER, ...config }) as never,
		getAuth: async () => "unused",
		...requests,
	};
	let shown = true;
	const App = () =>
		shown ? (
			<AppZeroProvider
				userID={userID}
				runtime={runtime}
				connectionFallback={
					<OfflineZeroProvider userID={userID}>
						<p>saved</p>
					</OfflineZeroProvider>
				}
			>
				<p>app</p>
			</AppZeroProvider>
		) : null;
	const app = mount(<App />);
	stop = () => {
		shown = false;
		app.render();
	};
	const shows = (what: string) =>
		app.until((output) => text(output).includes(what));
	// `at` counts the buttons: the first is the startup page's own.
	const click = (at = 0) => {
		let seen = 0;
		const button = find(
			app.render(),
			({ type }) => type === "button" && seen++ === at,
		);
		(button?.props.onClick as (() => void) | undefined)?.();
	};
	return {
		shows,
		click,
		output: () => text(app.render()),
		async retry() {
			const before = runtime.bootstrap.mock.calls.length;
			click();
			await app.until(() => runtime.bootstrap.mock.calls.length > before);
			// Enough for the answer to be handled.
			for (let i = 0; i < 20; i++) {
				await tick();
				app.render();
			}
		},
	};
}
const tick = () => new Promise((done) => setImmediate(done));
const offline = async () => {
	throw new ConnectionRequiredError("offline");
};

// Leaves one ordinary edit waiting in the account's replica.
async function leaveEdit(userID: string) {
	const { zero } = await offlineZero(userID, {
		storageKey: undefined,
		kvStore: "idb",
	});
	await zero.mutate(mutators.userPref.set({ keymapProfile: "vim" })).client;
	await zero.close();
}
const urls = () => made.clients.map(({ cacheURL }) => cacheURL);

it("reads offline until the server answers, and never runs two clients", async () => {
	let online = false;
	const app = start(randomUUID(), async () => {
		if (!online) throw new ConnectionRequiredError("offline");
	});
	await app.shows("saved");
	expect(urls()).toEqual([null]);
	await app.retry();
	expect(app.output()).toContain("saved");
	expect(made.clients[0]?.zero.closed).toBe(false);
	expect(sockets).not.toHaveBeenCalled();

	online = true;
	await app.retry();
	await app.shows("app");
	expect(urls()).toEqual([null, SERVER]);
	expect(made.clients[0]?.zero.closed).toBe(true);
	expect(made.clients[1]?.zero.idbName).toBe(made.clients[0]?.zero.idbName);
	expect(made.overlapped).toBe(false);
});

it("waits for the syncing client to close before it opens the replica", async () => {
	const userID = randomUUID();
	await start(userID).shows("app");
	stop?.();
	let shown = true;
	const App = () =>
		shown ? (
			<OfflineZeroProvider userID={userID}>
				<p>saved</p>
			</OfflineZeroProvider>
		) : null;
	const reader = mount(<App />);
	stop = () => {
		shown = false;
		reader.render();
	};
	await reader.until((output) => text(output).includes("saved"));
	expect(urls()).toEqual([SERVER, null]);
	expect(made.overlapped).toBe(false);
});

it("does not read offline once the server refused", async () => {
	let failure: Error = new Error("account bootstrap failed: 401");
	const app = start(randomUUID(), async () => {
		throw failure;
	});
	await app.shows("Something went wrong");
	expect(made.clients).toEqual([]);

	failure = new ConnectionRequiredError("offline");
	await app.retry();
	await app.shows("saved");
	failure = new Error("account bootstrap failed: 403");
	await app.retry();
	await app.shows("Something went wrong");
	expect(app.output()).not.toContain("saved");
	await vi.waitFor(() => expect(made.clients[0]?.zero.closed).toBe(true));
	expect(urls()).toEqual([null]);
});

it("offers a retry when the browser does not open the saved data", async () => {
	made.kvStore = {
		create() {
			throw new Error("denied");
		},
		drop: async () => {},
	};
	const app = start(randomUUID(), async () => {
		throw new ConnectionRequiredError("offline");
	});
	await app.shows("Private lists could not be loaded");
	expect(app.output()).not.toContain("saved");
});

// Starts the app against a server with private workspaces and makes an edit there
// that is sealed only once `seal` is called.
async function editPrivately(userID: string) {
	const { pushed } = serveRows(privateWorkspaceRows(userID, workspaceId));
	const offered = { privateWorkspaces: true };
	await start(userID, undefined, offered).shows("app");
	const zero = made.clients[0]?.zero as ZeroClient;
	const view = zero.materialize(queries.privateWorkspaces.mine());
	await vi.waitFor(() => expect(view.data).toHaveLength(1));
	const gate = Promise.withResolvers<void>();
	made.gates.set("Waiting", gate.promise);
	openPrivateQueues(userID)[0]?.enqueue(
		edits.list(newPrivateId(), "Waiting"),
		unlocked(userID).keys,
	);
	return { pushed, offered, seal: gate.resolve };
}

it("keeps a private edit from a server that would refuse it, also one saved while leaving", async () => {
	const userID = randomUUID();
	const { pushed, offered, seal } = await editPrivately(userID);
	// So that only the saved edit itself can give it away.
	vi.spyOn(navigator.locks, "query").mockResolvedValue({ held: [] });
	stop?.();
	// "Forget this device" says nothing about edits.
	createOfflineKeyStore(userID).clear();
	const closed = start(userID);
	for (let i = 0; i < 50; i++) await tick();
	seal();
	await closed.shows("this server does not accept them");
	expect(urls()).toEqual([SERVER]);

	pushed.length = 0;
	await closed.retry();
	await closed.shows("this server does not accept them");
	expect(urls()).toEqual([SERVER]);

	// Nothing was lost by that: a newer server gets it.
	stop?.();
	await start(userID, undefined, offered).shows("app");
	await vi.waitFor(() => expect(pushed).toEqual(["privateList.create"]));
});

it.each([
	["made", true],
	["not made yet", false],
])("waits while another tab can make private edits, with one %s", async (_, marked) => {
	const userID = randomUUID();
	if (marked) markPrivateEdits(userID);
	const elsewhere = Promise.withResolvers<void>();
	void navigator.locks.request(
		`ditero:private-edits:${userID}`,
		{ mode: "shared" },
		() => elsewhere.promise,
	);
	const app = start(userID);
	await app.shows("this server does not accept them");
	expect(urls()).toEqual([]);
	elsewhere.resolve();
	await app.retry();
	await app.shows("app");
});

it("takes no private edit on a server without private workspaces", async () => {
	const userID = randomUUID();
	await start(userID).shows("app");
	expect(() =>
		openPrivateQueues(userID)[0]?.enqueue(
			edits.list(newPrivateId()),
			unlocked(userID).keys,
		),
	).toThrow(expect.objectContaining({ reason: "unavailable" }));
});

it("shows other tabs that private edits can be made here, for as long as they can", async () => {
	const userID = randomUUID();
	await start(userID, undefined, { privateWorkspaces: true }).shows("app");
	expect(await privateEditsElsewhere(userID)).toBe(true);
	stop?.();
	await vi.waitFor(async () =>
		expect(await privateEditsElsewhere(userID)).toBe(false),
	);
});

it.each([
	["no private edit was ever made", false, {}, 1],
	["the server takes them", true, { privateWorkspaces: true }, 0],
])("opens no saved data first when %s", async (_, marked, config, lockQueries) => {
	const userID = randomUUID();
	await leaveEdit(userID);
	// Saved private keys alone mean nothing here, not even unreadable edits.
	createOfflineKeyStore(userID).writePrivate("key", []);
	if (marked) markPrivateEdits(userID);
	const listed = vi
		.spyOn(indexedDB, "databases")
		.mockRejectedValue(new Error("denied"));
	const locked = vi.spyOn(navigator.locks, "query");
	const before: number[] = [];
	made.onCreate = () =>
		before.push(listed.mock.calls.length, locked.mock.calls.length);
	await start(userID, undefined, config).shows("app");
	expect(before).toEqual([0, lockQueries]);
	expect(urls()).toEqual([SERVER]);
});

const denied = () => {
	throw new DOMException("denied", "SecurityError");
};
it.each([
	["no Web Locks", () => vi.stubGlobal("navigator", { onLine: true })],
	[
		"failing Web Locks",
		() => vi.spyOn(navigator.locks, "query").mockRejectedValue(new Error("no")),
	],
	[
		"an unreadable marker and unreadable edits",
		() => {
			vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
			vi.spyOn(indexedDB, "databases").mockRejectedValue(new Error("no"));
		},
	],
])("syncs with %s, unless private edits were made here", async (what, limit) => {
	const userID = randomUUID();
	await leaveEdit(userID);
	limit();
	await start(userID).shows("app");
	stop?.();
	if (what.includes("marker")) return;
	markPrivateEdits(userID);
	await start(userID).shows("this server does not accept them");
});

it("sees the marker of another tab that closes during the check", async () => {
	const userID = randomUUID();
	vi.spyOn(navigator.locks, "query").mockImplementation(async () => {
		markPrivateEdits(userID);
		return { held: [] };
	});
	vi.spyOn(indexedDB, "databases").mockRejectedValue(new Error("no"));
	await start(userID).shows("this server does not accept them");
	expect(urls()).toEqual([]);
});

it("finds a private edit when the marker cannot be read", async () => {
	const userID = randomUUID();
	const { seal } = await editPrivately(userID);
	seal();
	stop?.();
	vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
	await start(userID).shows("this server does not accept them");
	expect(urls()).toEqual([SERVER]);
});

it("syncs for an account whose private edits were all sent", async () => {
	const userID = randomUUID();
	markPrivateEdits(userID);
	await start(userID).shows("app");
});

it("starts no offline client once the syncing one is on its way", async () => {
	const { locks } = navigator;
	const gate = Promise.withResolvers<void>();
	const asked = vi.fn();
	vi.stubGlobal("navigator", {
		onLine: true,
		locks: {
			query: locks.query,
			request: async (...args: Parameters<typeof locks.request>) => {
				asked();
				await gate.promise;
				return locks.request(...args);
			},
		},
	});
	let online = false;
	const app = start(randomUUID(), () =>
		online ? Promise.resolve() : offline(),
	);
	await app.shows("needs a connection");
	await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
	online = true;
	app.click();
	for (let i = 0; i < 5; i++) await tick();
	expect(app.output()).toContain("needs a connection");
	// Not rendered from here on: the offline lists are still on the page.
	await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
	gate.resolve();
	await vi.waitFor(() => expect(made.clients).not.toEqual([]));
	for (let i = 0; i < 50; i++) await tick();
	expect(urls()).toEqual([SERVER]);
	await app.shows("app");
});

it.each([
	["takes over", true],
	["fails", false],
])("a reader waits for a syncing start that %s", async (_, succeeds) => {
	const userID = randomUUID();
	const gate = Promise.withResolvers<void>();
	const sync = createAfterZeroRetirement(
		userID,
		() =>
			registerZeroClient(
				userID,
				{ userID, mutate: () => {}, close: async () => {} },
				() => {},
			),
		() => false,
		{ check: () => gate.promise },
	);
	const reads = vi.fn(() => "reader");
	const reader = createReaderAfterZeroRetirement(userID, reads, () => false);
	for (let i = 0; i < 20; i++) await tick();
	expect(reads).not.toHaveBeenCalled();
	if (succeeds) gate.resolve();
	else gate.reject(new Error("blocked"));
	await sync.catch(() => {});
	expect(await reader).toBe(succeeds ? undefined : "reader");
});

it("closes the offline client after a storage error, and keeps the edits that wait", async () => {
	const userID = randomUUID();
	await leaveEdit(userID);
	let online = false;
	const app = start(userID, () => (online ? Promise.resolve() : offline()));
	await app.shows("saved");
	const waiting = await made.clients[0]?.zero.pendingMutations();
	expect(waiting).toBeGreaterThan(0);
	const put = IDBObjectStore.prototype.put;
	const failed = vi.fn();
	vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
		this: IDBObjectStore,
		...args
	) {
		if (made.clients.length > 1) return put.apply(this, args);
		failed();
		throw new DOMException("full", "QuotaExceededError");
	});
	online = true;
	await app.retry();
	await app.shows("app");
	expect(failed).toHaveBeenCalled();
	expect(urls()).toEqual([null, SERVER]);
	expect(made.overlapped).toBe(false);
	expect(await made.clients[1]?.zero.pendingMutations()).toBe(waiting);
});

it("gives up closing the offline client while the store still answers", async () => {
	let online = false;
	const app = start(randomUUID(), () =>
		online ? Promise.resolve() : offline(),
	);
	await app.shows("saved");
	const zero = made.clients[0]?.zero as {
		close(): Promise<void>;
		pendingMutations(): Promise<number>;
	};
	const close = vi
		.spyOn(zero, "close")
		.mockReturnValue(new Promise<void>(() => {}));
	online = true;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await app.retry();
		await vi.waitFor(() => expect(close).toHaveBeenCalled());
		expect(await zero.pendingMutations()).toBe(0);
		await vi.advanceTimersByTimeAsync(5_000);
	} finally {
		vi.useRealTimers();
	}
	await app.shows("app");
	expect(urls()).toEqual([null, SERVER]);
	expect(made.overlapped).toBe(false);
});

it("does not take a copy in memory for the saved data", async () => {
	const full = vi
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
	const app = start(randomUUID(), offline);
	await app.shows("Private lists could not be loaded");
	expect(app.output()).not.toContain("saved");
	full.mockRestore();
	app.click(1);
	await app.shows("saved");
	expect(made.overlapped).toBe(false);
});

it("takes no edit in the offline client", async () => {
	await start(randomUUID(), offline).shows("saved");
	const { zero } = made.clients[0] as (typeof made.clients)[number];
	const edit = mutators.userPref.set({ keymapProfile: "vim" });
	expect(await zero.mutate(edit).client).toMatchObject({ type: "error" });
	expect(await zero.pendingMutations()).toBe(0);
});

it("says that nothing is saved only once the saved data has opened", async () => {
	const userID = randomUUID();
	const gate = Promise.withResolvers<void>();
	const open = IDBFactory.prototype.open;
	// As when another tab holds up the database.
	vi.spyOn(IDBFactory.prototype, "open").mockImplementation(function (
		this: IDBFactory,
		...args
	) {
		if (!args[0].startsWith(`rep:zero-${userID}`))
			return open.apply(this, args);
		const held = {} as Record<string, unknown>;
		void gate.promise.then(() => {
			const request = open.apply(this, args);
			for (const key of ["result", "error", "transaction"] as const)
				Object.defineProperty(held, key, { get: () => request[key] });
			for (const key of ["onupgradeneeded", "onsuccess", "onerror"] as const)
				request[key] = (event: Event) =>
					(held[key] as ((event: Event) => void) | undefined)?.(event);
		});
		return held as never;
	});
	const app = start(userID, offline);
	await app.shows("needs a connection");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await vi.advanceTimersByTimeAsync(9_000);
		await vi.waitFor(() => expect(made.clients).toHaveLength(1));
		expect(app.output()).not.toMatch(/saved|could not be loaded/);
		await vi.advanceTimersByTimeAsync(10_000);
		await app.shows("Private lists could not be loaded");
	} finally {
		vi.useRealTimers();
	}
	gate.resolve();
	app.click(1);
	await app.shows("saved");
	expect(made.overlapped).toBe(false);
});

it("lets a refusal by one request win over the lost connection of the other", async () => {
	const refused = Promise.withResolvers<string>();
	const app = start(
		randomUUID(),
		undefined,
		{},
		{ fetchConfig: offline, getAuth: () => refused.promise },
	);
	for (let i = 0; i < 20; i++) await tick();
	expect(app.output()).not.toContain("needs a connection");
	refused.reject(new SessionExpiredError("token refresh refused: 403"));
	await app.shows("Something went wrong");
	expect(made.clients).toEqual([]);
});

it("needs one retry after a client that failed to close for a moment", async () => {
	const userID = randomUUID();
	await start(userID).shows("app");
	const zero = made.clients[0]?.zero as { close(): Promise<void> };
	const close = vi
		.spyOn(zero, "close")
		.mockRejectedValueOnce(new Error("for a moment"));
	stop?.();
	await vi.waitFor(() => expect(close).toHaveBeenCalled());
	let online = false;
	const app = start(userID, () => (online ? Promise.resolve() : offline()));
	await app.shows("needs a connection");
	online = true;
	app.click();
	await app.shows("app");
	expect(made.overlapped).toBe(false);
});
