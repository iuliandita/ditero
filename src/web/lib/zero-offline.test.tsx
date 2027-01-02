import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deriveTextKey, sealText } from "../../domain/e2e/text.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mutators } from "../../zero/mutators.ts";
import { ConnectionRequiredError } from "./connection-required.ts";
import { createOfflineKeyStore } from "./e2e/offline-store.ts";
import { find, mount, text } from "./hook-renderer.test-util.ts";
import { offlineZero, workspaceId } from "./private-queue.test-util.ts";
import { AppZeroProvider } from "./zero.tsx";
import type { createZeroClient, ZeroClient } from "./zero-client.ts";
import { retireZeroClients } from "./zero-lifecycle.ts";
import { OfflineZeroProvider } from "./zero-offline.tsx";

const made = vi.hoisted(() => ({
	clients: [] as { zero: ZeroClient; cacheURL: string | null }[],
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

const sockets = vi.fn();
let storage: Map<string, string>;
beforeEach(() => {
	made.clients = [];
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
) {
	const runtime = {
		kind: "browser" as const,
		bootstrap: vi.fn(() => bootstrap()),
		fetchConfig: async () => ({ zeroURL: SERVER, ...config }) as never,
		getAuth: async () => "unused",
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
	return {
		shows,
		output: () => text(app.render()),
		async retry() {
			const before = runtime.bootstrap.mock.calls.length;
			const retry = find(app.render(), ({ type }) => type === "button");
			(retry?.props.onClick as (() => void) | undefined)?.();
			await app.until(() => runtime.bootstrap.mock.calls.length > before);
			// Enough for the answer to be handled.
			for (let i = 0; i < 20; i++) {
				await new Promise((done) => setImmediate(done));
				app.render();
			}
		},
	};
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
	const offline = mount(<App />);
	stop = () => {
		shown = false;
		offline.render();
	};
	await offline.until((output) => text(output).includes("saved"));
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

it.each([
	["a private edit", true, {}, false],
	["a private edit", true, { privateWorkspaces: true }, true],
	["only an ordinary edit", false, {}, true],
])("with %s waiting (%s) and a server that says %j, syncs: %s", async (_, isPrivate, config, syncs) => {
	const userID = randomUUID();
	const { zero } = await offlineZero(userID, {
		storageKey: undefined,
		kvStore: "idb",
	});
	const id = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32), workspaceId, 1);
	const edit = isPrivate
		? mutators.privateList.create({
				id,
				workspaceId,
				keyVersion: 1,
				kind: "tasks",
				sortKey: "a0",
				title: await sealText("Waiting", key, "list.title", id),
			})
		: mutators.userPref.set({ keymapProfile: "vim" });
	expect(await zero.mutate(edit as never).client).toMatchObject({
		type: "success",
	});
	const waiting = await zero.pendingMutations();
	await zero.close();
	createOfflineKeyStore(userID).writePrivate("key", []);

	const app = start(userID, undefined, config);
	await app.shows(syncs ? "app" : "this server does not accept them");
	expect(urls()).toEqual(syncs ? [SERVER] : []);
	if (!syncs) {
		// Nothing was lost by that: a newer server gets all of it.
		stop?.();
		await start(userID, undefined, { privateWorkspaces: true }).shows("app");
	}
	expect(await made.clients[0]?.zero.pendingMutations()).toBe(waiting);
});
