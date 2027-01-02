import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	dropMemStore,
	MemStore,
} from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/mem-store.js";
import type { StoreProvider } from "../../../node_modules/@rocicorp/zero/out/replicache/src/kv/store.js";
import { StorageFailureError } from "../../../node_modules/@rocicorp/zero/out/replicache/src/storage-failure.js";
import { mutators } from "../../zero/mutators.ts";
import {
	leaveWithoutAsking,
	saveEditsPromptly,
	waitUntilSent,
	warnBeforeUnload,
} from "./local-saves.ts";
import { createZeroClient, type ZeroClient } from "./zero-client.ts";

const clients: ZeroClient[] = [];
let page: EventTarget & { visibilityState: string };

beforeEach(() => {
	page = Object.assign(new EventTarget(), { visibilityState: "visible" });
	vi.stubGlobal("document", page);
	// Idle time never comes: only a prompt write can store an edit.
	vi.stubGlobal("requestIdleCallback", () => 0);
});
afterEach(async () => {
	await Promise.allSettled(clients.splice(0).map((zero) => zero.close()));
	vi.unstubAllGlobals();
});

function open(userID: string, kvStore?: StoreProvider) {
	const zero = createZeroClient({
		userID,
		token: "unused",
		// Nothing listens here: every edit below exists only on this client.
		cacheURL: "http://127.0.0.1:9",
		onStorageFailure: () => {},
		onLocalDamage: () => {},
		kvStore,
	});
	clients.push(zero);
	return zero;
}
const edit = (zero: ZeroClient) =>
	zero.mutate(mutators.userPref.set({ keymapProfile: "vim" }));

describe("saveEditsPromptly", () => {
	it("stores an edit without waiting for idle time", async () => {
		const userID = randomUUID();
		const zero = open(userID);
		const counts: number[] = [];
		saveEditsPromptly(zero, (unsaved) => counts.push(unsaved));
		const mutation = edit(zero);
		expect(counts).toEqual([1]);
		await mutation.client;
		await vi.waitFor(() => expect(counts).toEqual([1, 0]));
		// Another client of this browser finds it, as the page does after a reload.
		const reloaded = open(userID);
		await vi.waitFor(async () =>
			expect(await reloaded.pendingMutations()).toBe(1),
		);
	});

	it("stores a burst of edits in a few writes", async () => {
		const zero = open(randomUUID());
		const persist = vi.spyOn(zero, "persistNow");
		let unsaved = 0;
		saveEditsPromptly(zero, (count) => {
			unsaved = count;
		});
		await Promise.all(Array.from({ length: 50 }, () => edit(zero).client));
		await vi.waitFor(() => expect(unsaved).toBe(0));
		expect(persist.mock.calls.length).toBeLessThan(10);
	});

	it("keeps counting an edit that only memory holds", async () => {
		const zero = open(randomUUID(), {
			create() {
				throw new StorageFailureError("cannot-open", "injected");
			},
			drop: dropMemStore,
		});
		let unsaved = 0;
		saveEditsPromptly(zero, (count) => {
			unsaved = count;
		});
		await edit(zero).client;
		expect(await zero.persistNow()).toBe(false);
		expect(unsaved).toBe(1);
	});

	it("stores an edit again when the page is hidden after a failed write", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let failing = false;
		const zero = open(randomUUID(), {
			create(name) {
				const store = new MemStore(name);
				return {
					read: () => store.read(),
					write: async () => {
						if (failing) throw new DOMException("injected", "DataCloneError");
						return store.write();
					},
					close: () => store.close(),
					get closed() {
						return store.closed;
					},
				};
			},
			drop: dropMemStore,
		});
		let unsaved = 0;
		saveEditsPromptly(zero, (count) => {
			unsaved = count;
		});
		await zero.pendingMutations();
		failing = true;
		await edit(zero).client;
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		expect(unsaved).toBe(1);
		failing = false;
		page.visibilityState = "hidden";
		page.dispatchEvent(new Event("visibilitychange"));
		await vi.waitFor(() => expect(unsaved).toBe(0));
		error.mockRestore();
	});
});

const success = { type: "success" };
const failure = (type: string) => ({
	type: "error",
	error: { type, message: "failed" },
});
// A client whose device cannot store anything, so only the server can settle.
function unstored(mutation: { client: unknown; server: Promise<unknown> }) {
	let pending = 1;
	return {
		closed: false,
		mutate: () => ({
			client: Promise.resolve(mutation.client),
			server: mutation.server,
		}),
		persistNow: async () => false,
		pendingMutations: async () => pending,
		drain() {
			pending = 0;
		},
	};
}

describe("edits this device cannot store", () => {
	it.each([
		["confirmed by the server", success, Promise.resolve(success), 0],
		["refused by the server", success, Promise.resolve(failure("app")), 0],
		["never applied", failure("app"), new Promise<unknown>(() => {}), 0],
		["not answered", success, new Promise<unknown>(() => {}), 1],
		["cut off", success, Promise.resolve(failure("zero")), 1],
	])("counts one that was %s", async (_, client, server, expected) => {
		let unsaved = -1;
		const zero = unstored({ client, server });
		const saves = saveEditsPromptly(zero, (count) => {
			unsaved = count;
		});
		zero.mutate();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(unsaved).toBe(expected);
		saves.stop();
	});

	it("settles a cut off edit once the queue is empty", async () => {
		vi.useFakeTimers();
		try {
			const zero = unstored({
				client: success,
				server: Promise.resolve(failure("zero")),
			});
			let unsaved = 0;
			const { stop } = saveEditsPromptly(zero, (count) => {
				unsaved = count;
			});
			zero.mutate();
			await vi.advanceTimersByTimeAsync(5_000);
			expect(unsaved).toBe(1);
			zero.drain();
			await vi.advanceTimersByTimeAsync(1_000);
			expect(unsaved).toBe(0);
			stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("waitUntilSent", () => {
	const wait = (zero: { pendingMutations(): Promise<number> }) =>
		waitUntilSent(zero, new AbortController().signal);

	it("counts an edit made just before, and one from before a reload", async () => {
		vi.stubGlobal("navigator", { onLine: false });
		const userID = randomUUID();
		const zero = open(userID);
		expect(await wait(zero)).toBe(true);
		const mutation = edit(zero);
		expect(await wait(zero)).toBe(false);
		await mutation.client;
		await zero.persistNow();
		expect(await wait(open(userID))).toBe(false);
	});

	it("gives up on a store that never opens", async () => {
		vi.useFakeTimers();
		try {
			const sent = wait({ pendingMutations: () => new Promise(() => {}) });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await sent).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

it("asks before unloading while any client has unsafe edits", () => {
	const view = new EventTarget();
	vi.stubGlobal("window", view);
	const leaves = () =>
		view.dispatchEvent(new Event("beforeunload", { cancelable: true }));
	const [first, second] = [{}, {}];
	expect(leaves()).toBe(true);
	warnBeforeUnload(first, true);
	warnBeforeUnload(first, true);
	warnBeforeUnload(second, true);
	expect(leaves()).toBe(false);
	warnBeforeUnload(first, false);
	expect(leaves()).toBe(false);
	warnBeforeUnload(second, false);
	expect(leaves()).toBe(true);

	warnBeforeUnload(first, true);
	leaveWithoutAsking();
	expect(leaves()).toBe(true);
	warnBeforeUnload(second, true);
	expect(leaves()).toBe(true);
});
