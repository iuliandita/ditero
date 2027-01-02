import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { aad, encryptWrapped } from "../../../domain/e2e/envelope.ts";
import { clearDeviceKey } from "./device-store.ts";
import { createKeyring, KeyringError } from "./keyring.ts";

// M-E2E Task 9. The keyring is a state machine over material that must never
// be persisted, so the tests pin two things: which transitions are legal, and
// that a cached WDK never reaches IndexedDB.
//
// Real Argon2id derivation is m=64 MiB / t=3 by design, so the KDF is injected
// here. Its correctness is pinned by kdf.ts's own known-answer vectors; what
// this file tests is the machine around it.
const USER = "u_1";
const KEK = new Uint8Array(32).fill(7);
const PRIVATE_KEY = new Uint8Array(32).fill(9);

const derive = async (secret: string) =>
	secret === "correct-horse" ? KEK : new Uint8Array(32).fill(1);

async function enrolled() {
	const wrapped = await encryptWrapped(
		PRIVATE_KEY,
		KEK,
		aad.privateKeyPassphrase(USER),
	);
	return {
		userId: USER,
		passphraseWrapped: wrapped,
		passphraseSalt: new Uint8Array(16).fill(3),
		kdfVersion: 1,
	};
}

let clock = 0;
const now = () => clock;

function keyring(maxAgeMs = 60_000) {
	return createKeyring({ now, maxAgeMs, derive });
}

beforeEach(async () => {
	clock = 0;
	await clearDeviceKey();
});

describe("keyring", () => {
	it("starts unenrolled and becomes locked once a server row exists", async () => {
		const ring = keyring();
		expect(ring.state()).toBe("unenrolled");
		ring.discover(await enrolled());
		expect(ring.state()).toBe("locked");
	});

	it("unlocks with the correct passphrase", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		expect(ring.state()).toBe("ready");
	});

	it("stays locked on a wrong passphrase and reports why", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await expect(ring.unlock("wrong")).rejects.toMatchObject({
			name: "KeyringError",
			reason: "wrong-secret",
		});
		expect(ring.state()).toBe("locked");
	});

	it("locks on demand", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		ring.lockNow();
		expect(ring.state()).toBe("locked");
	});

	it("locks once the max age elapses", async () => {
		const ring = keyring(60_000);
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		clock = 59_999;
		expect(ring.state()).toBe("ready");
		clock = 60_000;
		expect(ring.state()).toBe("locked");
	});

	it("measures inactivity from the latest input and still expires on read after suspension", async () => {
		const ring = keyring(60_000);
		ring.discover(await enrolled());
		ring.adopt(PRIVATE_KEY);
		clock = 59_000;
		ring.recordActivity(clock);
		clock = 60_000;
		expect(ring.privateKey()).toEqual(PRIVATE_KEY);
		clock = 119_000;
		// The click that wakes a suspended tab cannot revive expired keys.
		ring.recordActivity(clock);
		expect(() => ring.privateKey()).toThrow(KeyringError);
	});

	it("returns to unenrolled on clear", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		await ring.clear();
		expect(ring.state()).toBe("unenrolled");
	});

	it("ignores future activity timestamps", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		ring.adopt(PRIVATE_KEY);
		clock = 10_000;
		ring.recordActivity(30_000);
		clock = 60_000;
		expect(ring.state()).toBe("locked");
	});

	it.each([
		{ maxAgeMs: 60_000, clockRollbackToleranceMs: 5_000, expected: "locked" },
		{ maxAgeMs: Infinity, clockRollbackToleranceMs: 5_000, expected: "ready" },
		{
			maxAgeMs: 60_000,
			clockRollbackToleranceMs: undefined,
			expected: "ready",
		},
	])("handles clock rollback with options %o", async ({
		maxAgeMs,
		clockRollbackToleranceMs,
		expected,
	}) => {
		const ring = createKeyring({
			now,
			maxAgeMs,
			clockRollbackToleranceMs,
			derive,
		});
		ring.discover(await enrolled());
		ring.adopt(PRIVATE_KEY);
		clock = 50_000;
		ring.recordActivity(clock);
		clock = 49_000;
		expect(ring.state()).toBe("ready");
		clock = 44_999;
		expect(ring.state()).toBe(expected);
	});

	it("refuses to hand out key material while locked", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		expect(() => ring.privateKey()).toThrow(KeyringError);
		await ring.unlock("correct-horse");
		expect(ring.privateKey()).toEqual(PRIVATE_KEY);
		ring.lockNow();
		expect(() => ring.privateKey()).toThrow(KeyringError);
	});

	it("caches a WDK in memory and never persists it", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		const wdk = new Uint8Array(32).fill(5);
		ring.putWdk("ws_1", 1, wdk);
		// Presence assertion: the cache works, so the absence below is about
		// persistence rather than about nothing having been cached.
		expect(ring.wdkFor("ws_1", 1)).toEqual(wdk);
		expect(await indexedDbHolds(wdk)).toBe(false);
	});

	it("drops a key that is no longer held, of that kind only", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		const both = () => [
			ring.wdkFor("ws_1", 1) !== undefined,
			ring.wdkFor("dpriv1-a", 1) !== undefined,
		];
		ring.putWdk("ws_1", 1, new Uint8Array(32).fill(5));
		ring.putWdk("dpriv1-a", 1, new Uint8Array(32).fill(6));
		ring.retainWdks([]);
		expect(both()).toEqual([false, true]);
		ring.putWdk("ws_1", 1, new Uint8Array(32).fill(5));
		ring.retainWdks([], "private");
		expect(both()).toEqual([true, false]);
	});

	it("drops cached WDKs when it locks", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		ring.putWdk("ws_1", 1, new Uint8Array(32).fill(5));
		ring.lockNow();
		await ring.unlock("correct-horse");
		expect(ring.wdkFor("ws_1", 1)).toBeUndefined();
	});

	it("numbers every unlock, and has no number while it is locked", async () => {
		const ring = keyring(1_000);
		expect(ring.generation()).toBeUndefined();
		ring.discover(await enrolled());
		expect(ring.generation()).toBeUndefined();
		await ring.unlock("correct-horse");
		const first = ring.generation();
		expect(first).toBeDefined();
		ring.lockNow();
		expect(ring.generation()).toBeUndefined();
		await ring.unlock("correct-horse");
		expect(ring.generation()).not.toBe(first);
		// Expiry counts as a lock as soon as it is due, without a poll.
		clock += 1_000;
		expect(ring.generation()).toBeUndefined();
	});
});

// Walks every record in every store of every database and looks for the bytes.
// A targeted read of the device store would pass even if a WDK were written
// somewhere else entirely, which is the failure this is guarding against.
//
// Polled, because IndexedDB writes are asynchronous and a leak would not be
// awaited by the code that caused it. A single scan races the write it is
// looking for and reports "clean" for a store that is about to hold the key --
// verified: a probe that persisted the WDK passed a single-scan version of
// this helper.
async function indexedDbHolds(
	needle: Uint8Array,
	windowMs = 250,
): Promise<boolean> {
	const deadline = Date.now() + windowMs;
	do {
		if (await scanOnce(needle)) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	} while (Date.now() < deadline);
	return false;
}

async function scanOnce(needle: Uint8Array): Promise<boolean> {
	const databases = await indexedDB.databases();
	for (const { name } of databases) {
		if (!name) continue;
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(name);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
		try {
			for (const store of Array.from(db.objectStoreNames)) {
				const values = await new Promise<unknown[]>((resolve, reject) => {
					const req = db
						.transaction(store, "readonly")
						.objectStore(store)
						.getAll();
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				});
				if (JSON.stringify(values).includes(JSON.stringify(Array.from(needle))))
					return true;
			}
		} finally {
			db.close();
		}
	}
	return false;
}

// Task 11. Both additions exist for surfaces that have no passphrase in hand:
// the device-store restore on boot, and the auto-lock Select.
describe("keyring: adopt and setMaxAge", () => {
	it("adopts a restored key and reports ready", async () => {
		const ring = keyring();
		ring.discover(await enrolled());
		expect(ring.state()).toBe("locked");
		ring.adopt(PRIVATE_KEY);
		expect(ring.state()).toBe("ready");
		expect(ring.privateKey()).toEqual(PRIVATE_KEY);
	});

	it("starts the max-age clock on adopt, not only on unlock", async () => {
		const ring = keyring(60_000);
		ring.discover(await enrolled());
		clock = 1_000_000;
		ring.adopt(PRIVATE_KEY);
		expect(ring.state()).toBe("ready");
		// A restored key that never ages makes "lock automatically" a no-op on
		// exactly the devices that keep a key around -- the ones it is for.
		clock += 60_000;
		expect(ring.state()).toBe("locked");
	});

	it("refuses to adopt without an identity", () => {
		const ring = keyring();
		expect(() => ring.adopt(PRIVATE_KEY)).toThrow(KeyringError);
		expect(ring.state()).toBe("unenrolled");
	});

	it("applies a new max age to an already-unlocked key", async () => {
		const ring = keyring(60_000);
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		clock += 120_000;
		// Presence assertion: the old age really has expired, so the extension
		// below is observed against a live transition rather than a static one.
		expect(ring.state()).toBe("locked");

		await ring.unlock("correct-horse");
		ring.setMaxAge(600_000);
		clock += 120_000;
		expect(ring.state()).toBe("ready");
	});

	it("shortening the max age can lock a key that was already ready", async () => {
		const ring = keyring(600_000);
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		clock += 120_000;
		expect(ring.state()).toBe("ready");
		ring.setMaxAge(60_000);
		expect(ring.state()).toBe("locked");
	});

	it("never expires at an infinite max age", async () => {
		const ring = keyring(Number.POSITIVE_INFINITY);
		ring.discover(await enrolled());
		await ring.unlock("correct-horse");
		clock += 365 * 24 * 3600 * 1000;
		expect(ring.state()).toBe("ready");
	});
});

it("does not reinstall a key when a pending unlock finishes after locking", async () => {
	let finish!: (value: Uint8Array) => void;
	const pending = new Promise<Uint8Array>((resolve) => {
		finish = resolve;
	});
	const ring = createKeyring({ now, maxAgeMs: 60_000, derive: () => pending });
	ring.discover(await enrolled());
	const unlock = ring.unlock("correct-horse");
	ring.lockNow();
	finish(KEK);
	await expect(unlock).rejects.toMatchObject({ reason: "stale" });
	expect(ring.state()).toBe("locked");
	expect(() => ring.privateKey()).toThrow(KeyringError);
});
