import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { aad, encryptWrapped } from "../../../domain/e2e/envelope.ts";
import { encodeBytes, encodeWrapped } from "../../../domain/e2e/wire.ts";
import {
	clearDeviceKey,
	createDeviceStore,
	DeviceStoreError,
	loadWrappedPrivateKey,
	readDeviceKeyForTest,
	storeWrappedPrivateKey,
} from "./device-store.ts";
import { createKeyring } from "./keyring.ts";
import { createSession, type IdentityResponse } from "./session.ts";

// The wrapping key cannot be exported, but the private-key round trip below
// is available to any same-origin code. Persistence does not isolate secrets
// from an attacker executing in the origin.
const secret = () => crypto.getRandomValues(new Uint8Array(32));

beforeEach(async () => {
	await clearDeviceKey();
});

describe("device-store", () => {
	it("a late browser sign-out leaves the new account's remembered key in place", async () => {
		const previous = createDeviceStore(undefined, "previous");
		const next = createDeviceStore(undefined, "next");
		const nextKey = secret();
		await previous.storeWrappedPrivateKey("previous", "device", secret());
		await next.storeWrappedPrivateKey("next", "device", nextKey);
		await previous.clearDeviceKey();
		expect(await next.loadWrappedPrivateKey("next", "device")).toEqual(nextKey);
		await expect(
			previous.loadWrappedPrivateKey("previous", "device"),
		).rejects.toMatchObject({ reason: "absent" });
	});

	it("checks the write fence after encrypting a remembered key", async () => {
		const next = createDeviceStore(undefined, "next");
		let current = true;
		const saving = next.storeWrappedPrivateKey(
			"next",
			"device",
			secret(),
			() => current,
		);
		current = false;
		await saving;
		await expect(
			next.loadWrappedPrivateKey("next", "device"),
		).rejects.toMatchObject({ reason: "absent" });
	});

	it("isolates remembered keys across scopes with the same identity and device", async () => {
		for (const scope of ["", " ", "\t"]) {
			expect(() => createDeviceStore(scope)).toThrow(
				"storage scope must be nonempty",
			);
		}
		const scopes = ["https://first.example/u_1", "https://second.example/u_1"];
		const stores = scopes.map((scope) => createDeviceStore(scope));
		const keys = [secret(), secret()];
		try {
			for (const [index, store] of stores.entries()) {
				await store.storeWrappedPrivateKey("u_1", "d_1", keys[index]);
				expect((await store.readDeviceKeyForTest()).extractable).toBe(false);
			}
			for (const [index, scope] of scopes.entries()) {
				expect(
					await createDeviceStore(scope).loadWrappedPrivateKey("u_1", "d_1"),
				).toEqual(keys[index]);
			}
			await expect(loadWrappedPrivateKey("u_1", "d_1")).rejects.toMatchObject({
				reason: "absent",
			});
		} finally {
			await Promise.all(stores.map((store) => store.clearDeviceKey()));
		}
	});

	it("scoped session logout clears only its own remembered key", async () => {
		const first = createDeviceStore("https://first.example/logout/u_1");
		const second = createDeviceStore("https://second.example/logout/u_1");
		const browserKey = secret();
		const firstKey = secret();
		const secondKey = secret();
		const kek = secret();
		const identity: IdentityResponse = {
			enrolled: true,
			publicKey: encodeBytes(secret()),
			formatVersion: 1,
			passphraseWrapped: encodeWrapped(
				await encryptWrapped(firstKey, kek, aad.privateKeyPassphrase("u_1")),
			),
			passphraseSalt: encodeBytes(new Uint8Array(16)),
		};
		const keyring = createKeyring({
			now: () => 0,
			maxAgeMs: 60_000,
			clearDeviceStore: first.clearDeviceKey,
		});
		const session = createSession(keyring, () => "d_1", first);
		try {
			await storeWrappedPrivateKey("u_1", "d_1", browserKey);
			await second.storeWrappedPrivateKey("u_1", "d_1", secondKey);
			await session.enrolled("u_1", identity, firstKey, true);
			keyring.lockNow();
			await session.adoptIdentity("u_1", identity);
			expect(session.state()).toBe("ready");
			expect(keyring.privateKey()).toEqual(firstKey);
			await session.signOut();
			expect(session.state()).toBe("unenrolled");
			await expect(
				first.loadWrappedPrivateKey("u_1", "d_1"),
			).rejects.toMatchObject({ reason: "absent" });
			expect(await second.loadWrappedPrivateKey("u_1", "d_1")).toEqual(
				secondKey,
			);
			expect(await loadWrappedPrivateKey("u_1", "d_1")).toEqual(browserKey);
		} finally {
			await Promise.all([first.clearDeviceKey(), second.clearDeviceKey()]);
		}
	});

	it("creates a non-extractable device key", async () => {
		await storeWrappedPrivateKey("u_1", "d_1", secret());
		const key = await readDeviceKeyForTest();
		expect(key.extractable).toBe(false);
		await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
	});

	it("round-trips the private key", async () => {
		const sk = secret();
		await storeWrappedPrivateKey("u_1", "d_1", sk);
		expect(await loadWrappedPrivateKey("u_1", "d_1")).toEqual(sk);
	});

	// Both id guards are cryptographic, not a lookup miss: the ids are bound as
	// AES-GCM additional data, so a mismatch fails to authenticate rather than
	// returning nothing. A keyed lookup would be bypassable by writing the key
	// the attacker wants; the AAD is not.
	it("refuses to load under a different device id", async () => {
		await storeWrappedPrivateKey("u_1", "d_1", secret());
		await expect(loadWrappedPrivateKey("u_1", "d_2")).rejects.toThrow(
			DeviceStoreError,
		);
	});

	it("refuses to load under a different user id", async () => {
		await storeWrappedPrivateKey("u_1", "d_1", secret());
		await expect(loadWrappedPrivateKey("u_2", "d_1")).rejects.toThrow(
			DeviceStoreError,
		);
	});

	it("distinguishes an absent record from an unopenable one", async () => {
		await expect(loadWrappedPrivateKey("u_1", "d_1")).rejects.toMatchObject({
			reason: "absent",
		});
		await storeWrappedPrivateKey("u_1", "d_1", secret());
		await expect(loadWrappedPrivateKey("u_9", "d_1")).rejects.toMatchObject({
			reason: "cannot-open",
		});
	});

	it("clears everything on logout", async () => {
		await storeWrappedPrivateKey("u_1", "d_1", secret());
		await clearDeviceKey();
		await expect(loadWrappedPrivateKey("u_1", "d_1")).rejects.toMatchObject({
			reason: "absent",
		});
	});

	it("never stores the private key in the clear", async () => {
		const sk = secret();
		await storeWrappedPrivateKey("u_1", "d_1", sk);
		const raw = await readRecordForTest();
		const stored = new Uint8Array(raw.ciphertext);
		// Presence assertion first: there IS a ciphertext to inspect, so the
		// comparison below is about its contents rather than an empty buffer.
		expect(stored.length).toBeGreaterThan(sk.length);
		expect(indexOfSubarray(stored, sk)).toBe(-1);
	});
});

async function readRecordForTest(): Promise<{ ciphertext: ArrayBuffer }> {
	const { readRecordForTest: read } = await import("./device-store.ts");
	return await read();
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array): number {
	outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) continue outer;
		}
		return i;
	}
	return -1;
}
