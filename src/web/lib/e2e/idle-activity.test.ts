import { afterEach, expect, it, vi } from "vitest";
import { watchDeadline, watchIdleActivity } from "./idle-activity.ts";
import { createKeyring } from "./keyring.ts";

class SharedChannel {
	static channels = new Set<SharedChannel>();
	onmessage: ((message: { data: unknown }) => void) | null = null;
	constructor(private name: string) {
		SharedChannel.channels.add(this);
	}
	postMessage(data: number) {
		for (const peer of SharedChannel.channels)
			if (peer !== this && peer.name === this.name) peer.onmessage?.({ data });
	}
	close() {
		SharedChannel.channels.delete(this);
	}
}

function openRing(maxAgeMs = 60_000) {
	const ring = createKeyring({ now: Date.now, maxAgeMs });
	ring.discover({
		userId: "user-1",
		passphraseWrapped: {
			version: 1,
			nonce: new Uint8Array(12),
			ciphertext: new Uint8Array(48),
		},
		passphraseSalt: new Uint8Array(16),
		kdfVersion: 1,
	});
	ring.adopt(new Uint8Array(32).fill(1));
	return ring;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	SharedChannel.channels.clear();
});

it("shares trusted input across tabs of the same account and checks expiry when a tab returns", () => {
	vi.useFakeTimers({ now: 0 });
	vi.stubGlobal("BroadcastChannel", SharedChannel);
	vi.stubGlobal("window", new EventTarget());
	const doc = new EventTarget();
	vi.stubGlobal("document", doc);
	const sameAccount = openRing();
	const otherAccount = openRing();
	const stateOnReturn = vi.fn(sameAccount.state);
	const stop = watchIdleActivity("user-1", sameAccount, stateOnReturn);
	const stopOther = watchIdleActivity("user-2", otherAccount, () => {});
	const source = new EventTarget();
	vi.stubGlobal("window", source);
	const sourceRing = openRing();
	const recordInput = vi.spyOn(sourceRing, "recordActivity");
	const stopSource = watchIdleActivity("user-1", sourceRing, () => {});
	try {
		vi.setSystemTime(59_000);
		source.dispatchEvent(new Event("keydown"));
		expect(recordInput).not.toHaveBeenCalled();
		source.dispatchEvent(
			Object.defineProperty(new Event("keydown"), "isTrusted", { value: true }),
		);
		expect(recordInput).toHaveBeenCalledWith(59_000);
		vi.setSystemTime(60_000);
		expect(otherAccount.state()).toBe("locked");
		expect(sameAccount.state()).toBe("ready");
		vi.setSystemTime(119_000);
		doc.dispatchEvent(new Event("visibilitychange"));
		expect(stateOnReturn).toHaveLastReturnedWith("locked");
	} finally {
		stopSource();
		stopOther();
		stop();
	}
});

it.each([
	["an hour", 3_600_000],
	["longer than a timer can wait", 2 ** 31 + 5_000],
])("checks the lock once, when %s is over", (_, maxAgeMs) => {
	vi.useFakeTimers({ now: 0 });
	const ring = openRing(maxAgeMs);
	const check = vi.fn(ring.state);
	const wait = vi.spyOn(globalThis, "setTimeout");
	const stop = watchDeadline(ring, check);
	vi.advanceTimersByTime(maxAgeMs - 1);
	// A browser runs anything longer at once.
	for (const [, delay] of wait.mock.calls)
		expect(delay).toBeLessThanOrEqual(2 ** 31 - 1);
	wait.mockRestore();
	expect(check).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(check).toHaveBeenCalledOnce();
	expect(check).toHaveLastReturnedWith("locked");
	stop();
});

it("sets no timer for a keyring that never locks, and leaves none behind", () => {
	vi.useFakeTimers({ now: 0 });
	watchDeadline(openRing(Number.POSITIVE_INFINITY), () => {});
	expect(vi.getTimerCount()).toBe(0);
	const stop = watchDeadline(openRing(), () => {});
	expect(vi.getTimerCount()).toBe(1);
	stop();
	expect(vi.getTimerCount()).toBe(0);
});
