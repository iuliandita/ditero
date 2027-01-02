import { afterEach, expect, it, vi } from "vitest";
import { encodeBytes, encodeWrapped } from "../../../domain/e2e/wire.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import {
	createOfflineKeyStore,
	readOfflineAccount,
	recordOfflineAccount,
	setOfflineSession,
} from "./offline-store.ts";

function browserStorage() {
	const entries = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
		removeItem: (key: string) => entries.delete(key),
	});
	return entries;
}

afterEach(() => vi.unstubAllGlobals());

it("an old tab cannot take over the current account's offline record", () => {
	browserStorage();
	recordOfflineAccount("current", 60);
	recordOfflineAccount("previous", 15);
	expect(readOfflineAccount()).toEqual({
		userId: "current",
		autoLockMinutes: 60,
	});
});

it("a background key refresh cannot restore offline eligibility after session expiry", () => {
	browserStorage();
	recordOfflineAccount("owner", 60);
	setOfflineSession("owner", false);
	recordOfflineAccount("owner", 15);
	expect(readOfflineAccount()).toBeNull();
	expect(readOfflineAccount(true)?.userId).toBe("owner");
	setOfflineSession("owner", true);
	expect(readOfflineAccount()).toEqual({
		userId: "owner",
		autoLockMinutes: 60,
	});
});

const publicKey = encodeBytes(new Uint8Array(32).fill(1));
const row = (workspaceId: string) => ({
	membershipKeyId: "mk",
	workspaceId,
	keyVersion: 1,
	enc: encodeBytes(new Uint8Array(32)),
	ciphertext: encodeBytes(new Uint8Array(48)),
	recipientPublicKey: publicKey,
	commitment: `1.${"0".repeat(64)}`,
	active: true,
	requestId: null,
});
const identity = {
	enrolled: true as const,
	publicKey,
	formatVersion: 1,
	passphraseWrapped: "",
	passphraseSalt: "",
};

it("saves private keys apart from the ordinary ones, per account and identity", () => {
	const entries = browserStorage();
	const store = createOfflineKeyStore("owner");
	const mine = row(newPrivateId());
	store.writePrivate(publicKey, [mine]);
	// What a refresh of the ordinary keys does, also in an older app version.
	store.write(identity, [row("ws")]);
	store.write(identity, []);
	expect(store.readPrivate(publicKey)).toEqual([mine]);
	expect(entries.get(store.key)).not.toContain(mine.workspaceId);

	expect(createOfflineKeyStore("other").readPrivate(publicKey)).toBeNull();
	const replaced = encodeBytes(new Uint8Array(32).fill(2));
	expect(store.readPrivate(replaced)).toBeNull();
	store.dropOtherPrivate(publicKey);
	expect(store.readPrivate(publicKey)).toEqual([mine]);
	store.dropOtherPrivate(replaced);
	expect(entries.has(store.privateKey)).toBe(false);
});

it("leaves out a damaged or ordinary row without losing the others", () => {
	const entries = browserStorage();
	const store = createOfflineKeyStore("owner");
	const mine = row(newPrivateId());
	const keys = [
		{ ...row(newPrivateId()), enc: "broken" },
		row("ws"),
		null,
		mine,
	];
	entries.set(
		store.privateKey,
		JSON.stringify({ version: 1, publicKey, keys }),
	);
	expect(store.readPrivate(publicKey)).toEqual([mine]);
	entries.set(store.privateKey, "{broken");
	expect(store.readPrivate(publicKey)).toBeNull();
});

it("forgets the private keys with the device, whichever version forgot it", () => {
	const entries = browserStorage();
	const store = createOfflineKeyStore("owner");
	store.writePrivate(publicKey, [row(newPrivateId())]);
	store.clear();
	expect(entries.has(store.privateKey)).toBe(false);
	// A refresh in the background does not bring them back.
	store.writePrivate(publicKey, [row(newPrivateId())]);
	expect(entries.has(store.privateKey)).toBe(false);

	entries.delete(store.key);
	store.writePrivate(publicKey, [row(newPrivateId())]);
	// An older version knows only its own entry.
	entries.set(store.key, "null");
	expect(store.readPrivate(publicKey)).toBeNull();
	expect(entries.has(store.privateKey)).toBe(false);
});

it("lets only the current identity save private keys", () => {
	const entries = browserStorage();
	const store = createOfflineKeyStore("owner");
	const [oldKey, newKey] = [3, 4].map((fill) =>
		encodeBytes(new Uint8Array(32).fill(fill)),
	) as [string, string];
	const rowFor = (recipientPublicKey: string) => ({
		...row(newPrivateId()),
		recipientPublicKey,
	});
	const saved = () => store.readPrivate(newKey);
	const identityOf = (key: string) => ({
		...identity,
		publicKey: key,
		passphraseWrapped: encodeWrapped({
			version: 1,
			nonce: new Uint8Array(12),
			ciphertext: new Uint8Array(48),
		}),
		passphraseSalt: encodeBytes(new Uint8Array(16)),
	});
	const [mine, next] = [rowFor(newKey), rowFor(newKey)];
	store.write(identityOf(oldKey), null);
	store.writePrivate(oldKey, [rowFor(oldKey)]);

	// Another tab changes the identity. This one still writes for the old one,
	// before and after the new list is there.
	store.dropOtherPrivate(newKey);
	store.write(identityOf(newKey), null);
	store.writePrivate(oldKey, [rowFor(oldKey)]);
	expect(entries.has(store.privateKey)).toBe(false);
	store.writePrivate(newKey, [mine]);
	store.writePrivate(oldKey, [rowFor(oldKey)]);
	expect(saved()).toEqual([mine]);

	// Without an ordinary copy the saved list itself says whose it is.
	entries.delete(store.key);
	store.writePrivate(oldKey, [rowFor(oldKey)]);
	expect(saved()).toEqual([mine]);

	// An entry left behind by the old identity does not block the new one.
	entries.delete(store.privateKey);
	store.writePrivate(oldKey, [rowFor(oldKey)]);
	store.write(identityOf(newKey), null);
	store.writePrivate(newKey, [next]);
	expect(saved()).toEqual([next]);
});
