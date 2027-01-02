import "fake-indexeddb/auto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { aad, encryptWrapped } from "../../../domain/e2e/envelope.ts";
import {
	generateIdentityKeyPair,
	importRecipientPrivateKey,
	importRecipientPublicKey,
	openWdk,
	publicKeyFingerprint,
	sealWdk,
} from "../../../domain/e2e/hpke.ts";
import { commitWdk } from "../../../domain/e2e/wdk-commitment.ts";
import {
	decodeBytes,
	E2E_ACCOUNT_HEADER,
	encodeBytes,
	encodeWrapped,
} from "../../../domain/e2e/wire.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import { subscribeToUnlockedKeys, unlockedKeys } from "../unlocked-keys.ts";
import {
	clearDeviceKey,
	loadWrappedPrivateKey,
	storeWrappedPrivateKey,
} from "./device-store.ts";
import {
	createOfflineKeyStore,
	OFFLINE_ACCOUNT_KEY,
	readOfflineAccount,
	setOfflineSession,
} from "./offline-store.ts";
import type { E2eRuntime } from "./runtime.ts";

type EffectSlot = { deps?: readonly unknown[]; cleanup?: () => void };
type Pending = {
	index: number;
	run: () => undefined | (() => void);
	deps?: readonly unknown[];
};

// Drives the provider's hooks without a DOM: state and refs persist across
// renders, effects commit after each render when their dependencies change.
const hooks = vi.hoisted(() => ({
	cursor: 0,
	slots: [] as unknown[],
	pending: [] as Pending[],
	dirty: false,
}));
const fixture = vi.hoisted(() => ({
	keyState: "ready" as "ready" | "locked" | "unenrolled",
	wdks: new Map<string, Uint8Array>(),
	reconcile: vi.fn(),
	browser: false,
	browserFetcher: vi.fn(),
	browserSignOut: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
		!!a &&
		!!b &&
		a.length === b.length &&
		a.every((value, index) => Object.is(value, b[index]));
	const memo = (factory: () => unknown, deps?: readonly unknown[]) => {
		const index = hooks.cursor++;
		const slot = hooks.slots[index] as
			| { deps?: readonly unknown[]; value: unknown }
			| undefined;
		if (slot && same(slot.deps, deps)) return slot.value;
		const value = factory();
		hooks.slots[index] = { deps, value };
		return value;
	};
	const effect = (
		run: () => undefined | (() => void),
		deps?: readonly unknown[],
	) => {
		const index = hooks.cursor++;
		const slot = hooks.slots[index] as EffectSlot | undefined;
		if (slot && same(slot.deps, deps)) return;
		hooks.pending.push({ index, run, deps });
	};
	return {
		...actual,
		useState: (initial: unknown) => {
			const index = hooks.cursor++;
			if (!(index in hooks.slots)) hooks.slots[index] = { value: initial };
			const slot = hooks.slots[index] as { value: unknown };
			return [
				slot.value,
				(next: unknown) => {
					const value = typeof next === "function" ? next(slot.value) : next;
					if (Object.is(value, slot.value)) return;
					slot.value = value;
					hooks.dirty = true;
				},
			];
		},
		useRef: (initial: unknown) => {
			const index = hooks.cursor++;
			if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
			return hooks.slots[index];
		},
		useMemo: memo,
		useCallback: (fn: unknown, deps?: readonly unknown[]) =>
			memo(() => fn, deps),
		useEffect: effect,
		useLayoutEffect: effect,
	};
});
vi.mock("./ciphertext-staging.ts", () => ({
	recoverCiphertextStages: async () => undefined,
}));
vi.mock("./derive.ts", () => ({
	createDeriver: () => ({
		derive: async (passphrase: string) =>
			new Uint8Array(32).fill(
				passphrase === "initial passphrase"
					? 7
					: passphrase === "new passphrase"
						? 11
						: 0,
			),
		dispose: vi.fn(),
	}),
}));
vi.mock("./device-id.ts", () => ({ deviceId: () => "device-1" }));
vi.mock("./device-store.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./device-store.ts")>();
	return {
		...actual,
		createDeviceStore: (
			...args: Parameters<typeof actual.createDeviceStore>
		) =>
			fixture.browser
				? actual.createDeviceStore(...args)
				: { clearDeviceKey: vi.fn() },
	};
});
vi.mock("./runtime.ts", () => ({
	browserE2eRuntime: {
		fetcher: fixture.browserFetcher,
		signOut: fixture.browserSignOut,
	},
}));
vi.mock("./keyring.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./keyring.ts")>();
	return {
		...actual,
		createKeyring: (options: Parameters<typeof actual.createKeyring>[0]) =>
			fixture.browser
				? actual.createKeyring(options)
				: {
						state: () => fixture.keyState,
						wdkFor: (workspaceId: string, version: number) =>
							fixture.keyState === "ready"
								? fixture.wdks.get(`${workspaceId}:${version}`)
								: undefined,
						generation: () => (fixture.keyState === "ready" ? 1 : undefined),
						remainingMs: () => Number.POSITIVE_INFINITY,
						putWdk: vi.fn(),
						privateKey: () => new Uint8Array(32),
					},
	};
});
vi.mock("./session.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./session.ts")>();
	return {
		...actual,
		createSession: (...args: Parameters<typeof actual.createSession>) =>
			fixture.browser
				? actual.createSession(...args)
				: {
						state: () => fixture.keyState,
						adoptIdentity: async () => undefined,
						setAutoLockMinutes: () => undefined,
						lockNow: () => {
							fixture.keyState = "locked";
						},
						unlock: async () => undefined,
						signOut: async () => undefined,
						enrolled: async () => undefined,
					},
	};
});
vi.mock("./workspace-keys.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("./workspace-keys.ts")>()),
	reconcileWorkspaceKeys: fixture.reconcile,
}));

const { KeyringProvider } = await import("./KeyringProvider.tsx");
type KeyringContextValue = import("./KeyringProvider.tsx").KeyringContextValue;

const WDK = new Uint8Array(32).map((_, index) => (index * 7 + 3) & 0xff);
const POLL_MS = 15_000;
let recipient: Awaited<ReturnType<typeof generateIdentityKeyPair>>;
let props: Parameters<typeof KeyringProvider>[0];
let value: KeyringContextValue;
let pendingResponse: (signal?: AbortSignal) => Promise<Response>;
let grantResponse: (requestId: string) => Response;
const page = { hidden: false, listeners: new Set<() => void>() };
function setHidden(hidden: boolean) {
	page.hidden = hidden;
	for (const listener of page.listeners) listener();
}
const grantBodies: Array<Record<string, string>> = [];
const signals: AbortSignal[] = [];
const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
	const path = String(input);
	if (init?.signal) signals.push(init.signal);
	if (init?.signal?.aborted)
		throw new DOMException("The operation was aborted.", "AbortError");
	if (path === "/api/e2e/identity")
		return Response.json({
			enrolled: true,
			publicKey: "owner-public-key",
			formatVersion: 1,
			passphraseWrapped: "wrapped",
			passphraseSalt: "salt",
		});
	if (path === "/api/e2e/grants/pending")
		return await pendingResponse(init?.signal ?? undefined);
	if (path === "/api/e2e/grants") {
		const body = JSON.parse(String(init?.body));
		grantBodies.push(body);
		return grantResponse(body.requestId);
	}
	throw new Error(`unexpected fetch ${path}`);
});

function render() {
	hooks.cursor = 0;
	const element = KeyringProvider(props) as {
		props: { value: KeyringContextValue };
	};
	value = element.props.value;
	const effects = hooks.pending.splice(0);
	for (const effect of effects) {
		(hooks.slots[effect.index] as EffectSlot | undefined)?.cleanup?.();
		const cleanup = effect.run();
		hooks.slots[effect.index] = {
			deps: effect.deps,
			cleanup: typeof cleanup === "function" ? cleanup : undefined,
		};
	}
}

// WebCrypto settles on the real event loop, which fake timers do not drive.
const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function until(predicate: () => boolean) {
	for (let turn = 0; turn < 5_000 && !predicate(); turn++) {
		await realTurn();
		await vi.advanceTimersByTimeAsync(0);
	}
}

async function settle(ms = 0) {
	await vi.advanceTimersByTimeAsync(ms);
	for (let round = 0; round < 50; round++) {
		await realTurn();
		await vi.advanceTimersByTimeAsync(0);
		if (hooks.dirty) {
			hooks.dirty = false;
			render();
		}
	}
}

async function waitForRender(description: string, predicate: () => boolean) {
	const deadline = performance.now() + 2_000;
	while (!predicate() && performance.now() < deadline) {
		await delay(5);
		await vi.advanceTimersByTimeAsync(0);
		if (hooks.dirty) {
			hooks.dirty = false;
			render();
		}
	}
	expect(predicate(), description).toBe(true);
}

function unmount() {
	for (const slot of hooks.slots) {
		const effect = slot as EffectSlot | undefined;
		if (effect && "cleanup" in effect) effect.cleanup?.();
	}
}

const pendingPaths = () =>
	fetcher.mock.calls.filter(([input]) => input === "/api/e2e/grants/pending");

function request(
	publicKey: string | null = encodeBytes(recipient.publicKey),
	ids = ["kgr_1"],
) {
	return Response.json({
		requests: ids.map((requestId) => ({
			requestId,
			workspaceId: "ws_1",
			keyVersion: 1,
			recipientUserId: "member-1",
			recipientPublicKey: publicKey,
			requestedAt: "2026-10-22T12:00:00.000Z",
		})),
	});
}

function resetHooks() {
	hooks.cursor = 0;
	hooks.slots = [];
	hooks.pending = [];
	hooks.dirty = false;
}

beforeEach(async (context) => {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
	resetHooks();
	fixture.browser = context.task.name.startsWith("browser:");
	if (fixture.browser) return;
	fixture.keyState = "ready";
	fixture.wdks = new Map([["ws_1:1", WDK]]);
	fixture.reconcile.mockReset().mockResolvedValue([]);
	recipient ??= await generateIdentityKeyPair();
	pendingResponse = async () => Response.json({ requests: [] });
	grantResponse = (requestId) =>
		Response.json({ requestId, outcome: "granted" });
	page.hidden = false;
	page.listeners.clear();
	vi.stubGlobal("document", {
		get hidden() {
			return page.hidden;
		},
		addEventListener: (_type: string, listener: () => void) =>
			page.listeners.add(listener),
		removeEventListener: (_type: string, listener: () => void) =>
			page.listeners.delete(listener),
	});
	grantBodies.length = 0;
	signals.length = 0;
	fetcher.mockClear();
	vi.stubGlobal("window", {
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	});
	vi.stubGlobal("navigator", { onLine: true });
	props = {
		userId: "owner-1",
		autoLockMinutes: null,
		runtime: { fetcher, signOut: vi.fn() } as unknown as E2eRuntime,
		children: null,
	};
	render();
	await settle();
	expect(fixture.reconcile).toHaveBeenCalledTimes(1);
	fixture.reconcile.mockClear();
});
afterEach(() => {
	unmount();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("fulfils a request created after unlock without a reload", async () => {
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(1);
	expect(grantBodies).toEqual([]);

	pendingResponse = async () => request();
	await settle(POLL_MS);
	await until(() => grantBodies.length > 0);
	expect(grantBodies).toHaveLength(1);
	expect(grantBodies[0]).toMatchObject({
		requestId: "kgr_1",
		recipientPublicKey: encodeBytes(recipient.publicKey),
	});
	const opened = await openWdk(
		{
			enc: decodeBytes(grantBodies[0]?.enc ?? ""),
			ciphertext: decodeBytes(grantBodies[0]?.ciphertext ?? ""),
		},
		await importRecipientPrivateKey(recipient.privateKey),
		{
			workspaceId: "ws_1",
			keyVersion: 1,
			recipientUserId: "member-1",
			recipientFingerprint: await publicKeyFingerprint(recipient.publicKey),
		},
	);
	expect(opened).toEqual(WDK);
	expect(fixture.reconcile).not.toHaveBeenCalled();
});

it("skips a tick while a reconcile is running and never overlaps itself", async () => {
	let finishReconcile = () => {};
	fixture.reconcile.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finishReconcile = () => resolve([]);
			}),
	);
	const refreshing = (
		value as unknown as { refreshWorkspaceKeys: () => Promise<void> }
	).refreshWorkspaceKeys();
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(0);
	finishReconcile();
	await refreshing;

	let release = () => {};
	pendingResponse = () =>
		new Promise((resolve) => {
			release = () => resolve(request());
		});
	await settle(POLL_MS);
	// Held past one interval but inside the pass timeout.
	await settle(19_000);
	expect(pendingPaths()).toHaveLength(1);
	release();
	await until(() => grantBodies.length > 0);
	await settle(0);
	expect(grantBodies).toHaveLength(1);
});

it("stops on lock and aborts its request on unmount", async () => {
	value?.lockNow();
	await settle(POLL_MS * 4);
	expect(pendingPaths()).toHaveLength(0);

	fixture.keyState = "ready";
	// The state poll notices the unlock; the fulfilment pass follows it.
	await settle(POLL_MS);
	pendingResponse = () => new Promise(() => {});
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(1);
	const inFlight = signals.at(-1);
	expect(inFlight?.aborted).toBe(false);
	unmount();
	expect(inFlight?.aborted).toBe(true);
	await settle(POLL_MS * 4);
	expect(pendingPaths()).toHaveLength(1);
});

it("surfaces a failing pass and backs off instead of looping", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	pendingResponse = async () => new Response("nope", { status: 500 });
	await settle(POLL_MS);
	expect(error).toHaveBeenCalledWith(
		"e2e: grant fulfilment failed",
		expect.objectContaining({ message: expect.stringContaining("500") }),
	);
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(1);
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(2);
});

it("reconciles once for a version it holds but has not loaded", async () => {
	fixture.wdks.clear();
	pendingResponse = async () => request();
	await settle(POLL_MS);
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(2);
	expect(fixture.reconcile).toHaveBeenCalledTimes(1);
	expect(grantBodies).toEqual([]);
});

it.each([
	[409, "conflict"],
	[404, "no-request"],
])("skips a request another holder won (%i %s) and serves the rest", async (status, reason) => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	grantResponse = (requestId) =>
		requestId === "kgr_1"
			? new Response(reason, { status })
			: Response.json({ requestId, outcome: "granted" });
	pendingResponse = async () =>
		request(encodeBytes(recipient.publicKey), ["kgr_1", "kgr_2"]);
	await settle(POLL_MS);
	await until(() => grantBodies.length === 2);
	await settle(0);
	expect(grantBodies.map((body) => body.requestId)).toEqual(["kgr_1", "kgr_2"]);
	expect(error).not.toHaveBeenCalled();
	// No backoff: the next pass runs on the normal cadence.
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(2);
});

it("still fails a pass on any other grant refusal", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	grantResponse = () => new Response("inactive-version", { status: 409 });
	pendingResponse = async () => request();
	await settle(POLL_MS);
	await until(() => error.mock.calls.length > 0);
	expect(error).toHaveBeenCalledWith(
		"e2e: grant fulfilment failed",
		expect.objectContaining({ message: expect.stringContaining("409") }),
	);
});

it("times out a stalled pass so a waiting file pick is released", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	pendingResponse = (signal) =>
		new Promise((_resolve, reject) => {
			signal?.addEventListener("abort", () =>
				reject(new DOMException("The operation was aborted.", "AbortError")),
			);
		});
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(1);
	let picked = false;
	void (
		value as unknown as {
			workspaceKey: (workspaceId: string) => Promise<unknown>;
		}
	)
		.workspaceKey("ws_1")
		.then(() => {
			picked = true;
		});
	await settle(5_000);
	expect(picked).toBe(false);
	await settle(20_000);
	expect(picked).toBe(true);
	expect(error).toHaveBeenCalledWith(
		"e2e: grant fulfilment failed",
		expect.objectContaining({ message: "e2e: grant fulfilment timed out" }),
	);
});

it("pauses while the page is hidden and checks at once on return", async () => {
	setHidden(true);
	await settle(POLL_MS * 4);
	expect(pendingPaths()).toHaveLength(0);
	setHidden(false);
	await settle(0);
	expect(pendingPaths()).toHaveLength(1);
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(2);
});

it("keeps a failure backoff across a hidden and visible cycle", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	let failing = true;
	pendingResponse = async () =>
		failing
			? new Response("down", { status: 500 })
			: Response.json({ requests: [] });
	await settle(POLL_MS);
	await until(() => error.mock.calls.length > 0);
	expect(pendingPaths()).toHaveLength(1);
	// The failed pass doubled the delay to 30 s.
	setHidden(true);
	await settle(POLL_MS * 4);
	setHidden(false);
	await settle(0);
	expect(pendingPaths()).toHaveLength(1);
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(1);
	failing = false;
	await settle(POLL_MS);
	expect(pendingPaths()).toHaveLength(2);
});

const BROWSER_USER = "offline-owner";
const browserStore = createOfflineKeyStore(BROWSER_USER);
let browserStorage: Map<string, string>;
let browserWindow: EventTarget;
let browserOnline: boolean;
let serverIdentity: Awaited<ReturnType<typeof browserIdentity>>;
let serverRows: import("./workspace-keys.ts").OwnWorkspaceKey[];
let serverStatus: number;
let keysStatus: number;
let privateStatus: number;
let privateRows: import("./workspace-keys.ts").OwnWorkspaceKey[];
let provisionStatus: number;
let grantsStatus: number;

async function browserIdentity(
	pair: Awaited<ReturnType<typeof generateIdentityKeyPair>>,
	kekByte = 7,
) {
	const salt = new Uint8Array(16).fill(3);
	return {
		enrolled: true as const,
		publicKey: encodeBytes(pair.publicKey),
		formatVersion: 1,
		passphraseSalt: encodeBytes(salt),
		passphraseWrapped: encodeWrapped(
			await encryptWrapped(
				pair.privateKey,
				new Uint8Array(32).fill(kekByte),
				aad.privateKeyPassphrase(BROWSER_USER),
			),
		),
	};
}

async function browserMount(offlineOnly = false, privateWorkspaces = false) {
	const { browserE2eRuntime } = await import("./runtime.ts");
	props = {
		userId: BROWSER_USER,
		autoLockMinutes: null,
		runtime: browserE2eRuntime,
		offlineOnly,
		privateWorkspaces,
		children: null,
	};
	render();
	await waitForRender(
		"initial identity and key read completed",
		() => value.ready,
	);
}

function browserUnmount() {
	unmount();
	resetHooks();
}

async function browserSetup() {
	await clearDeviceKey();
	browserStorage = new Map<string, string>();
	browserWindow = new EventTarget();
	browserOnline = true;
	serverStatus = 200;
	keysStatus = 200;
	privateStatus = 200;
	privateRows = [];
	provisionStatus = 200;
	grantsStatus = 200;
	vi.stubGlobal("window", browserWindow);
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), { hidden: false }),
	);
	vi.stubGlobal("navigator", {
		get onLine() {
			return browserOnline;
		},
	});
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => browserStorage.get(key) ?? null,
		setItem: (key: string, value: string) => {
			browserStorage.set(key, value);
		},
		removeItem: (key: string) => {
			browserStorage.delete(key);
		},
	});
	const pair = await generateIdentityKeyPair();
	serverIdentity = await browserIdentity(pair);
	const wrap = await sealWdk(
		WDK,
		await importRecipientPublicKey(pair.publicKey),
		{
			workspaceId: "ws_1",
			keyVersion: 1,
			recipientUserId: BROWSER_USER,
			recipientFingerprint: await publicKeyFingerprint(pair.publicKey),
		},
	);
	serverRows = [
		{
			membershipKeyId: "membership-key-1",
			workspaceId: "ws_1",
			keyVersion: 1,
			enc: encodeBytes(wrap.enc),
			ciphertext: encodeBytes(wrap.ciphertext),
			recipientPublicKey: serverIdentity.publicKey,
			commitment: await commitWdk(WDK, "ws_1", 1),
			active: true,
			requestId: "grant-1",
		},
	];
	fixture.browserSignOut
		.mockReset()
		.mockImplementation(async (afterConfirmed?: () => Promise<void>) =>
			afterConfirmed?.(),
		);
	fixture.browserFetcher
		.mockReset()
		.mockImplementation(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				init?.signal?.throwIfAborted();
				if (!browserOnline) throw new TypeError("fetch failed");
				if (input === "/api/e2e/identity")
					return serverStatus === 200
						? Response.json(serverIdentity)
						: new Response(null, { status: serverStatus });
				if (input === "/api/e2e/keys/mine")
					return keysStatus === 200
						? Response.json({ keys: serverRows })
						: new Response(null, { status: keysStatus });
				if (input === "/api/e2e/private-workspaces/keys")
					return privateStatus === 200
						? Response.json(privateRows)
						: new Response(null, { status: privateStatus });
				if (input === "/api/e2e/provision/pending")
					return provisionStatus === 200
						? Response.json({ workspaces: [] })
						: new Response(null, { status: provisionStatus });
				if (input === "/api/e2e/grants/pending")
					return grantsStatus === 200
						? Response.json({ requests: [] })
						: new Response(null, { status: grantsStatus });
				throw new Error(`Unexpected request ${String(input)}`);
			},
		);
	return pair;
}

async function browserUnlock(remember = false) {
	await value.unlock("initial passphrase", remember);
	await settle();
	expect(value.state).toBe("ready");
}

it("browser: cold offline unlock rejects a wrong passphrase and opens only the caller's saved wraps", async () => {
	const pair = await browserSetup();
	await browserMount();
	expect(value.state).toBe("locked");
	await browserUnlock();
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	const raw = browserStorage.get(browserStore.key);
	expect(raw).toBeTruthy();
	expect(raw).not.toContain("initial passphrase");
	expect(raw).not.toContain(encodeBytes(pair.privateKey));
	expect(raw).not.toContain(encodeBytes(WDK));

	browserUnmount();
	browserOnline = false;
	fixture.browserFetcher.mockClear();
	await browserMount();
	expect(value.state).toBe("locked");
	expect(value.offline).toBe(true);
	await expect(value.unlock("wrong passphrase", false)).rejects.toMatchObject({
		reason: "wrong-secret",
	});
	await settle();
	expect(value.state).toBe("locked");
	expect(await value.workspaceKey("ws_1")).toBeNull();

	await browserUnlock();
	expect(value.offlineKeyCount).toBe(1);
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	expect(browserStorage.get(browserStore.key)).toBe(raw);
	expect(fixture.browserFetcher.mock.calls.map(([url]) => url)).toEqual([
		"/api/e2e/identity",
	]);
});

it("browser: the active key can be read without waiting, until the lock", async () => {
	await browserSetup();
	await browserMount();
	expect(value.activeKey("ws_1")).toBeUndefined();
	expect(unlockedKeys()).toBeUndefined();
	await browserUnlock();
	const key = value.activeKey("ws_1");
	expect(key).toEqual({ keyVersion: 1, wdk: WDK });
	expect(value.activeKey("ws_2")).toBeUndefined();
	expect(unlockedKeys()?.userId).toBe(BROWSER_USER);
	expect(unlockedKeys()?.activeKey("ws_1")).toEqual(key);
	expect(unlockedKeys()?.key("ws_1", 1)).toEqual(WDK);
	expect(unlockedKeys()?.key("ws_1", 2)).toBeUndefined();

	const keys = unlockedKeys();
	const generation = keys?.generation();
	expect(generation).toBeDefined();
	value.lockNow();
	// At once, before anything renders.
	expect(keys?.activeKey("ws_1")).toBeUndefined();
	expect(keys?.key("ws_1", 1)).toBeUndefined();
	expect(keys?.generation()).toBeUndefined();
	expect(key?.wdk).toEqual(new Uint8Array(32));
	await settle();
	expect(unlockedKeys()).toBeUndefined();
	await browserUnlock();
	expect(unlockedKeys()?.generation()).not.toBe(generation);
});

it("browser: locks the screen at the deadline, not at the next poll", async () => {
	// The keyring's clock has to move with the timers.
	vi.useFakeTimers({
		now: Date.now(),
		toFake: [
			"Date",
			"setTimeout",
			"clearTimeout",
			"setInterval",
			"clearInterval",
		],
	});
	await browserSetup();
	await browserMount();
	// Between two polls, and a minute more of activity after the unlock.
	await settle(5_000);
	await browserUnlock();
	await settle(60_000);
	browserWindow.dispatchEvent(
		Object.defineProperty(new Event("keydown"), "isTrusted", { value: true }),
	);
	await settle(15 * 60_000 - 1);
	expect(value.state).toBe("ready");
	expect(unlockedKeys()).toBeDefined();
	await settle(1);
	expect(value.state).toBe("locked");
	expect(value.lockedByTimeout).toBe(true);
	expect(unlockedKeys()).toBeUndefined();

	// A shorter time counts from the last activity as well.
	props = { ...props, autoLockMinutes: 60 };
	render();
	await browserUnlock();
	await settle(5_000);
	props = { ...props, autoLockMinutes: 15 };
	render();
	await settle(15 * 60_000 - 5_001);
	expect(value.state).toBe("ready");
	await settle(1);
	expect(value.state).toBe("locked");
	browserUnmount();
});

it("browser: announces a replaced workspace key, and never as a lock", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	const before = unlockedKeys()?.key("ws_1", 1);
	const heard: unknown[] = [];
	const stop = subscribeToUnlockedKeys(() => heard.push(unlockedKeys()));
	// The same number of keys before and after.
	value.cacheWorkspaceKey("ws_1", 1, new Uint8Array(32).fill(5));
	await settle();
	stop();
	expect(heard.length).toBeGreaterThan(0);
	expect(heard).not.toContain(undefined);
	expect(unlockedKeys()?.key("ws_1", 1)).not.toBe(before);
	expect(unlockedKeys()?.key("ws_1", 1)).toEqual(new Uint8Array(32).fill(5));
});

it("browser: reconnect screen can restore the existing remembered key without a network request", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	browserUnmount();
	browserOnline = false;
	fixture.browserFetcher.mockClear();
	await browserMount(true);
	expect(value.state).toBe("ready");
	expect(value.offlineKeyCount).toBe(1);
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
});

it("browser: a stored workspace wrap must pass the same commitment check offline", async () => {
	await browserSetup();
	await browserMount();
	const copy = browserStore.read();
	if (copy.kind !== "saved" || !copy.value.keys?.length)
		throw new Error("Missing valid fixture");
	const substituted = await commitWdk(new Uint8Array(32), "ws_1", 1);
	browserStorage.set(
		browserStore.key,
		JSON.stringify({
			...copy.value,
			keys: copy.value.keys.map((row) => ({ ...row, commitment: substituted })),
		}),
	);
	expect(browserStore.read().kind).toBe("saved");
	browserUnmount();
	browserOnline = false;
	fixture.browserFetcher.mockClear();
	await browserMount(true);
	await browserUnlock();
	expect(await value.workspaceKey("ws_1")).toBeNull();
	expect(value.offlineKeyCount).toBe(0);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
});

it.each([
	"missing",
	"damaged JSON",
	"unknown version",
	"unsupported KDF",
	"damaged wrap",
] as const)("browser: %s cache never becomes an offline enrollment", async (damage) => {
	await browserSetup();
	await browserMount();
	const copy = browserStore.read();
	if (copy.kind !== "saved" || !copy.value.keys?.length)
		throw new Error("Missing valid fixture");
	const raw = {
		"damaged JSON": "{broken",
		"unknown version": JSON.stringify({ ...copy.value, version: 2 }),
		"unsupported KDF": JSON.stringify({
			...copy.value,
			identity: { ...copy.value.identity, formatVersion: 2 },
		}),
		"damaged wrap": JSON.stringify({
			...copy.value,
			keys: copy.value.keys.map((row) => ({ ...row, enc: "broken" })),
		}),
	};
	if (damage === "missing") browserStorage.delete(browserStore.key);
	else browserStorage.set(browserStore.key, raw[damage]);
	expect(browserStore.read().kind).toBe(
		damage === "missing" ? "absent" : "invalid",
	);

	browserUnmount();
	browserOnline = false;
	await browserMount();
	expect(value.state).toBe("unavailable");
	expect(value.identity).toBeNull();
	expect(value.offline).toBe(true);
});

it.each([
	401, 403, 404, 200,
])("browser: authoritative %i/no-identity response wins even when saved keys can open", async (status) => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	expect(browserStore.read().kind).toBe("saved");
	const before = browserStorage.get(browserStore.key);
	browserUnmount();
	serverStatus = status;
	if (status === 200)
		fixture.browserFetcher.mockResolvedValueOnce(
			Response.json({ enrolled: false }),
		);
	await browserMount();
	expect(value.available).toBe(status !== 404);
	expect(value.state).toBe(status === 200 ? "unenrolled" : "unavailable");
	expect(value.offline).toBe(false);
	expect(value.identity).toBeNull();
	expect(browserStorage.get(browserStore.key)).toBe(before);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it.each([
	"rewrapped",
	"replaced",
] as const)("browser: reconnect locks a remembered key when the identity was %s", async (change) => {
	const pair = await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const oldKey = (await value.workspaceKey("ws_1"))?.wdk;
	expect(oldKey).toEqual(WDK);
	const replacement = await browserIdentity(
		change === "rewrapped" ? pair : await generateIdentityKeyPair(),
		11,
	);
	serverIdentity = replacement;
	if (change === "replaced") serverRows = [];
	browserWindow.dispatchEvent(new Event("online"));
	await waitForRender(
		"replacement identity locked the keyring",
		() => value.state === "locked",
	);
	expect(value.state).toBe("locked");
	expect(value.identity).toEqual(replacement);
	expect(oldKey).toEqual(new Uint8Array(32));
	if (change === "replaced")
		await expect(
			loadWrappedPrivateKey(BROWSER_USER, "device-1"),
		).rejects.toMatchObject({ reason: "absent" });
	else
		expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
			32,
		);
	expect(browserStore.read()).toMatchObject({
		kind: "saved",
		value: { identity: replacement },
	});
	await expect(value.unlock("initial passphrase", false)).rejects.toMatchObject(
		{ reason: "wrong-secret" },
	);
	await value.unlock("new passphrase", false);
	await settle();
	expect(value.state).toBe("ready");
	expect((await value.workspaceKey("ws_1"))?.wdk ?? null).toEqual(
		change === "replaced" ? null : WDK,
	);
});

it("browser: reconnect drops a lost workspace in memory and on disk", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	const oldKey = (await value.workspaceKey("ws_1"))?.wdk;
	expect(oldKey).toEqual(WDK);
	serverRows = [];
	browserWindow.dispatchEvent(new Event("online"));
	await waitForRender("lost workspace pruned from the saved copy", () => {
		const snapshot = browserStore.read();
		return snapshot.kind === "saved" && snapshot.value.keys?.length === 0;
	});
	expect(oldKey).toEqual(new Uint8Array(32));
	expect(await value.workspaceKey("ws_1")).toBeNull();
	expect(browserStore.read()).toMatchObject({
		kind: "saved",
		value: { keys: [] },
	});
	browserUnmount();
	browserOnline = false;
	await browserMount(true);
	await browserUnlock();
	expect(value.offlineKeyCount).toBe(0);
});

it("browser: a peer tab's sync drops a lost workspace immediately", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	const oldKey = (await value.workspaceKey("ws_1"))?.wdk;
	expect(oldKey).toEqual(WDK);
	expect(browserStore.write(serverIdentity, [])).toBe(true);
	browserWindow.dispatchEvent(
		Object.assign(new Event("storage"), { key: browserStore.key }),
	);
	expect(oldKey).toEqual(new Uint8Array(32));
	browserOnline = false;
	browserWindow.dispatchEvent(new Event("offline"));
	await settle();
	expect(await value.workspaceKey("ws_1")).toBeNull();
});

it.each([
	401, 403, 404,
])("browser: workspace-key response %i retires the identity and keeps storage", async (status) => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const oldKey = (await value.workspaceKey("ws_1"))?.wdk;
	expect(oldKey).toEqual(WDK);
	const before = browserStorage.get(browserStore.key);
	keysStatus = status;
	await value.refresh();
	await settle();
	expect(value.state).toBe("unavailable");
	expect(value.offline).toBe(false);
	expect(oldKey).toEqual(new Uint8Array(32));
	expect(browserStorage.get(browserStore.key)).toBe(before);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it.each([
	"503",
	"HTML",
] as const)("browser: %s workspace-key reads back off and keep the verified identity unlocked", async (kind) => {
	await browserSetup();
	await browserMount();
	const before = browserStorage.get(browserStore.key);
	keysStatus = 503;
	const defaultResponse = fixture.browserFetcher.getMockImplementation();
	if (kind === "HTML") {
		fixture.browserFetcher.mockImplementation((input, init) =>
			input === "/api/e2e/keys/mine"
				? Promise.resolve(new Response("<html>Proxy</html>"))
				: defaultResponse?.(input, init),
		);
	}
	await value.refresh();
	await settle();
	expect(value.state).toBe("locked");
	expect(value.identity).toEqual(serverIdentity);
	expect(value.workspaceKeysUnavailable).toBe(true);
	await browserUnlock();
	expect(await value.workspaceKey("ws_1")).toBeNull();
	expect(browserStorage.get(browserStore.key)).toBe(before);
	fixture.browserFetcher.mockClear();
	for (const elapsed of [1000, 1000, 1000, 1000, 2000, 1000])
		await settle(elapsed);
	expect(
		fixture.browserFetcher.mock.calls.filter(
			([url]) => url === "/api/e2e/keys/mine",
		),
	).toHaveLength(3);
	if (defaultResponse)
		fixture.browserFetcher.mockImplementation(defaultResponse);
	keysStatus = 200;
	await vi.advanceTimersByTimeAsync(8_000);
	await waitForRender(
		"workspace keys available after retry",
		() => !value.workspaceKeysUnavailable,
	);
	expect(value.state).toBe("ready");
	expect(value.workspaceKeysUnavailable).toBe(false);
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
});

it("browser: a disabled feature does not poll without a saved copy", async () => {
	await browserSetup();
	serverStatus = 404;
	await browserMount();
	expect(value.available).toBe(false);
	expect(value.hasSavedCopy).toBe(false);
	fixture.browserFetcher.mockClear();
	await settle(30_000);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
});

it.each([
	"key-list failure",
	"interrupted identity body",
] as const)("browser: %s still permits offline unlock from a verified identity", async (failure) => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	value.lockNow();
	await settle();
	if (failure === "key-list failure") {
		keysStatus = 503;
		await value.refresh();
		await settle();
		browserOnline = false;
	} else {
		fixture.browserFetcher.mockResolvedValueOnce(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new TypeError("response body interrupted"));
					},
				}),
			),
		);
	}
	await value.refresh();
	await settle();
	expect(value.offline).toBe(true);
	await browserUnlock();
	expect(value.offlineKeyCount).toBe(1);
});

it("browser: unlock opens known keys during provisioning backoff", async () => {
	await browserSetup();
	await browserMount();
	provisionStatus = 503;
	await browserUnlock();
	expect(value.workspaceKeysUnavailable).toBe(true);
	value.lockNow();
	await settle();
	expect(await value.workspaceKey("ws_1")).toBeNull();
	fixture.browserFetcher.mockClear();
	await browserUnlock();
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	expect(value.workspaceKeysUnavailable).toBe(true);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
});

it("browser: a successful key list cannot reset backoff when provisioning still fails", async () => {
	await browserSetup();
	await browserMount();
	provisionStatus = 503;
	await browserUnlock();
	expect(value.workspaceKeysUnavailable).toBe(true);
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	const calls = () =>
		fixture.browserFetcher.mock.calls.filter(
			([url]) => url === "/api/e2e/provision/pending",
		);
	fixture.browserFetcher.mockClear();
	const pending = Promise.withResolvers<Response>();
	fixture.browserFetcher
		.mockResolvedValueOnce(Response.json(serverIdentity))
		.mockResolvedValueOnce(Response.json({ keys: serverRows }))
		.mockReturnValueOnce(pending.promise);
	await vi.advanceTimersByTimeAsync(1_000);
	await waitForRender(
		"provisioning is pending after a successful key list",
		() => calls().length === 1,
	);
	await settle();
	expect(value.workspaceKeysUnavailable).toBe(true);
	pending.resolve(new Response(null, { status: 503 }));
	await settle();
	await settle(1_000);
	expect(calls()).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1_000);
	await waitForRender(
		"second provisioning attempt",
		() => calls().length === 2,
	);
	await settle();
	await settle(3_000);
	expect(calls()).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1_000);
	await waitForRender("third provisioning attempt", () => calls().length === 3);
	await settle();
	provisionStatus = 200;
	await vi.advanceTimersByTimeAsync(8_000);
	await waitForRender(
		"provisioning recovered",
		() => !value.workspaceKeysUnavailable,
	);
});

it.each([
	"reconcile",
	"poll",
] as const)("browser: a grants/pending 401 during %s disables offline eligibility and keeps saved keys", async (phase) => {
	await browserSetup();
	await browserMount();
	if (phase === "poll") await browserUnlock(true);
	const before = browserStorage.get(browserStore.key);
	grantsStatus = 401;
	if (phase === "reconcile") {
		await value.unlock("initial passphrase", false);
		await settle();
	} else {
		await vi.advanceTimersByTimeAsync(15_000);
	}
	await waitForRender(
		"session refusal locks the keyring",
		() => value.state === "unavailable",
	);
	expect(readOfflineAccount(true)?.inactive).toBe(true);
	expect(browserStorage.get(browserStore.key)).toBe(before);
});

it("browser: an identity reply alone does not reset key-list backoff", async () => {
	await browserSetup();
	await browserMount();
	keysStatus = 503;
	await value.refresh();
	await settle();
	const pending = Promise.withResolvers<Response>();
	fixture.browserFetcher
		.mockResolvedValueOnce(Response.json(serverIdentity))
		.mockReturnValueOnce(pending.promise);
	await settle(1_000);
	expect(value.workspaceKeysUnavailable).toBe(true);
	pending.resolve(new Response(null, { status: 503 }));
	await settle();
	fixture.browserFetcher.mockClear();
	await settle(1_000);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
	await settle(1_000);
	expect(fixture.browserFetcher).toHaveBeenCalled();
});

it("browser: enrolled identity recovery cannot publish an unenrolled state while keys are pending", async () => {
	await browserSetup();
	serverStatus = 503;
	await browserMount();
	expect(value.state).toBe("unavailable");
	const keyRead = Promise.withResolvers<Response>();
	fixture.browserFetcher
		.mockResolvedValueOnce(Response.json(serverIdentity))
		.mockReturnValueOnce(keyRead.promise);
	const refresh = value.refresh();
	await settle();
	expect(value.state).toBe("locked");
	expect(value.identity).toEqual(serverIdentity);
	keyRead.resolve(Response.json({ keys: serverRows }));
	await refresh;
});

it.each([
	401, 403, 404,
])("browser: an identity %i disables offline eligibility only for 401", async (status) => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const before = browserStorage.get(browserStore.key);
	serverStatus = status;
	await value.refresh();
	expect(readOfflineAccount(true)?.inactive).toBe(
		status === 401 ? true : undefined,
	);
	expect(browserStorage.get(browserStore.key)).toBe(before);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
	browserUnmount();
	browserOnline = false;
	await browserMount(true);
	expect(value.state).toBe(status === 401 ? "unavailable" : "ready");
});

it("browser: a verified identity re-enables Remember after an identity 401", async () => {
	await browserSetup();
	await browserMount();
	serverStatus = 401;
	await value.refresh();
	expect(readOfflineAccount()).toBeNull();
	serverStatus = 200;
	await value.refresh();
	await settle();
	expect(readOfflineAccount()?.userId).toBe(BROWSER_USER);
	await browserUnlock(true);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it("browser: a transient first identity failure can recover the remembered key", async () => {
	const pair = await browserSetup();
	await storeWrappedPrivateKey(BROWSER_USER, "device-1", pair.privateKey);
	serverStatus = 503;
	await browserMount();
	expect(value.state).toBe("unavailable");
	serverStatus = 200;
	fixture.browserFetcher.mockClear();
	const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
	const slowDecrypt = vi
		.spyOn(crypto.subtle, "decrypt")
		.mockImplementation(async (...args) => {
			await delay(250);
			return decrypt(...args);
		});
	await vi.advanceTimersByTimeAsync(999);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(fixture.browserFetcher.mock.calls[0]?.[0]).toBe("/api/e2e/identity");
	await waitForRender("remembered key restored", () => value.state === "ready");
	expect(slowDecrypt).toHaveBeenCalled();
	expect(value.privateKey()).toEqual(pair.privateKey);
});

it.each([
	"sign-out",
	"forget",
] as const)("browser: %s removes cached and remembered keys", async (action) => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	expect(readOfflineAccount()?.userId).toBe(BROWSER_USER);
	expect(browserStore.read().kind).toBe("saved");
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
	if (action === "forget") await value.forgetDevice?.();
	else await value.signOut();
	expect(browserStore.read().kind).toBe("forgotten");
	await expect(
		loadWrappedPrivateKey(BROWSER_USER, "device-1"),
	).rejects.toMatchObject({ reason: "absent" });
	if (action === "sign-out") {
		expect(readOfflineAccount()).toBeNull();
		expect(fixture.browserSignOut).toHaveBeenCalledOnce();
	} else {
		// A background refresh cannot silently re-enable a forgotten copy.
		await value.refresh();
		expect(browserStore.read().kind).toBe("forgotten");
	}
});

it("browser: refused storage does not prevent online passphrase unlock", async () => {
	await browserSetup();
	vi.stubGlobal("localStorage", {
		getItem() {
			throw new DOMException("denied", "SecurityError");
		},
		removeItem() {
			throw new DOMException("denied", "SecurityError");
		},
	});
	await browserMount();
	expect(value.storageUnavailable).toBe(true);
	await browserUnlock();
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
});

it("browser: a remembered key must match the identity and is kept on mismatch", async () => {
	await browserSetup();
	const other = await generateIdentityKeyPair();
	await storeWrappedPrivateKey(BROWSER_USER, "device-1", other.privateKey);
	await browserMount();
	expect(value.state).toBe("locked");
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it("browser: an unreadable remembered key is kept and unlock asks for the passphrase", async () => {
	const pair = await browserSetup();
	await storeWrappedPrivateKey(
		BROWSER_USER,
		"previous-device-id",
		pair.privateKey,
	);
	await browserMount();
	expect(value.state).toBe("locked");
	await expect(
		loadWrappedPrivateKey(BROWSER_USER, "previous-device-id"),
	).resolves.toEqual(pair.privateKey);
	await browserUnlock();
});

it("browser: both key reads send the expected account", async () => {
	await browserSetup();
	await browserMount();
	for (const path of ["/api/e2e/identity", "/api/e2e/keys/mine"]) {
		const request = fixture.browserFetcher.mock.calls.find(
			([url]) => url === path,
		);
		expect(new Headers(request?.[1]?.headers).get(E2E_ACCOUNT_HEADER)).toBe(
			BROWSER_USER,
		);
	}
});

it("browser: rejects an offline wrap addressed to a different recipient", async () => {
	await browserSetup();
	await browserMount();
	const copy = browserStore.read();
	if (copy.kind !== "saved" || !copy.value.keys?.length)
		throw new Error("Missing fixture wrap");
	const other = await generateIdentityKeyPair();
	copy.value.keys[0].recipientPublicKey = encodeBytes(other.publicKey);
	browserStorage.set(browserStore.key, JSON.stringify(copy.value));
	browserUnmount();
	browserOnline = false;
	await browserMount(true);
	expect(value.state).toBe("unavailable");
	expect(value.identity).toBeNull();
});

it("browser: the tab that rewraps its passphrase saves the new wrap and stays unlocked", async () => {
	const pair = await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const replacement = await browserIdentity(pair, 11);
	if (!value.identity || !value.applyPassphraseRewrap)
		throw new Error("Missing browser identity");
	value.applyPassphraseRewrap(value.identity, {
		passphraseWrapped: replacement.passphraseWrapped,
		passphraseSalt: replacement.passphraseSalt,
	});
	serverIdentity = replacement;
	await settle();
	expect(value.state).toBe("ready");
	expect(value.identity).toEqual(replacement);
	expect(browserStore.read()).toMatchObject({
		kind: "saved",
		value: { identity: replacement },
	});
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
	value.lockNow();
	await settle();
	await expect(value.unlock("initial passphrase", true)).rejects.toMatchObject({
		reason: "wrong-secret",
	});
	await value.unlock("new passphrase", true);
});

it.each([
	"503",
	"HTML",
	"unknown KDF",
] as const)("browser: %s identity responses retain storage and retry without an offline fallback", async (kind) => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const before = browserStorage.get(browserStore.key);
	fixture.browserFetcher.mockResolvedValueOnce(
		kind === "503"
			? new Response(null, { status: 503 })
			: kind === "HTML"
				? new Response("<h1>Proxy</h1>", {
						headers: { "content-type": "text/html" },
					})
				: Response.json({ ...serverIdentity, formatVersion: 999 }),
	);
	await value.refresh();
	await settle();
	expect(value.state).toBe("unavailable");
	expect(browserStorage.get(browserStore.key)).toBe(before);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
	browserOnline = false;
	await value.refresh();
	await settle();
	expect(value.state).toBe("unavailable");
	expect(value.identity).toBeNull();
	browserOnline = true;
	// The retry timer, alone, must recover the identity.
	await vi.advanceTimersByTimeAsync(1_000);
	await waitForRender(
		"identity restored after retry",
		() => value.state === "locked",
	);
	expect(value.identity).toEqual(serverIdentity);
});

it.each([
	"refused",
	"offline after refusal",
] as const)("browser: adopting a rewrapped identity keeps saved workspace wraps when the key read is %s", async (kind) => {
	const pair = await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const cached = browserStore.read();
	if (cached.kind !== "saved" || !cached.value.keys?.length)
		throw new Error("Missing cached workspace wraps");
	serverIdentity = await browserIdentity(pair, 11);
	keysStatus = 503;
	if (kind === "offline after refusal") {
		await value.refresh();
		await settle();
		expect(value.state).toBe("locked");
		expect(value.workspaceKeysUnavailable).toBe(true);
		fixture.browserFetcher
			.mockResolvedValueOnce(Response.json(serverIdentity))
			.mockRejectedValueOnce(new TypeError("fetch failed"));
	}
	await value.adoptPrivateKey(pair.privateKey, true);
	await settle();
	expect(browserStore.read()).toMatchObject({
		kind: "saved",
		value: { identity: serverIdentity, keys: cached.value.keys },
	});
	expect(value.state).toBe("ready");
	expect(value.workspaceKeysUnavailable).toBe(kind === "refused");
	if (kind === "refused") expect(await value.workspaceKey("ws_1")).toBeNull();
	else expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
});

it.each([
	new Response(null, { status: 403 }),
	new Response("<h1>Proxy</h1>", { headers: { "content-type": "text/html" } }),
])("browser: adoption suspends on an unavailable identity (%#)", async (response) => {
	const pair = await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const raw = browserStorage.get(browserStore.key);
	fixture.browserFetcher.mockResolvedValueOnce(response);
	await expect(value.adoptPrivateKey(pair.privateKey, true)).rejects.toThrow();
	await settle();
	expect(value.state).toBe("unavailable");
	expect(browserStorage.get(browserStore.key)).toBe(raw);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it.each([
	"manual",
	"idle",
] as const)("browser: a %s lock survives an error followed by a good refresh", async (reason) => {
	await browserSetup();
	vi.spyOn(Date, "now").mockReturnValue(0);
	await browserMount();
	await browserUnlock(true);
	if (reason === "manual") value.lockNow();
	else {
		vi.mocked(Date.now).mockReturnValue(15 * 60_000);
		browserWindow.dispatchEvent(new Event("pageshow"));
	}
	await settle();
	expect(value.state).toBe("locked");
	serverStatus = 503;
	await value.refresh();
	serverStatus = 200;
	await value.refresh();
	await settle();
	expect(value.state).toBe("locked");
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it("browser: the provider's idle watcher counts trusted input and checks on resume", async () => {
	await browserSetup();
	vi.spyOn(Date, "now").mockReturnValue(0);
	await browserMount();
	await browserUnlock();
	vi.mocked(Date.now).mockReturnValue(14 * 60_000);
	browserWindow.dispatchEvent(
		Object.defineProperty(new Event("keydown"), "isTrusted", { value: true }),
	);
	vi.mocked(Date.now).mockReturnValue(15 * 60_000);
	browserWindow.dispatchEvent(new Event("pageshow"));
	await settle();
	expect(value.state).toBe("ready");
	expect(await value.workspaceKey("ws_1")).not.toBeNull();
	vi.mocked(Date.now).mockReturnValue(29 * 60_000);
	browserWindow.dispatchEvent(new Event("pageshow"));
	await settle();
	expect(value.state).toBe("locked");
	expect(value.lockedByTimeout).toBe(true);
});

it("browser: a peer's Forget closes stale unlocks and refreshes without refilling the cache", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const staleUnlock = value.unlock;
	const currentKey = (await value.workspaceKey("ws_1"))?.wdk;
	await clearDeviceKey();
	browserStore.clear();
	fixture.browserFetcher.mockClear();
	browserWindow.dispatchEvent(
		Object.assign(new Event("storage"), { key: browserStore.key }),
	);
	await expect(staleUnlock("initial passphrase", true)).rejects.toThrow(
		"No current identity",
	);
	await settle();
	expect(currentKey).toEqual(new Uint8Array(32));
	expect(value.state).toBe("locked");
	await expect(staleUnlock("initial passphrase", true)).rejects.toThrow(
		"No current identity",
	);
	expect(fixture.browserFetcher.mock.calls[0]?.[0]).toBe("/api/e2e/identity");
	expect(browserStore.read().kind).toBe("forgotten");
	await expect(
		loadWrappedPrivateKey(BROWSER_USER, "device-1"),
	).rejects.toMatchObject({ reason: "absent" });
});

it("browser: a peer's expired session disables offline unlock without erasing keys", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const raw = browserStorage.get(browserStore.key);
	setOfflineSession(BROWSER_USER, false);
	browserOnline = false;
	browserWindow.dispatchEvent(
		Object.assign(new Event("storage"), { key: OFFLINE_ACCOUNT_KEY }),
	);
	await settle();
	expect(value.state).toBe("unavailable");
	await value.refresh();
	await settle();
	expect(value.identity).toBeNull();
	expect(browserStorage.get(browserStore.key)).toBe(raw);
	expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
		32,
	);
});

it("browser: a public key change cannot refill a forgotten cache", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	await value.forgetDevice?.();
	await settle();
	expect(browserStore.read().kind).toBe("forgotten");
	serverIdentity = await browserIdentity(await generateIdentityKeyPair(), 11);
	await value.refresh();
	await settle();
	expect(value.identity).toEqual(serverIdentity);
	expect(value.state).toBe("locked");
	expect(browserStore.read().kind).toBe("forgotten");
});

it("browser: a failed sign-out locks without deleting either copy", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	const raw = browserStorage.get(browserStore.key);
	fixture.browserSignOut.mockImplementationOnce(async () => {
		expect(browserStorage.get(browserStore.key)).toBe(raw);
		expect(await loadWrappedPrivateKey(BROWSER_USER, "device-1")).toHaveLength(
			32,
		);
		throw new Error("Sign-out failed");
	});
	await expect(value.signOut()).rejects.toThrow("Sign-out failed");
	await settle();
	expect(value.state).toBe("locked");
	expect(browserStorage.get(browserStore.key)).toBe(raw);
	expect(readOfflineAccount()?.userId).toBe(BROWSER_USER);
});

it("browser: unlocking before a failed sign-out refresh returns preserves offline workspace wraps", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	const cached = browserStore.read();
	keysStatus = 503;
	const identityRead = Promise.withResolvers<Response>();
	fixture.browserFetcher.mockReturnValueOnce(identityRead.promise);
	fixture.browserSignOut.mockRejectedValueOnce(new Error("Sign-out failed"));
	await expect(value.signOut()).rejects.toThrow("Sign-out failed");
	await settle();
	await browserUnlock();
	expect(browserStore.read()).toEqual(cached);
	identityRead.resolve(Response.json(serverIdentity));
	await settle();
	expect(value.workspaceKeysUnavailable).toBe(true);
	browserUnmount();
	browserOnline = false;
	await browserMount(true);
	await browserUnlock();
	expect(value.offlineKeyCount).toBe(1);
});

it("browser: confirmed account deletion clears keys even if sign-out fails", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock(true);
	fixture.browserSignOut.mockRejectedValueOnce(
		new Error("Session already gone"),
	);
	await expect(value.signOut({ accountDeleted: true })).rejects.toThrow(
		"Session already gone",
	);
	expect(browserStore.read().kind).toBe("forgotten");
	expect(readOfflineAccount()).toBeNull();
	await expect(
		loadWrappedPrivateKey(BROWSER_USER, "device-1"),
	).rejects.toMatchObject({ reason: "absent" });
});

const PRIVATE_WDK = new Uint8Array(32).fill(42);
const privateId = newPrivateId();

async function privateSetup() {
	const pair = await browserSetup();
	const sealed = await sealWdk(
		PRIVATE_WDK,
		await importRecipientPublicKey(pair.publicKey),
		{
			workspaceId: privateId,
			keyVersion: 1,
			recipientUserId: BROWSER_USER,
			recipientFingerprint: await publicKeyFingerprint(pair.publicKey),
		},
	);
	privateRows = [
		{
			membershipKeyId: "private-key-1",
			workspaceId: privateId,
			keyVersion: 1,
			enc: encodeBytes(sealed.enc),
			ciphertext: encodeBytes(sealed.ciphertext),
			recipientPublicKey: serverIdentity.publicKey,
			commitment: await commitWdk(PRIVATE_WDK, privateId, 1),
			active: true,
			requestId: null,
		},
	];
	return pair;
}
const privateRequests = () =>
	fixture.browserFetcher.mock.calls.filter(
		([url]) => url === "/api/e2e/private-workspaces/keys",
	);
const privateOpen = () => unlockedKeys()?.key(privateId, 1) !== undefined;
const savedPrivate = () => browserStorage.get(browserStore.privateKey);

it("browser: private keys open beside the ordinary ones, and neither refresh drops the other's", async () => {
	await privateSetup();
	await browserMount(false, true);
	await browserUnlock();
	await waitForRender("private key opened", privateOpen);
	expect(value.activeKey(privateId)).toEqual({
		keyVersion: 1,
		wdk: PRIVATE_WDK,
	});
	expect(value.offlineKeyCount).toBe(2);
	expect(
		new Headers(privateRequests()[0]?.[1]?.headers).get(E2E_ACCOUNT_HEADER),
	).toBe(BROWSER_USER);
	// Reading any number of fields asks for nothing.
	const asked = fixture.browserFetcher.mock.calls.length;
	for (let i = 0; i < 50; i++) unlockedKeys()?.key(privateId, 1);
	expect(fixture.browserFetcher).toHaveBeenCalledTimes(asked);

	const key = unlockedKeys()?.key(privateId, 1);
	await value.refreshWorkspaceKeys();
	await settle();
	expect(unlockedKeys()?.key(privateId, 1)).toBe(key);
	// An ordinary list without anything in it, then a private one.
	serverRows = [];
	await value.refreshWorkspaceKeys();
	await settle();
	expect(unlockedKeys()?.key("ws_1", 1)).toBeUndefined();
	expect(unlockedKeys()?.key(privateId, 1)).toBe(key);
	expect(savedPrivate()).toContain(privateId);

	value.cacheWorkspaceKey("ws_1", 1, WDK);
	privateRows = [];
	unlockedKeys()?.privateKeys.retry();
	await waitForRender("private key dropped", () => !privateOpen());
	expect(unlockedKeys()?.key("ws_1", 1)).toEqual(WDK);
});

it("browser: nothing private is asked for until the server offers it", async () => {
	await privateSetup();
	await browserMount();
	await browserUnlock();
	await value.refresh();
	await settle(60_000);
	expect(privateRequests()).toHaveLength(0);
	expect(savedPrivate()).toBeUndefined();

	// The config arrives after the unlock.
	props = { ...props, privateWorkspaces: true };
	render();
	await waitForRender("private key opened", privateOpen);
	expect(privateRequests()).toHaveLength(1);
});

it("browser: saved private keys open after a cold offline start", async () => {
	await privateSetup();
	await browserMount(false, true);
	await browserUnlock();
	await waitForRender("private key opened", privateOpen);
	expect(value.privateOffline).toBe(false);
	expect(savedPrivate()).not.toContain(encodeBytes(PRIVATE_WDK));
	browserUnmount();
	browserOnline = false;
	fixture.browserFetcher.mockClear();
	await browserMount(true);
	expect(value.state).toBe("locked");
	expect(privateOpen()).toBe(false);
	expect(value.privateOffline).toBe(false);
	await browserUnlock();
	await waitForRender("private key opened offline", privateOpen);
	expect(value.offlineKeyCount).toBe(2);
	expect(value.privateOffline).toBe(true);
	expect(fixture.browserFetcher).not.toHaveBeenCalled();
	value.lockNow();
	await settle();
	expect(value.privateOffline).toBe(false);
});

it("browser: ordinary keys alone do not open the private workspaces offline", async () => {
	await browserSetup();
	await browserMount();
	await browserUnlock();
	browserUnmount();
	browserOnline = false;
	await browserMount(true);
	await browserUnlock();
	expect(value.offlineKeyCount).toBe(1);
	expect(value.privateOffline).toBe(false);
});

it.each([
	401, 403,
])("browser: a %i after an offline unlock ends the offline private workspaces", async (status) => {
	await privateSetup();
	await browserMount(false, true);
	await browserUnlock();
	await waitForRender("private key opened", privateOpen);
	browserUnmount();
	browserOnline = false;
	await browserMount(false, true);
	await browserUnlock();
	await waitForRender("private key opened offline", privateOpen);
	expect(value.privateOffline).toBe(true);
	const saved = savedPrivate();
	browserOnline = true;
	serverStatus = status;
	await value.refresh();
	await settle();
	expect(value.privateOffline).toBe(false);
	expect(savedPrivate()).toBe(saved);
});

it.each([
	401, 403, 404, 503,
])("browser: a private %i keeps the account open and its copy, and is asked again", async (status) => {
	await privateSetup();
	await browserMount(false, true);
	const before = savedPrivate();
	expect(before).toBeDefined();
	privateStatus = status;
	await value.refresh();
	await browserUnlock();
	expect((await value.workspaceKey("ws_1"))?.wdk).toEqual(WDK);
	await waitForRender(
		"failure reported",
		() => unlockedKeys()?.privateKeys.status(privateId) === "unavailable",
	);
	expect(savedPrivate()).toBe(before);

	privateStatus = 200;
	await vi.advanceTimersByTimeAsync(30_000);
	await waitForRender(
		"private keys fetched by the retry",
		() => unlockedKeys()?.privateKeys.status(privateId) === "settled",
	);
	expect(privateOpen()).toBe(true);
});

it.each([
	401, 403, 404, 503, 200,
])("browser: an identity %i without a new key keeps the saved private keys", async (status) => {
	await privateSetup();
	await browserMount(false, true);
	const before = savedPrivate();
	expect(before).toBeDefined();
	serverStatus = status;
	if (status === 200)
		fixture.browserFetcher.mockResolvedValueOnce(
			Response.json({ enrolled: false }),
		);
	await value.refresh();
	await settle();
	expect(savedPrivate()).toBe(before);
});

it("browser: a replaced identity removes the saved private keys", async () => {
	await privateSetup();
	await browserMount(false, true);
	expect(savedPrivate()).toBeDefined();
	// Also when the ordinary copy is no longer there to compare with.
	browserUnmount();
	browserStorage.delete(browserStore.key);
	serverIdentity = await browserIdentity(await generateIdentityKeyPair(), 11);
	privateStatus = 503;
	await browserMount(false, true);
	expect(value.identity).toEqual(serverIdentity);
	expect(savedPrivate()).toBeUndefined();
});

it.each([
	"sign-out",
	"failed sign-out",
	"account deletion",
	"forget",
] as const)("browser: what %s does to the saved private keys", async (action) => {
	await privateSetup();
	await browserMount(false, true);
	await browserUnlock();
	await waitForRender("private key opened", privateOpen);
	const before = savedPrivate();
	if (action === "sign-out") await value.signOut();
	else if (action === "account deletion")
		await value.signOut({ accountDeleted: true });
	else if (action === "forget") await value.forgetDevice?.();
	else if (action === "failed sign-out") {
		fixture.browserSignOut.mockRejectedValueOnce(new Error("no"));
		await expect(value.signOut()).rejects.toThrow("no");
	}
	await settle();
	expect(privateOpen()).toBe(false);
	expect(savedPrivate()).toBe(
		action === "failed sign-out" ? before : undefined,
	);
	if (action !== "forget") return;
	// The next unlock online saves them again.
	await browserUnlock();
	await waitForRender("private key opened", privateOpen);
	expect(savedPrivate()).toBe(before);
});

it("browser: a new private list from another tab is taken over", async () => {
	await privateSetup();
	const rows = privateRows;
	privateRows = [];
	await browserMount(false, true);
	await browserUnlock();
	expect(privateOpen()).toBe(false);
	browserStore.writePrivate(serverIdentity.publicKey, rows);
	browserWindow.dispatchEvent(
		Object.assign(new Event("storage"), { key: browserStore.privateKey }),
	);
	await waitForRender("private key opened", privateOpen);
});

it("browser: a private grant that does not open is reported, and only asked for again on request", async () => {
	await privateSetup();
	const good = privateRows;
	// Sealed for one workspace and named for another.
	const other = newPrivateId();
	privateRows = privateRows.map((row) => ({ ...row, workspaceId: other }));
	await browserMount(false, true);
	await browserUnlock();
	const status = (id: string) => unlockedKeys()?.privateKeys.status(id);
	await waitForRender("grant refused", () => status(other) === "unverified");
	expect(status(newPrivateId())).toBe("settled");
	const asked = privateRequests().length;
	await settle(120_000);
	unlockedKeys()?.privateKeys.want([other]);
	await settle();
	expect(privateRequests()).toHaveLength(asked);

	privateRows = good;
	unlockedKeys()?.privateKeys.retry();
	await waitForRender("private key opened", privateOpen);
	expect(privateRequests()).toHaveLength(asked + 1);
});
