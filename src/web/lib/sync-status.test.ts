import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEALED_TEXT_PREFIX } from "../../domain/e2e/text.ts";
import { encodeBytes } from "../../domain/e2e/wire.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import {
	createSyncTracker,
	deriveSyncPhase,
	OFFLINE_EDIT_WINDOW_MS,
	refuseUnsavedOfflineEdits,
	type TextKind,
	trackMutations,
	watchQueuedEdits,
	ZERO_HIDDEN_REASON,
} from "./sync-status.ts";

const ok = { type: "success" };
const SEALED = `${SEALED_TEXT_PREFIX}1.${encodeBytes(new Uint8Array(92))}`;
const appError = { type: "error", error: { type: "app", message: "denied" } };
const zeroError = {
	type: "error",
	error: { type: "zero", message: "offline" },
};

function deferred() {
	let resolve!: (value: unknown) => void;
	const promise = new Promise<unknown>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function mutation() {
	const client = deferred();
	const server = deferred();
	return {
		handle: { client: client.promise, server: server.promise },
		client: client.resolve,
		server: server.resolve,
	};
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("deriveSyncPhase", () => {
	const base = {
		connection: "connected" as const,
		tabHidden: false,
		pending: 0,
		rejected: false,
		sessionExpired: false,
		authRejected: false,
		offlineSettled: false,
		storageFailed: false,
	};

	it("distinguishes server auth rejection while preserving refusal precedence and queued edits", () => {
		const rejected = {
			...base,
			connection: "needs-auth" as const,
			authRejected: true,
			pending: 2,
		};
		expect(deriveSyncPhase(rejected)).toBe("auth-rejected");
		expect(deriveSyncPhase({ ...rejected, sessionExpired: true })).toBe(
			"reauth",
		);
		expect(deriveSyncPhase({ ...rejected, rejected: true })).toBe("rejected");
		expect(deriveSyncPhase({ ...rejected, connection: "closed" })).toBe(
			"stopped",
		);
		expect(deriveSyncPhase({ ...rejected, connection: "connected" })).toBe(
			"syncing",
		);
		const tracker = createSyncTracker();
		tracker.setAuthRejected(true);
		expect(tracker.getSnapshot().authRejected).toBe(true);
		tracker.setAuthRejected(false);
		expect(tracker.getSnapshot().authRejected).toBe(false);
	});

	it("is synced only when connected with nothing pending", () => {
		expect(deriveSyncPhase(base)).toBe("synced");
		expect(deriveSyncPhase({ ...base, pending: 2 })).toBe("syncing");
	});

	it.each([
		"initializing",
		"connecting",
	] as const)("keeps %s quiet, then says offline", (connection) => {
		expect(deriveSyncPhase({ ...base, connection })).toBe("syncing");
		expect(
			deriveSyncPhase({
				...base,
				connection,
				offlineSettled: true,
			}),
		).toBe("offline");
		expect(
			deriveSyncPhase({
				...base,
				connection: "needs-auth",
				offlineSettled: true,
			}),
		).toBe("offline");
	});

	it("reports stopped whenever Zero refuses edits", () => {
		for (const connection of ["disconnected", "error", "closed"] as const)
			expect(
				deriveSyncPhase({ ...base, connection, pending: 3, rejected: true }),
			).toBe("stopped");
	});

	it("treats a hidden-tab pause as a reconnect, not a refusal", () => {
		const hidden = { ...base, connection: "disconnected" as const };
		expect(deriveSyncPhase({ ...hidden, tabHidden: true })).toBe("syncing");
		expect(
			deriveSyncPhase({
				...hidden,
				reason: ZERO_HIDDEN_REASON,
				offlineSettled: true,
			}),
		).toBe("offline");
		expect(
			deriveSyncPhase({ ...hidden, reason: "unable to connect for 604800s" }),
		).toBe("stopped");
	});

	it("asks for a new sign-in only once the session is known to be gone", () => {
		const auth = {
			...base,
			connection: "needs-auth" as const,
			offlineSettled: true,
		};
		expect(deriveSyncPhase(auth)).toBe("offline");
		expect(deriveSyncPhase({ ...auth, sessionExpired: true })).toBe("reauth");
		expect(deriveSyncPhase({ ...base, sessionExpired: true })).toBe("synced");
	});

	it("never claims on-device saving once storage failed", () => {
		const failed = { ...base, storageFailed: true };
		expect(deriveSyncPhase(failed)).toBe("storage-failed");
		expect(deriveSyncPhase({ ...failed, pending: 2 })).toBe("storage-failed");
		expect(deriveSyncPhase({ ...failed, listDamaged: true })).toBe(
			"storage-damaged",
		);
		for (const connection of [
			"initializing",
			"connecting",
			"needs-auth",
		] as const)
			expect(
				deriveSyncPhase({
					...failed,
					connection,
					sessionExpired: true,
					authRejected: true,
				}),
			).toBe(
				connection === "needs-auth" ? "storage-reauth" : "storage-offline",
			);
		expect(
			deriveSyncPhase({
				...failed,
				connection: "disconnected",
				tabHidden: true,
			}),
		).toBe("storage-offline");
		expect(deriveSyncPhase({ ...failed, rejected: true })).toBe(
			"storage-failed",
		);
		expect(deriveSyncPhase({ ...failed, connection: "error" })).toBe(
			"storage-offline",
		);
	});

	it.each([
		false,
		true,
	])("keeps storage failure ahead of rejection with expired session: %s", (sessionExpired) => {
		expect(
			deriveSyncPhase({
				...base,
				connection: "needs-auth",
				sessionExpired,
				storageFailed: true,
				rejected: true,
				pending: 2,
			}),
		).toBe(sessionExpired ? "storage-reauth" : "storage-offline");
	});

	it("puts a server rejection ahead of offline and syncing", () => {
		expect(deriveSyncPhase({ ...base, rejected: true, pending: 1 })).toBe(
			"rejected",
		);
		expect(
			deriveSyncPhase({
				...base,
				connection: "connecting",
				offlineSettled: true,
				rejected: true,
			}),
		).toBe("rejected");
	});

	it("shows kept edits while connected without hiding an outage", () => {
		const kept = { ...base, refusals: "kept" as const };
		expect(deriveSyncPhase({ ...kept, pending: 1 })).toBe("rejected");
		expect(
			deriveSyncPhase({
				...kept,
				connection: "connecting",
				offlineSettled: true,
			}),
		).toBe("offline");
	});

	it("never calls it synced while the list of refused edits is unknown", () => {
		const unknown = { ...base, refusals: "unknown" as const };
		expect(deriveSyncPhase(unknown)).toBe("unchecked");
		expect(deriveSyncPhase({ ...unknown, pending: 1 })).toBe("syncing");
	});
});

describe("createSyncTracker", () => {
	it("counts a write until the server confirms it", async () => {
		const pending = createSyncTracker();
		const m = mutation();
		pending.track(m.handle);
		expect(pending.getSnapshot().pending).toBe(1);
		m.client(ok);
		await flush();
		expect(pending.getSnapshot().pending).toBe(1);
		m.server(ok);
		await flush();
		expect(pending.getSnapshot()).toMatchObject({
			pending: 0,
			rejected: false,
		});
	});

	it("drops a write that never applied locally without flagging it", async () => {
		const pending = createSyncTracker();
		const m = mutation();
		pending.track(m.handle);
		m.client(zeroError);
		m.server(zeroError);
		await flush();
		expect(pending.getSnapshot()).toMatchObject({
			pending: 0,
			rejected: false,
		});
	});

	it("flags a server refusal until dismissed", async () => {
		const pending = createSyncTracker();
		const m = mutation();
		pending.track(m.handle);
		m.client(ok);
		m.server(appError);
		await flush();
		expect(pending.getSnapshot()).toMatchObject({ pending: 0, rejected: true });
		pending.dismissRejection();
		expect(pending.getSnapshot().rejected).toBe(false);
	});

	it("flags a refused text until the list of kept edits shows it", async () => {
		const tracker = createSyncTracker();
		const onTextRefused = vi.fn();
		tracker.onTextRefused("standard", onTextRefused);
		const refuse = (text: TextKind | null) => {
			tracker.track(
				{ client: Promise.resolve(ok), server: Promise.resolve(appError) },
				text,
			);
			return flush();
		};
		await refuse("standard");
		expect(onTextRefused).toHaveBeenCalledOnce();
		expect(tracker.getSnapshot().rejected).toBe(true);
		tracker.textRefusalListed("standard");
		expect(tracker.getSnapshot().rejected).toBe(false);
		await refuse(null);
		expect(onTextRefused).toHaveBeenCalledOnce();
		tracker.textRefusalListed("standard");
		expect(tracker.getSnapshot().rejected).toBe(true);
	});

	it("counts private edits that Zero does not have yet", () => {
		const tracker = createSyncTracker();
		tracker.setUnsent(2);
		expect(tracker.getSnapshot().pending).toBe(2);
		tracker.setUnsent(0);
		expect(tracker.getSnapshot().pending).toBe(0);
	});

	it.each([
		["hands a private refusal over to the list of private edits", true],
		["keeps the notice of a private refusal that no list can show", false],
	])("%s", async (_, hasList) => {
		const tracker = createSyncTracker();
		const onTextRefused = vi.fn();
		const onStandardRefused = vi.fn();
		tracker.onTextRefused("standard", onStandardRefused);
		if (hasList) tracker.onTextRefused("private", onTextRefused);
		const zero = {
			mutate: (_request: unknown) => ({
				client: Promise.resolve(ok),
				server: Promise.resolve(appError),
			}),
		};
		trackMutations(zero, tracker);
		const edit = (args: object) =>
			zero.mutate({
				mutator: { mutatorName: "privateTask.update" },
				args: {
					workspaceId: newPrivateId(),
					id: newPrivateId(),
					keyVersion: 1,
					actedAt: Date.now(),
					...args,
				},
			});
		edit({ notes: SEALED });
		await flush();
		expect(onTextRefused).toHaveBeenCalledTimes(hasList ? 1 : 0);
		expect(tracker.getSnapshot().rejected).toBe(true);
		tracker.textRefusalListed("standard");
		expect(tracker.getSnapshot().rejected).toBe(true);
		tracker.textRefusalListed("private");
		expect(tracker.getSnapshot().rejected).toBe(!hasList);

		// Without text there is nothing to list.
		edit({ priority: 1 });
		await flush();
		expect(onTextRefused).toHaveBeenCalledTimes(hasList ? 1 : 0);
		expect(onStandardRefused).not.toHaveBeenCalled();
		tracker.textRefusalListed("private");
		expect(tracker.getSnapshot().rejected).toBe(true);
		tracker.dismissRejection();
		expect(tracker.getSnapshot().rejected).toBe(false);
	});

	it("keeps a write dropped with the connection pending until reconnect", async () => {
		const pending = createSyncTracker();
		const m = mutation();
		pending.track(m.handle);
		m.client(ok);
		m.server(zeroError);
		await flush();
		expect(pending.getSnapshot()).toMatchObject({
			pending: 1,
			rejected: false,
		});
		pending.connected();
		expect(pending.getSnapshot().pending).toBe(0);
	});

	it("notifies subscribers only on change", async () => {
		const pending = createSyncTracker();
		let calls = 0;
		const stop = pending.subscribe(() => calls++);
		pending.connected();
		expect(calls).toBe(0);
		const m = mutation();
		pending.track(m.handle);
		expect(calls).toBe(1);
		stop();
		m.client(ok);
		m.server(ok);
		await flush();
		expect(calls).toBe(1);
	});
});

describe("refuseUnsavedOfflineEdits", () => {
	it("refuses offline edits only after storage failed", async () => {
		const tracker = createSyncTracker();
		let connected = false;
		const handle = mutation().handle;
		let calls = 0;
		const zero = {
			mutate: Object.assign(
				() => {
					calls++;
					return handle;
				},
				{ extra: 1 },
			),
		};
		refuseUnsavedOfflineEdits(zero, tracker, () => connected);
		const mutate = zero.mutate as () => typeof handle;
		expect(mutate()).toBe(handle);
		tracker.setStorageFailed();
		expect(tracker.getSnapshot().storageFailed).toBe(true);
		tracker.setListDamaged();
		expect(tracker.getSnapshot().listDamaged).toBe(true);
		const refused = mutate();
		expect(calls).toBe(1);
		// A client-side "zero" failure reads as "not saved" in run-mutation.ts.
		for (const result of [refused.client, refused.server])
			expect(await result).toMatchObject({
				type: "error",
				error: { type: "zero" },
			});
		connected = true;
		expect(mutate()).toBe(handle);
		expect(calls).toBe(2);
		expect((zero.mutate as unknown as { extra: number }).extra).toBe(1);
	});
});

describe("trackMutations", () => {
	it("counts every call through zero.mutate and returns its result", async () => {
		const pending = createSyncTracker();
		const m = mutation();
		const zero = {
			mutate: Object.assign(() => m.handle, { extra: 1 }),
		};
		trackMutations(zero, pending);
		const result = zero.mutate();
		expect(result).toBe(m.handle);
		expect((zero.mutate as unknown as { extra: number }).extra).toBe(1);
		expect(pending.getSnapshot().pending).toBe(1);
		m.client(ok);
		m.server(ok);
		await flush();
		expect(pending.getSnapshot().pending).toBe(0);
	});
});

it.each([
	["task.update", { id: "t", title: "Tea" }, 1],
	["task.update", { id: "t", dueAt: 1 }, 0],
	["task.complete", { id: "t" }, 0],
])("looks for a kept edit after %s %j is refused: %i", async (mutatorName, args, calls) => {
	const tracker = createSyncTracker();
	const onTextRefused = vi.fn();
	tracker.onTextRefused("standard", onTextRefused);
	const zero = {
		mutate: (_request: unknown) => ({
			client: Promise.resolve(ok),
			server: Promise.resolve(appError),
		}),
	};
	trackMutations(zero, tracker);
	zero.mutate({ mutator: { mutatorName }, args });
	await flush();
	expect(onTextRefused).toHaveBeenCalledTimes(calls);
});

it("keeps the offline edit window below the setTimeout ceiling", () => {
	expect(OFFLINE_EDIT_WINDOW_MS).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
	expect(OFFLINE_EDIT_WINDOW_MS).toBeLessThan(2 ** 31 - 1);
});

it("matches the hidden-tab reason the installed Zero emits", () => {
	const source = readFileSync(
		"node_modules/@rocicorp/zero/out/zero-client/src/client/zero.js",
		"utf8",
	);
	expect(source).toContain(`message: "${ZERO_HIDDEN_REASON}"`);
});

describe("watchQueuedEdits", () => {
	afterEach(() => vi.useRealTimers());

	function setup(waiting: number) {
		vi.useFakeTimers();
		const state = { waiting, connected: true };
		const tracker = createSyncTracker();
		const pendingMutations = vi.fn(async () => state.waiting);
		const onDrained = vi.fn();
		const watch = watchQueuedEdits(
			{ pendingMutations },
			tracker,
			() => state.connected,
			onDrained,
		);
		const pending = () => tracker.getSnapshot().pending;
		return { state, tracker, pendingMutations, watch, pending, onDrained };
	}

	it("counts edits from an earlier page until the server confirms them", async () => {
		const { state, pendingMutations, watch, pending } = setup(2);
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		expect(pending()).toBe(2);
		state.waiting = 0;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(pending()).toBe(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(pendingMutations).toHaveBeenCalledTimes(2);
	});

	it("reports once when an earlier page's edits have been answered", async () => {
		const { state, watch, onDrained } = setup(0);
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		expect(onDrained).not.toHaveBeenCalled();
		state.waiting = 1;
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		expect(onDrained).not.toHaveBeenCalled();
		state.waiting = 0;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(onDrained).toHaveBeenCalledOnce();
	});

	it("does not count this page's own edits twice", async () => {
		const { state, tracker, watch, pending } = setup(1);
		const own = mutation();
		tracker.track(own.handle);
		state.waiting = 2;
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		expect(pending()).toBe(2);
		own.client(ok);
		own.server(ok);
		state.waiting = 1;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(pending()).toBe(1);
		watch.stop();
	});

	it("waits for the next connect while offline", async () => {
		const { state, pendingMutations, watch, pending } = setup(1);
		state.connected = false;
		watch.check();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(pending()).toBe(1);
		expect(pendingMutations).toHaveBeenCalledOnce();
		state.connected = true;
		state.waiting = 0;
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		expect(pending()).toBe(0);
	});

	it("stops checking once the client is closed", async () => {
		const { pendingMutations, watch } = setup(1);
		watch.check();
		await vi.advanceTimersByTimeAsync(0);
		watch.stop();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(pendingMutations).toHaveBeenCalledOnce();
	});
});
