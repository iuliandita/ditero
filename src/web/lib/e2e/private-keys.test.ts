import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	generateIdentityKeyPair,
	importRecipientPublicKey,
	publicKeyFingerprint,
	sealWdk,
} from "../../../domain/e2e/hpke.ts";
import { commitWdk } from "../../../domain/e2e/wdk-commitment.ts";
import { encodeBytes } from "../../../domain/e2e/wire.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import { ConnectionRequiredError } from "../connection-required.ts";
import { createKeyring, type EnrolledIdentity } from "./keyring.ts";
import { createOfflineKeyStore } from "./offline-store.ts";
import { createPrivateKeys } from "./private-keys.ts";
import type { OwnWorkspaceKey } from "./workspace-keys.ts";

const USER = "owner";
const [w1, w2] = [newPrivateId(), newPrivateId()];
const wdkOf = (fill: number) => new Uint8Array(32).fill(fill);
const pair = await generateIdentityKeyPair();
const other = await generateIdentityKeyPair();

async function wrap(
	workspaceId: string,
	fill: number,
	over: {
		to?: typeof pair;
		userId?: string;
		keyVersion?: number;
		sealedFor?: string;
		commitment?: string;
	} = {},
): Promise<OwnWorkspaceKey> {
	const to = over.to ?? pair;
	const sealed = await sealWdk(
		wdkOf(fill),
		await importRecipientPublicKey(to.publicKey),
		{
			workspaceId: over.sealedFor ?? workspaceId,
			keyVersion: over.keyVersion ?? 1,
			recipientUserId: over.userId ?? USER,
			recipientFingerprint: await publicKeyFingerprint(to.publicKey),
		},
	);
	return {
		membershipKeyId: `mk-${workspaceId}`,
		workspaceId,
		keyVersion: 1,
		enc: encodeBytes(sealed.enc),
		ciphertext: encodeBytes(sealed.ciphertext),
		recipientPublicKey: encodeBytes(to.publicKey),
		commitment:
			over.commitment ?? (await commitWdk(wdkOf(fill), workspaceId, 1)),
		active: true,
		requestId: null,
	};
}

let entries: Map<string, string>;
beforeEach(() => {
	entries = new Map();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
		removeItem: (key: string) => entries.delete(key),
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function open({ unlocked = true, offered = true } = {}) {
	const keyring = createKeyring({
		now: () => 0,
		maxAgeMs: Number.POSITIVE_INFINITY,
		clearDeviceStore: async () => {},
	});
	keyring.discover({ userId: USER } as EnrolledIdentity);
	const fetcher = vi.fn<
		(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
	>(async () => Response.json([]));
	const store = createOfflineKeyStore(USER);
	const now = {
		publicKey: encodeBytes(pair.publicKey) as string | undefined,
		offline: false,
	};
	const keys = createPrivateKeys({
		userId: USER,
		keyring,
		fetcher,
		store,
		publicKey: () => now.publicKey,
		offline: () => now.offline,
		onChange: () => {},
		onStorageError: () => {},
	});
	const unlock = () => {
		keyring.adopt(pair.privateKey);
		keys.unlocked();
	};
	if (unlocked) keyring.adopt(pair.privateKey);
	now.publicKey = undefined;
	keys.offer(offered);
	now.publicKey = encodeBytes(pair.publicKey);
	return { keyring, fetcher, store, now, keys, unlock };
}
const saved = () => createOfflineKeyStore(USER).readPrivate(publicKey);
const publicKey = encodeBytes(pair.publicKey);

it("opens the caller's keys with one request and saves only the wraps", async () => {
	const { keys, keyring, fetcher } = open();
	const rows = [await wrap(w1, 1), await wrap(w2, 2)];
	fetcher.mockResolvedValueOnce(Response.json(rows));
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
	expect(keyring.wdkFor(w2, 1)).toEqual(wdkOf(2));
	expect(keys.status()).toBe("settled");
	expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
		"/api/e2e/private-workspaces/keys",
	]);
	expect(saved()).toEqual(rows);
	const stored = JSON.stringify([...entries]);
	expect(stored).not.toContain(encodeBytes(wdkOf(1)));
	expect(stored).not.toContain(encodeBytes(pair.privateKey));
});

it.each([
	["recipient", () => wrap(w1, 1, { to: other })],
	["account in the context", () => wrap(w1, 1, { userId: "someone" })],
	["workspace in the context", () => wrap(w1, 1, { sealedFor: w2 })],
	["version in the context", () => wrap(w1, 1, { keyVersion: 2 })],
	[
		"commitment",
		async () => wrap(w1, 1, { commitment: await commitWdk(wdkOf(9), w1, 1) }),
	],
	["encoding", async () => ({ ...(await wrap(w1, 1)), enc: "broken" })],
])("refuses a grant with a wrong %s and opens the good one beside it", async (_, bad) => {
	const { keys, keyring, fetcher } = open();
	fetcher.mockResolvedValueOnce(
		Response.json([await bad(), await wrap(w2, 2)]),
	);
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(keyring.wdkFor(w2, 1)).toEqual(wdkOf(2));
	expect(keys.opened().map((row) => row.workspaceId)).toEqual([w2]);
	// Not the same as having no key, and not asked for again by itself.
	expect(keys.statusOf(w1)).toBe("unverified");
	expect(keys.statusOf(newPrivateId())).toBe("settled");
	expect(keys.status()).toBe("settled");
	keys.want([w1]);
	expect(fetcher).toHaveBeenCalledOnce();

	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load(true);
	expect(keys.statusOf(w1)).toBe("settled");
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
});

// Right in form and for this identity, so only opening it tells.
const broken = async () =>
	wrap(w1, 9, { commitment: await commitWdk(wdkOf(8), w1, 1) });

it("keeps an open key and its saved wrap when the replacement does not open", async () => {
	const { keys, keyring, fetcher } = open();
	const good = await wrap(w1, 1);
	fetcher.mockResolvedValueOnce(Response.json([good]));
	await keys.load();
	const live = keyring.wdkFor(w1, 1);
	fetcher.mockResolvedValueOnce(
		Response.json([{ ...(await broken()), active: false }]),
	);
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toBe(live);
	expect(live).toEqual(wdkOf(1));
	// What the server says about the version itself still counts.
	expect(saved()).toEqual([{ ...good, active: false }]);

	// A replacement that opens takes the place, and a removed key goes.
	const next = await wrap(w1, 3);
	fetcher.mockResolvedValueOnce(Response.json([next]));
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(3));
	expect(saved()).toEqual([next]);
	fetcher.mockResolvedValueOnce(Response.json([]));
	await keys.load();
	expect(saved()).toEqual([]);
});

it.each([
	["does not open", broken, 1],
	["opens", () => wrap(w1, 3), 3],
] as const)("decides at the unlock about a replacement that %s", async (_, replacement, fill) => {
	const first = open();
	const good = await wrap(w1, 1);
	first.fetcher.mockResolvedValueOnce(Response.json([good]));
	await first.keys.load();

	const candidate = await replacement();
	const locked = open({ unlocked: false });
	locked.fetcher.mockResolvedValueOnce(Response.json([candidate]));
	await locked.keys.load();
	expect(saved()).toEqual([candidate, good]);

	// Also on a later page that has nothing but the saved copy.
	const { keys, keyring, now, unlock } = open({ unlocked: false });
	now.offline = true;
	await keys.load();
	for (const page of [locked, { keys, keyring, unlock }]) {
		page.unlock();
		await vi.waitFor(() => expect(page.keys.opened()).toHaveLength(1));
		expect(page.keyring.wdkFor(w1, 1)).toEqual(wdkOf(fill));
	}
	expect(saved()).toEqual([fill === 1 ? good : candidate]);
});

it.each([
	["with its storage event", true],
	["before its storage event", false],
])("asks again when another tab saved a list during the request, %s", async (_, event) => {
	const { keys, keyring, fetcher, store } = open();
	const older = Promise.withResolvers<Response>();
	const both = [await wrap(w1, 1), await wrap(w2, 2)];
	fetcher
		.mockReturnValueOnce(older.promise)
		.mockResolvedValueOnce(Response.json(both));
	const loading = keys.load();
	store.writePrivate(publicKey, both);
	const written = vi.spyOn(localStorage, "setItem");
	if (event) {
		keys.adoptSaved();
		expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	}
	older.resolve(Response.json([both[0]]));
	await loading;
	await vi.waitFor(() => expect(keys.opened()).toHaveLength(2));
	expect(keyring.wdkFor(w2, 1)).toEqual(wdkOf(2));
	expect(saved()).toEqual(both);
	expect(fetcher).toHaveBeenCalledTimes(2);
	// The same list is not written back, so the other tab is left alone.
	expect(written).not.toHaveBeenCalled();
});

it("comes to rest when two tabs read different answers at once", async () => {
	const tabs = [open(), open()];
	const rows = [await wrap(w1, 1), await wrap(w2, 2)];
	for (const [index, { fetcher }] of tabs.entries())
		fetcher.mockImplementation(async () => Response.json([rows[index]]));
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => entries.get(key) ?? null,
		removeItem: (key: string) => entries.delete(key),
		setItem(key: string, value: string) {
			if (entries.get(key) === value) return;
			entries.set(key, value);
			for (const { keys } of tabs) setTimeout(() => keys.adoptSaved());
		},
	});
	await Promise.all(tabs.map(({ keys }) => keys.load()));
	await new Promise((resolve) => setTimeout(resolve, 100));
	const asked = tabs.map(({ fetcher }) => fetcher.mock.calls.length);
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(tabs.map(({ fetcher }) => fetcher.mock.calls.length)).toEqual(asked);
	expect(Math.max(...asked)).toBeLessThanOrEqual(3);
	expect(tabs[0]?.keys.opened()).toEqual(tabs[1]?.keys.opened());
});

it("keeps the saved wrap of a key that the new list only names", async () => {
	const { keys, fetcher } = open();
	const good = await wrap(w1, 1);
	fetcher.mockResolvedValueOnce(Response.json([good]));
	await keys.load();
	fetcher.mockResolvedValueOnce(
		Response.json([await wrap(w1, 1, { to: other })]),
	);
	await keys.load();
	expect(saved()).toEqual([good]);
});

const failures: [string, () => Promise<Response>][] = [
	...[401, 403, 404, 500, 503].map(
		(status): [string, () => Promise<Response>] => [
			`a ${status}`,
			async () => new Response(null, { status }),
		],
	),
	["HTML", async () => new Response("<html>Proxy</html>")],
	["a wrong shape", async () => Response.json({ keys: [] })],
	[
		"an ordinary workspace in the list",
		async () => Response.json([{ ...(await wrap(w1, 1)), workspaceId: "ws" }]),
	],
	[
		"a lost connection",
		async () => {
			throw new ConnectionRequiredError("offline");
		},
	],
];
it.each(
	failures,
)("keeps the saved wraps after %s, and says the key was not fetched", async (name, fail) => {
	const first = open();
	first.fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await first.keys.load();
	const before = new Map(entries);

	// The next page starts with nothing but the saved copy.
	const { keys, keyring, fetcher } = open();
	fetcher.mockImplementationOnce(fail);
	await keys.load();
	expect(entries).toEqual(before);
	expect(keys.status()).toBe("unavailable");
	// A refusal closes the text. An outage does not.
	const refused = /40[134]/.test(name);
	expect(keyring.wdkFor(w1, 1)).toEqual(refused ? undefined : wdkOf(1));

	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load(true);
	expect(keys.status()).toBe("settled");
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
});

it("closes an open key when the server refuses, and only then", async () => {
	const { keys, keyring, fetcher } = open();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load();
	fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
	fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
	await keys.load();
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(keys.opened()).toEqual([]);
});

it("does not bring back a key that the server removed while locked", async () => {
	const { keys, keyring, fetcher, unlock } = open();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load();
	keyring.lockNow();
	await keys.load();
	expect(saved()).toEqual([]);
	// Opens nothing, so only the removed key could stand in for it.
	const broken = await wrap(w1, 2, { sealedFor: w2 });
	fetcher.mockResolvedValueOnce(Response.json([broken]));
	await keys.load();
	unlock();
	await vi.waitFor(() => expect(keys.status()).toBe("settled"));
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(saved()).toEqual([broken]);
});

it("replaces the saved wraps with a valid empty list", async () => {
	const { keys, keyring, fetcher } = open();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load();
	await keys.load();
	expect(saved()).toEqual([]);
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(keys.status()).toBe("settled");
});

it("gives up on a request that never answers", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const { keys, fetcher } = open();
	fetcher.mockImplementationOnce(
		(_, init) =>
			new Promise((_, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			}),
	);
	const loading = keys.load();
	expect(keys.status()).toBe("pending");
	await vi.advanceTimersByTimeAsync(20_000);
	await loading;
	expect(keys.status()).toBe("unavailable");
});

it("asks for nothing while the server does not offer private workspaces", async () => {
	const { keys, fetcher, unlock } = open({ offered: false, unlocked: false });
	await keys.load();
	unlock();
	await keys.load(true);
	keys.want([w1]);
	expect(fetcher).not.toHaveBeenCalled();
});

it("opens nothing for a lock during the request, and all of it after the next unlock", async () => {
	const { keys, keyring, fetcher, unlock } = open();
	const answer = Promise.withResolvers<Response>();
	fetcher.mockReturnValueOnce(answer.promise);
	const loading = keys.load();
	keyring.lockNow();
	answer.resolve(Response.json([await wrap(w1, 1)]));
	await loading;
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(keys.opened()).toEqual([]);
	// What was sealed for this account is kept, so it also opens offline.
	expect(saved()).toHaveLength(1);

	unlock();
	// Not yet open is not the same as missing.
	expect(keys.status()).toBe("pending");
	await vi.waitFor(() => expect(keys.status()).toBe("settled"));
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
	expect(fetcher).toHaveBeenCalledOnce();
});

it("does not open a key for a lock and unlock in the middle of opening it", async () => {
	const { keys, keyring, fetcher } = open();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	const put = vi.spyOn(keyring, "putWdk");
	const importKey = crypto.subtle.importKey.bind(crypto.subtle);
	const spy = vi
		.spyOn(crypto.subtle, "importKey")
		.mockImplementationOnce((...args: unknown[]) => {
			keyring.lockNow();
			keyring.adopt(pair.privateKey);
			return Reflect.apply(importKey, crypto.subtle, args);
		});
	await keys.load();
	spy.mockRestore();
	expect(put).not.toHaveBeenCalled();
	expect(keys.status()).toBe("pending");
});

it.each([
	["another identity", encodeBytes(other.publicKey)],
	["no account", undefined],
])("neither opens nor saves an answer that arrives for %s", async (_, next) => {
	const { keys, keyring, fetcher, now } = open();
	const answer = Promise.withResolvers<Response>();
	fetcher.mockReturnValueOnce(answer.promise);
	const loading = keys.load();
	now.publicKey = next;
	answer.resolve(Response.json([await wrap(w1, 1)]));
	await loading;
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(entries.size).toBe(0);
});

it("aborts its request with the identity", async () => {
	const { keys, fetcher } = open();
	const answer = Promise.withResolvers<Response>();
	fetcher.mockReturnValueOnce(answer.promise);
	const loading = keys.load();
	keys.retire();
	expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	answer.resolve(Response.json([await wrap(w1, 1)]));
	await loading;
	expect(entries.size).toBe(0);
});

it("opens the saved wraps offline, without a request or the server's offer", async () => {
	const first = open();
	first.fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await first.keys.load();

	const { keys, keyring, fetcher, now, unlock } = open({
		offered: false,
		unlocked: false,
	});
	now.offline = true;
	await keys.load();
	unlock();
	await vi.waitFor(() => expect(keys.opened()).toHaveLength(1));
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
	// The list may be older than the workspace that misses its key.
	expect(keys.status()).toBe("unavailable");
	expect(fetcher).not.toHaveBeenCalled();
});

it("counts a key as open only once the current unlock has opened it", async () => {
	const { keys, keyring, fetcher, unlock } = open();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	await keys.load();
	expect(keys.openCount()).toBe(1);
	keyring.lockNow();
	expect(keys.openCount()).toBe(0);
	unlock();
	expect(keyring.wdkFor(w1, 1)).toBeUndefined();
	expect(keys.openCount()).toBe(0);
	await vi.waitFor(() => expect(keys.openCount()).toBe(1));
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
});

it("asks once more for a workspace that is newer than the answer, and only once", async () => {
	const { keys, keyring, fetcher } = open();
	await keys.load();
	fetcher.mockResolvedValueOnce(Response.json([await wrap(w1, 1)]));
	keys.want([w1, w2]);
	expect(keys.status()).toBe("pending");
	await vi.waitFor(() => expect(keys.status()).toBe("settled"));
	expect(keyring.wdkFor(w1, 1)).toEqual(wdkOf(1));
	keys.want([w1, w2]);
	expect(fetcher).toHaveBeenCalledTimes(2);
});
