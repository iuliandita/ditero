import { beforeEach, describe, expect, it, vi } from "vitest";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mutators } from "../../zero/mutators.ts";
import { zql } from "../../zero/schema.gen.ts";
import { createExportBoundary } from "./export-boundary.ts";
import { createPrivateQueue, type PrivateQueue } from "./private-edit-queue.ts";
import {
	edits,
	gatedSeal,
	offlineZero,
	recordMutations,
	settle,
	unlocked,
} from "./private-queue.test-util.ts";
import { createSyncTracker, trackMutations } from "./sync-status.ts";
import type { ZeroClient } from "./zero-client.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

let lifecycle: typeof import("./zero-lifecycle.ts");

beforeEach(async () => {
	vi.resetModules();
	lifecycle = await import("./zero-lifecycle.ts");
});

function client() {
	return {
		userID: "a",
		mutate: vi.fn(() => ({
			client: Promise.resolve({ type: "success" }),
			server: new Promise<unknown>(() => {}),
		})),
		close: vi.fn(async () => {}),
	};
}

describe("Zero retirement", () => {
	it.each([
		true,
		false,
	])("keeps sync active for accepted edits when storage failed before retirement: %s", async (initialFailure) => {
		const local = deferred<{ type: string }>();
		const zero = client();
		let connection = "connected";
		zero.close.mockImplementation(async () => {
			connection = "closed";
		});
		zero.mutate.mockReturnValueOnce({
			client: local.promise,
			server: new Promise<unknown>(() => {}),
		});
		let storageFailed = initialFailure;
		let queued = 0;
		const pendingMutations = vi.fn(async () => queued);
		const stop = vi.fn();
		lifecycle.registerZeroClient("a", zero, stop, () => false, {
			storageFailed: () => storageFailed,
			pendingMutations,
		});
		zero.mutate();
		const retirement = lifecycle.retireZeroClients();
		const refused = expect(retirement).rejects.toMatchObject({ count: 1 });
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "error",
		});
		expect(pendingMutations).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
		storageFailed = true;
		queued = 1;
		local.resolve({ type: "success" });
		await refused;
		expect(connection).toBe("connected");
		expect(zero.close).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "success",
		});
	});

	it("retries navigation after the server drains a queue despite sticky storage failure", async () => {
		const zero = client();
		let pending = 3;
		const stop = vi.fn();
		lifecycle.registerZeroClient("a", zero, stop, () => false, {
			storageFailed: () => true,
			pendingMutations: async () => pending,
		});
		const navigate = vi.fn(async () => "navigated");
		await expect(
			lifecycle.runAfterZeroRetirement(navigate),
		).rejects.toMatchObject({ cause: { count: 3 } });
		expect(navigate).not.toHaveBeenCalled();
		const create = vi.fn(client);
		await expect(
			lifecycle.createAfterZeroRetirement("user", create, () => false),
		).rejects.toMatchObject({ cause: { count: 3 } });
		expect(create).not.toHaveBeenCalled();
		pending = 0;
		await expect(lifecycle.runAfterZeroRetirement(navigate)).resolves.toBe(
			"navigated",
		);
		expect(zero.close).toHaveBeenCalledOnce();
		expect(stop).toHaveBeenCalledOnce();
		expect(navigate).toHaveBeenCalledOnce();
	});

	it("keeps auth and sync observers active when close discovers unpersisted edits", async () => {
		const zero = client();
		zero.close.mockRejectedValueOnce(
			Object.assign(new Error("storage failure"), { pendingMutations: 2 }),
		);
		const stop = vi.fn();
		lifecycle.registerZeroClient("a", zero, stop);
		await expect(lifecycle.retireZeroClients()).rejects.toBeInstanceOf(
			lifecycle.ZeroRetirementBlockedError,
		);
		expect(stop).not.toHaveBeenCalled();
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "success",
		});
		await lifecycle.retireZeroClients();
		expect(stop).toHaveBeenCalledOnce();
	});

	it("leaves sync active and refuses navigation when the pending queue cannot be read", async () => {
		const zero = client();
		const stop = vi.fn();
		const failure = new Error("queue read failed");
		lifecycle.registerZeroClient("a", zero, stop, () => false, {
			storageFailed: () => true,
			pendingMutations: async () => {
				throw failure;
			},
		});
		const navigate = vi.fn(async () => {});
		await expect(
			lifecycle.runAfterZeroRetirement(navigate),
		).rejects.toMatchObject({ cause: failure });
		expect(zero.close).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
		expect(navigate).not.toHaveBeenCalled();
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "success",
		});
	});

	it.each([
		"ChunkNotFoundError",
		"IDBNotFoundError",
	])("asks about a queue that is gone, but does not wait for it: %s", async (name) => {
		const zero = client();
		let storageFailed = false;
		lifecycle.registerZeroClient("a", zero, vi.fn(), () => false, {
			storageFailed: () => storageFailed,
			pendingMutations: async () => {
				throw Object.assign(new Error("gone"), { name });
			},
		});
		expect(await lifecycle.hasUnsyncedEdits(0)).toBe(true);
		storageFailed = true;
		await lifecycle.retireZeroClients();
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("is a no-op before any authenticated client exists", async () => {
		await lifecycle.retireZeroClients();
		await lifecycle.waitForZeroRetirements();
	});

	it("settles accepted local commits before close without waiting for the server", async () => {
		const local = deferred<{ type: string }>();
		const durable = deferred<void>();
		const zero = client();
		const mutate = zero.mutate;
		mutate.mockReturnValueOnce({
			client: local.promise,
			server: new Promise<unknown>(() => {}),
		});
		zero.close.mockImplementationOnce(() => durable.promise);
		const stop = vi.fn();
		lifecycle.registerZeroClient("a", zero, stop);
		zero.mutate();
		const retiring = lifecycle.retireZeroClients();
		expect(stop).not.toHaveBeenCalled();
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "error",
			error: { type: "zero" },
		});
		expect(mutate).toHaveBeenCalledTimes(1);
		expect(zero.close).not.toHaveBeenCalled();
		local.resolve({ type: "success" });
		await vi.waitFor(() => expect(zero.close).toHaveBeenCalledTimes(1));
		let completed = false;
		void retiring.then(() => {
			completed = true;
		});
		await Promise.resolve();
		expect(completed).toBe(false);
		durable.resolve();
		await retiring;
		expect(completed).toBe(true);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("a failed local commit settles without preventing durable close", async () => {
		const local = deferred<{ type: string }>();
		const zero = client();
		zero.mutate.mockReturnValueOnce({
			client: local.promise,
			server: new Promise<unknown>(() => {}),
		});
		lifecycle.registerZeroClient("a", zero, () => {});
		zero.mutate();
		const retiring = lifecycle.retireZeroClients();
		local.reject(new Error("local mutation failed"));
		await retiring;
		expect(zero.close).toHaveBeenCalledTimes(1);
	});

	it("shares cleanup completion and concurrent explicit retirement", async () => {
		const durable = deferred<void>();
		const zero = client();
		zero.close.mockImplementationOnce(() => durable.promise);
		const stop = vi.fn();
		const owner = lifecycle.registerZeroClient("a", zero, stop);
		const first = owner.retire();
		expect(owner.retire()).toBe(first);
		const navigation = lifecycle.retireZeroClients();
		await vi.waitFor(() => expect(zero.close).toHaveBeenCalledTimes(1));
		expect(stop).not.toHaveBeenCalled();
		durable.resolve();
		await Promise.all([first, navigation]);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("keeps a persistence failure blocking factories until an explicit retry succeeds", async () => {
		const zero = client();
		const failure = new Error("storage unavailable");
		zero.close.mockRejectedValueOnce(failure);
		lifecycle.registerZeroClient("a", zero, () => {});
		await expect(lifecycle.retireZeroClients()).rejects.toBe(failure);
		const create = vi.fn(client);
		await expect(
			lifecycle.createAfterZeroRetirement("user", create, () => false),
		).rejects.toMatchObject({ cause: failure });
		expect(create).not.toHaveBeenCalled();
		expect(zero.close).toHaveBeenCalledTimes(1);
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "error",
		});
		await Promise.all([
			lifecycle.retireZeroClients(),
			lifecycle.retireZeroClients(),
		]);
		expect(zero.close).toHaveBeenCalledTimes(2);
		await expect(
			lifecycle.createAfterZeroRetirement("user", create, () => false),
		).resolves.toMatchObject({ userID: "a" });
		expect(create).toHaveBeenCalledTimes(1);
	});

	it("does not replace the old account while its close is pending", async () => {
		const durable = deferred<void>();
		const zero = client();
		zero.close.mockImplementationOnce(() => durable.promise);
		lifecycle.registerZeroClient("a", zero, () => {});
		const retiring = lifecycle.retireZeroClients();
		const create = vi.fn(() => ({ userID: "b" }));
		const next = lifecycle.createAfterZeroRetirement(
			"user",
			create,
			() => false,
		);
		await Promise.resolve();
		expect(create).not.toHaveBeenCalled();
		durable.resolve();
		await retiring;
		await expect(next).resolves.toEqual({ userID: "b" });
	});

	it("a startup cancelled during the retirement wait never constructs a client", async () => {
		const durable = deferred<void>();
		const zero = client();
		zero.close.mockImplementationOnce(() => durable.promise);
		lifecycle.registerZeroClient("a", zero, () => {});
		const retiring = lifecycle.retireZeroClients();
		let cancelled = false;
		const create = vi.fn(client);
		const next = lifecycle.createAfterZeroRetirement(
			"user",
			create,
			() => cancelled,
		);
		cancelled = true;
		durable.resolve();
		await retiring;
		await expect(next).resolves.toBeUndefined();
		expect(create).not.toHaveBeenCalled();
	});

	it("preserves mutation properties and the existing sync tracker wrapper", async () => {
		const zero = client();
		Object.assign(zero.mutate, { marker: "mutation configuration" });
		lifecycle.registerZeroClient("a", zero, () => {});
		const tracker = createSyncTracker();
		trackMutations(zero, tracker);
		expect(zero.mutate).toHaveProperty("marker", "mutation configuration");
		zero.mutate();
		expect(tracker.getSnapshot().pending).toBe(1);
		await lifecycle.retireZeroClients();
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "error",
		});
	});

	it("rejects registering a client under another account", () => {
		expect(() => lifecycle.registerZeroClient("b", client(), () => {})).toThrow(
			"does not belong to this account",
		);
	});

	it("publishes completion before retirement callbacks can reenter", async () => {
		const durable = deferred<void>();
		const zero = client();
		zero.close.mockImplementationOnce(() => durable.promise);
		let owner!: ReturnType<typeof lifecycle.registerZeroClient>;
		let reentered: Promise<void> | undefined;
		owner = lifecycle.registerZeroClient("a", zero, () => {
			reentered = owner.retire();
		});
		const first = owner.retire();
		await vi.waitFor(() => expect(zero.close).toHaveBeenCalledTimes(1));
		durable.resolve();
		await first;
		expect(reentered).toBe(first);
	});

	it("caches a cleanup callback failure and retries it only explicitly", async () => {
		const zero = client();
		let stopFailed = true;
		const failure = new Error("watcher cleanup failed");
		const stop = vi.fn(() => {
			if (stopFailed) throw failure;
		});
		lifecycle.registerZeroClient("a", zero, stop);
		await expect(lifecycle.retireZeroClients()).rejects.toBe(failure);
		await expect(lifecycle.waitForZeroRetirements()).rejects.toMatchObject({
			cause: failure,
		});
		expect(stop).toHaveBeenCalledTimes(1);
		expect(zero.close).toHaveBeenCalledTimes(1);
		stopFailed = false;
		await lifecycle.retireZeroClients();
		expect(stop).toHaveBeenCalledTimes(2);
		expect(zero.close).toHaveBeenCalledTimes(2);
	});

	it("does not retry a failed close during automatic reconciliation", async () => {
		const zero = client();
		const failure = new Error("storage unavailable");
		zero.close.mockRejectedValueOnce(failure);
		lifecycle.registerZeroClient("a", zero, () => {});
		await expect(lifecycle.retireZeroClients()).rejects.toBe(failure);
		await expect(
			lifecycle.retireZeroClients({ retryFailed: false }),
		).rejects.toBe(failure);
		expect(zero.close).toHaveBeenCalledTimes(1);
		await lifecycle.retireZeroClients();
	});

	it("does not invoke a social redirect until persistence completes", async () => {
		const durable = deferred<void>();
		const zero = client();
		zero.close.mockImplementationOnce(() => durable.promise);
		lifecycle.registerZeroClient("a", zero, () => {});
		const social = vi.fn(async () => "redirected");
		const login = lifecycle.runAfterZeroRetirement(social);
		await vi.waitFor(() => expect(zero.close).toHaveBeenCalledTimes(1));
		expect(social).not.toHaveBeenCalled();
		durable.resolve();
		await expect(login).resolves.toBe("redirected");
		expect(social).toHaveBeenCalledTimes(1);
	});

	it("prevents social redirect on persistence failure and recovers on user retry", async () => {
		const zero = client();
		const failure = new Error("storage unavailable");
		zero.close.mockRejectedValueOnce(failure);
		lifecycle.registerZeroClient("a", zero, () => {});
		const social = vi.fn(async () => "redirected");
		await expect(
			lifecycle.runAfterZeroRetirement(social),
		).rejects.toBeInstanceOf(lifecycle.ZeroRetirementError);
		expect(social).not.toHaveBeenCalled();
		await expect(lifecycle.runAfterZeroRetirement(social)).resolves.toBe(
			"redirected",
		);
		expect(social).toHaveBeenCalledTimes(1);
		expect(zero.close).toHaveBeenCalledTimes(2);
	});

	it("keeps owner lifetime separate from a completed client retirement", async () => {
		const zero = client();
		let cancelled = false;
		lifecycle.registerZeroClient(
			"a",
			zero,
			() => {},
			() => cancelled,
		);
		const active = lifecycle.captureZeroClientOwner();
		await lifecycle.retireZeroClients();
		expect(lifecycle.isZeroClientOwnerActive(zero)).toBe(true);
		expect(active?.()).toBe(true);
		cancelled = true;
		expect(lifecycle.isZeroClientOwnerActive(zero)).toBe(false);
		expect(active?.()).toBe(false);
	});
});

describe("Zero retirement with private edits", () => {
	type Registration = Parameters<typeof lifecycle.registerZeroClient>;

	function register(
		userID: string,
		zero: Registration[1],
		storage?: Registration[4],
		onRetire = vi.fn(),
	) {
		const gate = gatedSeal();
		let queue!: PrivateQueue;
		const owner = lifecycle.registerZeroClient(
			userID,
			zero,
			onRetire,
			() => false,
			storage,
			(mutate) => {
				queue = createPrivateQueue({
					userId: userID,
					mutate,
					isStored: (args) =>
						"hasStoredMutation" in zero &&
						(zero as ZeroClient).hasStoredMutation(args),
					mark: () => true,
					seal: gate.seal,
				});
				return queue;
			},
		);
		return { owner, queue, gate, onRetire, ...unlocked(userID) };
	}

	it("freezes both ways in at once, then saves the edits accepted before it", async () => {
		const { zero, reopen } = await offlineZero();
		const sent = recordMutations(zero);
		const close = vi.spyOn(zero, "close");
		const { queue, gate, keys, lock } = register("a", zero);
		const [from, to, taskId] = [newPrivateId(), newPrivateId(), newPrivateId()];
		const held = gate.hold("Slow");
		queue.enqueue(edits.list(from, "Slow"), keys);
		queue.enqueue(edits.list(to), keys);
		queue.enqueue(edits.task(taskId, from), keys);
		const last = queue.enqueue(edits.move(taskId, to), keys);

		const retiring = lifecycle.retireZeroClients();
		expect(() => queue.enqueue(edits.list(newPrivateId()), keys)).toThrow(
			"frozen",
		);
		await expect(
			zero.mutate(mutators.userPref.set({ keymapProfile: "vim" })).client,
		).resolves.toMatchObject({ error: { message: "Zero client is retiring" } });
		lock();
		await settle();
		expect(sent).toEqual([]);
		expect(close).not.toHaveBeenCalled();

		held.release();
		await retiring;
		expect(await last.client).toMatchObject({ type: "success" });
		expect(sent.map(({ name }) => name)).toEqual([
			"privateList.create",
			"privateList.create",
			"privateTask.create",
			"privateTask.move",
		]);
		expect(close).toHaveBeenCalledOnce();
		expect(() => queue.enqueue(edits.list(newPrivateId()), keys)).toThrow(
			"frozen",
		);
		// What the closed client saved, read by a fresh one.
		const reopened = reopen();
		try {
			expect(await reopened.pendingMutations()).toBe(5);
			await vi.waitFor(async () =>
				expect(
					await reopened.run(zql.task.where("id", taskId).one()),
				).toMatchObject({ listId: to }),
			);
		} finally {
			await reopened.close();
		}
	});

	it("waits for the local commit of an edit that Zero already took", async () => {
		const local = deferred<{ type: string }>();
		const zero = client();
		zero.mutate.mockReturnValueOnce({
			client: local.promise,
			server: new Promise<unknown>(() => {}),
		});
		const { queue, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		queue.enqueue(edits.list(newPrivateId()), keys);
		queue.enqueue(edits.list(newPrivateId()), keys);
		await vi.waitFor(() => expect(mutate).toHaveBeenCalledOnce());
		const retiring = lifecycle.retireZeroClients();
		await settle();
		expect(mutate).toHaveBeenCalledOnce();
		expect(zero.close).not.toHaveBeenCalled();
		local.resolve({ type: "success" });
		await retiring;
		expect(mutate).toHaveBeenCalledTimes(2);
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("refuses to close over a failed edit until it is retried or discarded", async () => {
		const zero = client();
		const { owner, queue, gate, keys, onRetire } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		const held = gate.hold("Broken");
		held.fail();
		queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
		queue.enqueue(edits.list(newPrivateId()), keys);
		const failure = await owner.retire().catch((error: unknown) => error);
		expect(failure).toMatchObject({ count: 2 });
		expect(String(failure)).not.toContain("Broken");
		expect(zero.close).not.toHaveBeenCalled();
		expect(onRetire).not.toHaveBeenCalled();
		// Both ways in are open again, and the unsaved edits can be found.
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "success",
		});
		queue.enqueue(edits.list(newPrivateId()), keys);
		expect(lifecycle.openPrivateQueues("a")).toEqual([queue]);
		expect(lifecycle.openPrivateQueues("b")).toEqual([]);
		expect(mutate).toHaveBeenCalledOnce();

		held.clear();
		// Only a deliberate retirement tries again.
		await expect(
			lifecycle.retireZeroClients({ retryFailed: false }),
		).rejects.toMatchObject({ count: 2 });
		expect(mutate).toHaveBeenCalledOnce();
		await lifecycle.retireZeroClients();
		expect(mutate).toHaveBeenCalledTimes(4);
		expect(zero.close).toHaveBeenCalledOnce();
		expect(lifecycle.openPrivateQueues("a")).toEqual([]);
	});

	it("does not retry an already failed edit when its page goes away", async () => {
		const zero = client();
		const { owner, queue, gate, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		const held = gate.hold("Broken");
		held.fail();
		queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
		await expect(queue.drain()).rejects.toMatchObject({ count: 1 });
		held.clear();
		await expect(owner.retire()).rejects.toMatchObject({ count: 1 });
		expect(mutate).not.toHaveBeenCalled();
	});

	it("retires after the failed edits were discarded", async () => {
		const zero = client();
		const { queue, gate, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		gate.hold("Broken").fail();
		queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
		await expect(lifecycle.retireZeroClients()).rejects.toMatchObject({
			count: 1,
		});
		lifecycle.openPrivateQueues("a")[0]?.discard("all");
		await lifecycle.retireZeroClients();
		expect(mutate).not.toHaveBeenCalled();
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("counts drained edits before it trusts failed storage", async () => {
		const zero = client();
		let stored = 0;
		zero.mutate.mockImplementation(() => {
			stored++;
			return {
				client: Promise.resolve({ type: "success" }),
				server: new Promise<unknown>(() => {}),
			};
		});
		const { queue, gate, keys } = register("a", zero, {
			storageFailed: () => true,
			pendingMutations: async () => stored,
		});
		const held = gate.hold("Slow");
		queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
		const retiring = lifecycle.retireZeroClients();
		const blocked = expect(retiring).rejects.toMatchObject({ count: 1 });
		await settle();
		held.release();
		await blocked;
		expect(zero.close).not.toHaveBeenCalled();
		expect(queue.getSnapshot()).toMatchObject({ pending: 0, frozen: false });
		stored = 0;
		await lifecycle.retireZeroClients();
		expect(stored).toBe(0);
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("sends nothing twice when close fails and is retried", async () => {
		const zero = client();
		zero.close.mockRejectedValueOnce(new Error("storage unavailable"));
		const { queue, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		queue.enqueue(edits.list(newPrivateId()), keys);
		await expect(lifecycle.retireZeroClients()).rejects.toThrow("unavailable");
		// Zero keeps refusing edits until a close succeeds, so the queue does too.
		expect(queue.getSnapshot().frozen).toBe(true);
		await lifecycle.retireZeroClients();
		expect(mutate).toHaveBeenCalledOnce();
		expect(zero.close).toHaveBeenCalledTimes(2);
	});

	it("gives the next account's client nothing from the one before", async () => {
		const first = client();
		const old = register("a", first);
		const firstMutate = vi.spyOn(first, "mutate");
		const held = old.gate.hold("Slow");
		old.queue.enqueue(edits.list(newPrivateId(), "Slow"), old.keys);
		const second = { ...client(), userID: "b" };
		const secondMutate = vi.fn(second.mutate);
		second.mutate = secondMutate;
		const create = vi.fn(() => register("b", second));
		const retiring = old.owner.retire();
		const next = lifecycle.createAfterZeroRetirement("b", create, () => false);
		await settle();
		expect(create).not.toHaveBeenCalled();
		held.release();
		await retiring;
		const current = await next;
		expect(firstMutate).toHaveBeenCalledOnce();
		expect(secondMutate).not.toHaveBeenCalled();
		expect(() =>
			current?.queue.enqueue(edits.list(newPrivateId()), old.keys),
		).toThrow("wrong-account");
	});

	it("lets only the edit being handed over pass, and only once", async () => {
		const zero = client();
		const inner = zero.mutate;
		const { queue, gate, keys } = register("a", zero);
		const requests: unknown[] = [];
		const late: Promise<unknown>[] = [];
		const latched = zero.mutate as unknown as (request: unknown) => {
			client: Promise<unknown>;
		};
		Object.defineProperty(zero, "mutate", {
			value: (request: unknown) => {
				requests.push(request);
				late.push(latched({}).client);
				const result = latched(request);
				late.push(latched(request).client);
				return result;
			},
		});
		const held = gate.hold("Slow");
		queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
		const retiring = lifecycle.retireZeroClients();
		held.release();
		await retiring;
		late.push(latched(requests[0]).client);
		expect(inner).toHaveBeenCalledOnce();
		expect(await Promise.all(late)).toMatchObject(
			Array(3).fill({ type: "error" }),
		);
	});

	it.each([
		["before", 0, "local"],
		["after", 1, undefined],
	] as const)("knows whether Zero has the edit when a wrapper throws %s it", async (when, calls, reason) => {
		const zero = client();
		const inner = zero.mutate;
		const { queue, keys } = register("a", zero);
		const latched = zero.mutate as unknown as (request: unknown) => unknown;
		Object.defineProperty(zero, "mutate", {
			value: (request: unknown) => {
				if (when === "after") latched(request);
				throw new Error("wrapper failed");
			},
		});
		queue.enqueue(edits.list(newPrivateId()), keys);
		await queue.drain().catch(() => {});
		expect(queue.getSnapshot().failed?.reason).toBe(reason);
		expect(inner).toHaveBeenCalledTimes(calls);
	});

	it("does not hand an edit to Zero twice when the call comes back", async () => {
		const zero = client();
		const { queue, keys } = register("a", zero);
		const inner = vi.fn();
		const late: Promise<unknown>[] = [];
		const again = zero.mutate as unknown as (request: unknown) => {
			client: Promise<unknown>;
		};
		// Zero's own call reenters before it has returned anything.
		const outer = client();
		outer.mutate.mockImplementation(((request: unknown) => {
			inner();
			if (late.length === 0)
				late.push((outer.mutate as unknown as typeof again)(request).client);
			const result = Promise.resolve({ type: "success" });
			return { client: result, server: result };
		}) as never);
		expect(queue.getSnapshot().pending).toBe(0);
		const second = register("a", outer);
		second.queue.enqueue(edits.list(newPrivateId()), keys);
		await second.queue.drain();
		expect(inner).toHaveBeenCalledOnce();
		expect(await late[0]).toMatchObject({
			error: { message: "The edit was already sent" },
		});
	});

	describe("edits that cannot be saved", () => {
		// A client whose local store never opens: nothing it was asked settles.
		const stuckClient = () => {
			const never = new Promise<never>(() => {});
			return {
				...client(),
				mutate: vi.fn(() => ({ client: never, server: never })),
				pendingMutations: vi.fn(() => never as Promise<number>),
			};
		};
		const storageOf = (zero: { pendingMutations: () => Promise<number> }) => ({
			storageFailed: () => false,
			pendingMutations: zero.pendingMutations,
		});
		const late = async (ms: number) => {
			await vi.advanceTimersByTimeAsync(ms);
		};

		it.each([
			"private",
			"ordinary",
		] as const)("gives up on a store that never opens (%s), and drops the edits only when told", async (kind) => {
			const zero = stuckClient();
			const { queue, keys, onRetire } = register("a", zero, storageOf(zero));
			const sent = zero.mutate;
			if (kind === "private") {
				queue.enqueue(edits.list(newPrivateId(), "First"), keys);
				queue.enqueue(edits.list(newPrivateId(), "Second"), keys);
			} else {
				(zero.mutate as () => unknown)();
				(zero.mutate as () => unknown)();
			}
			await vi.waitFor(() => expect(sent).toHaveBeenCalled());
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let failure: unknown;
			try {
				const leaving = lifecycle.retireZeroClients().catch((error) => {
					failure = error;
				});
				await late(10_999);
				expect(failure).toBeUndefined();
				await late(1);
				await leaving;
			} finally {
				vi.useRealTimers();
			}
			expect(failure).toMatchObject({ count: 2 });
			expect(lifecycle.retirementErrorMessage(failure)).toContain("2");
			expect(zero.close).not.toHaveBeenCalled();
			expect(onRetire).not.toHaveBeenCalled();
			expect(lifecycle.heldEdits()).toMatchObject([{ userID: "a", stuck: 2 }]);
			const [shown] = lifecycle.heldEdits();
			expect(shown && lifecycle.discardStuckEdits(shown)).toBe(true);
			expect(onRetire).toHaveBeenCalledOnce();
			expect(lifecycle.heldEdits()).toEqual([]);
			await lifecycle.retireZeroClients();
		});

		it("keeps waiting for a slow commit while the store answers", async () => {
			const local = deferred<{ type: string }>();
			const zero = client();
			zero.mutate.mockReturnValueOnce({
				client: local.promise,
				server: new Promise<unknown>(() => {}),
			});
			register("a", zero, {
				storageFailed: () => false,
				pendingMutations: async () => 1,
			});
			zero.mutate();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const leaving = lifecycle.retireZeroClients();
			try {
				await late(60_000);
			} finally {
				vi.useRealTimers();
			}
			expect(zero.close).not.toHaveBeenCalled();
			expect(lifecycle.heldEdits()).toEqual([]);
			local.resolve({ type: "success" });
			await leaving;
			expect(zero.close).toHaveBeenCalledOnce();
		});

		// Runs `work` on a clock that only `late` moves.
		async function onFakeClock<T>(work: () => Promise<T>): Promise<T> {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			try {
				return await work();
			} finally {
				vi.useRealTimers();
			}
		}
		const outcomeOf = (work: Promise<unknown>) => {
			const outcome: { value?: unknown; error?: unknown } = {};
			work.then(
				(value) => Object.assign(outcome, { value: value ?? "done" }),
				(error: unknown) => Object.assign(outcome, { error }),
			);
			return outcome;
		};
		const never = new Promise<never>(() => {});

		it("calls edits unsynced when the store does not answer in time", async () => {
			const zero = stuckClient();
			register("a", zero, storageOf(zero));
			await onFakeClock(async () => {
				const unsynced = outcomeOf(lifecycle.hasUnsyncedEdits());
				await late(1_999);
				expect(unsynced).toEqual({});
				await late(1_001);
				expect(unsynced).toEqual({ value: true });
			});
		});

		it("lets go of a client without edits whose store never opens", async () => {
			const abandon = vi.fn();
			const zero = {
				...stuckClient(),
				storeState: "opening" as const,
				close: vi.fn(() => never),
				abandon,
			};
			const { owner, onRetire } = register("a", zero, storageOf(zero));
			await onFakeClock(async () => {
				const leaving = outcomeOf(owner.retire());
				const next = outcomeOf(
					lifecycle.createAfterZeroRetirement(
						"a",
						() => "next",
						() => false,
					),
				);
				await late(10_999);
				expect(leaving).toEqual({});
				expect(next).toEqual({});
				await late(1);
				expect(leaving).toEqual({ value: "done" });
				expect(next).toEqual({ value: "next" });
			});
			expect(abandon).toHaveBeenCalledOnce();
			expect(onRetire).toHaveBeenCalledOnce();
			expect(lifecycle.heldEdits()).toEqual([]);
		});

		it("never lets go of a store that opened, however long it takes to close", async () => {
			const closing = deferred<void>();
			const zero = {
				...client(),
				storeState: "opening" as "opening" | "open",
				close: vi.fn(() => closing.promise),
				abandon: vi.fn(),
			};
			register("a", zero, {
				storageFailed: () => false,
				pendingMutations: () => never,
			});
			await onFakeClock(async () => {
				const leaving = outcomeOf(lifecycle.retireZeroClients());
				await late(10_000);
				zero.storeState = "open";
				await late(60_000);
				expect(leaving).toEqual({});
				closing.resolve();
				await late(0);
				expect(leaving).toEqual({ value: "done" });
			});
			expect(zero.abandon).not.toHaveBeenCalled();
		});

		it.each([
			["failed", 1_000, { error: { count: 1 } }],
			["open", 60_000, {}],
		] as const)("tells a count that fails because the store %s", async (storeState, ms, expected) => {
			const zero = { ...stuckClient(), storeState };
			register("a", zero, {
				storageFailed: () => false,
				pendingMutations: async () => {
					throw new Error("cannot count");
				},
			});
			(zero.mutate as () => unknown)();
			await onFakeClock(async () => {
				const leaving = outcomeOf(lifecycle.retireZeroClients());
				await late(ms);
				expect(leaving).toMatchObject(expected);
				expect(Object.keys(leaving)).toEqual(Object.keys(expected));
			});
		});

		it("notices a private edit that was sealed after the store failed", async () => {
			const zero = { ...stuckClient(), storeState: "failed" as const };
			const { queue, gate, keys } = register("a", zero, storageOf(zero));
			const held = gate.hold("Slow");
			queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
			await onFakeClock(async () => {
				const leaving = outcomeOf(lifecycle.retireZeroClients());
				await late(5_000);
				expect(leaving).toEqual({});
				held.release();
				await vi.waitFor(() => expect(zero.mutate).toHaveBeenCalledOnce());
				await late(1_000);
				expect(leaving).toMatchObject({ error: { count: 1 } });
			});
		});

		it("leaves no timer or listener behind while a slow store answers", async () => {
			const zero = {
				...stuckClient(),
				pendingMutations: vi.fn(async () => 1),
			};
			const local = deferred<{ type: string }>();
			zero.mutate.mockReturnValueOnce({
				client: local.promise as Promise<never>,
				server: never,
			});
			register("a", zero, storageOf(zero));
			(zero.mutate as () => unknown)();
			const added = vi.spyOn(AbortSignal.prototype, "addEventListener");
			const removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
			const listening = () =>
				added.mock.calls.length - removed.mock.calls.length;
			try {
				await onFakeClock(async () => {
					const leaving = outcomeOf(lifecycle.retireZeroClients());
					await late(60_500);
					expect(leaving).toEqual({});
					expect(zero.pendingMutations.mock.calls.length).toBeGreaterThan(50);
					expect(vi.getTimerCount()).toBe(1);
					expect(listening()).toBe(1);
					local.resolve({ type: "success" });
					await late(0);
					expect(leaving).toEqual({ value: "done" });
					expect(vi.getTimerCount()).toBe(0);
					expect(listening()).toBe(0);
				});
			} finally {
				added.mockRestore();
				removed.mockRestore();
			}
		});

		it("settles a private edit Zero took but never answered when the client is dropped", async () => {
			const zero = stuckClient();
			const { queue, keys } = register("a", zero, storageOf(zero));
			const first = queue.enqueue(edits.list(newPrivateId(), "First"), keys);
			const second = queue.enqueue(edits.list(newPrivateId(), "Second"), keys);
			await vi.waitFor(() => expect(zero.mutate).toHaveBeenCalledOnce());
			expect(queue.getSnapshot()).toMatchObject({ pending: 2, unsent: 1 });
			await onFakeClock(async () => {
				void lifecycle.retireZeroClients().catch(() => {});
				await late(11_000);
			});
			const [shown] = lifecycle.heldEdits();
			expect(shown && lifecycle.discardStuckEdits(shown)).toBe(true);
			expect(queue.getSnapshot()).toMatchObject({ pending: 0, unsent: 0 });
			for (const { client, server } of [first, second]) {
				const settled = Promise.race([client, settle()]);
				expect(await settled).toMatchObject({ type: "error" });
				expect(await server).toMatchObject({ type: "error" });
			}
			expect(() => queue.enqueue(edits.list(newPrivateId()), keys)).toThrow(
				"frozen",
			);
		});

		it("counts what leaving would lose as it changes", async () => {
			const zero = stuckClient();
			const { queue, keys } = register("a", zero, storageOf(zero));
			const edit = zero.mutate as () => unknown;
			edit();
			await onFakeClock(async () => {
				void lifecycle.retireZeroClients().catch(() => {});
				await late(11_000);
			});
			const [shown] = lifecycle.heldEdits();
			expect(shown).toMatchObject({ stuck: 1 });
			edit();
			expect(lifecycle.heldEdits()).toMatchObject([{ stuck: 2 }]);
			queue.enqueue(edits.list(newPrivateId()), keys);
			expect(lifecycle.heldEdits()).toMatchObject([{ stuck: 3 }]);
			expect(lifecycle.heldEdits()).not.toContain(shown);
		});

		it("drops discarded edits even if the client never finishes", async () => {
			const zero = {
				...stuckClient(),
				storeState: "open" as const,
				abandon: vi.fn(),
			};
			const { onRetire } = register("a", zero, {
				storageFailed: () => false,
				pendingMutations: async () => 1,
			});
			(zero.mutate as () => unknown)();
			await onFakeClock(async () => {
				const discarding = outcomeOf(lifecycle.discardZeroClients("a"));
				await late(5_000);
				expect(discarding).toEqual({ value: "done" });
			});
			expect(zero.abandon).toHaveBeenCalledOnce();
			expect(onRetire).toHaveBeenCalledOnce();
			await lifecycle.retireZeroClients();
		});

		it("gives a slow store time to answer", async () => {
			const local = deferred<{ type: string }>();
			const zero = client();
			zero.mutate.mockReturnValueOnce({
				client: local.promise,
				server: never,
			});
			register("a", zero, {
				storageFailed: () => false,
				pendingMutations: () =>
					new Promise((resolve) => setTimeout(() => resolve(1), 8_000)),
			});
			zero.mutate();
			await onFakeClock(async () => {
				const leaving = outcomeOf(lifecycle.retireZeroClients());
				await late(60_000);
				expect(leaving).toEqual({});
				local.resolve({ type: "success" });
				await late(0);
				expect(leaving).toEqual({ value: "done" });
			});
		});

		it("refuses to leave when a failed store does not say what is pending", async () => {
			const zero = client();
			register("a", zero, {
				storageFailed: () => true,
				pendingMutations: () => never,
			});
			await onFakeClock(async () => {
				const leaving = outcomeOf(lifecycle.retireZeroClients());
				await late(11_000);
				expect(leaving).toHaveProperty("error");
			});
			expect(zero.close).not.toHaveBeenCalled();
		});

		it("shows a failed edit at once, also after its page is gone", async () => {
			const zero = client();
			const { owner, queue, gate, keys } = register("a", zero);
			const changed = vi.fn();
			const unsubscribe = lifecycle.subscribeToHeldEdits(changed);
			gate.hold("Broken").fail();
			queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
			await vi.waitFor(() =>
				expect(lifecycle.heldEdits()).toMatchObject([
					{ userID: "a", pending: 1, stuck: 0, failed: { reason: "seal" } },
				]),
			);
			expect(changed).toHaveBeenCalledOnce();
			await expect(owner.retire()).rejects.toMatchObject({ count: 1 });
			expect(lifecycle.heldEdits()).toHaveLength(1);
			lifecycle.heldEdits()[0]?.queue?.discard("first");
			expect(lifecycle.heldEdits()).toEqual([]);
			unsubscribe();
			await lifecycle.retireZeroClients();
		});

		it("shows an edit that is still sealing once leaving gave up on it", async () => {
			const zero = client();
			const { queue, gate, keys } = register("a", zero);
			const held = gate.hold("Slow");
			queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
			expect(lifecycle.heldEdits()).toEqual([]);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const leaving = lifecycle.retireZeroClients().catch(() => {});
				await late(10_000);
				await leaving;
			} finally {
				vi.useRealTimers();
			}
			expect(lifecycle.heldEdits()).toMatchObject([
				{ pending: 1, failed: null, stuck: 0 },
			]);
			held.release();
			await vi.waitFor(() => expect(lifecycle.heldEdits()).toEqual([]));
			await lifecycle.retireZeroClients();
		});

		it("saves the accepted edits for an exit that keeps the client open", async () => {
			const zero = client();
			const { queue, gate, keys } = register("a", zero);
			const mutate = vi.spyOn(zero, "mutate");
			queue.enqueue(edits.list(newPrivateId()), keys);
			await lifecycle.saveAcceptedEdits();
			expect(mutate).toHaveBeenCalledOnce();
			expect(zero.close).not.toHaveBeenCalled();
			expect(queue.getSnapshot()).toMatchObject({ pending: 0, frozen: false });
			gate.hold("Broken").fail();
			queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
			await expect(lifecycle.saveAcceptedEdits()).rejects.toMatchObject({
				cause: { count: 1 },
			});
			expect(queue.getSnapshot()).toMatchObject({ pending: 1, frozen: false });
			queue.discard("all");
			await lifecycle.retireZeroClients();
		});
	});

	it("lets a subscriber ask for retirement from both notifications", async () => {
		const zero = client();
		const { owner, queue, gate, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		const held = gate.hold("Broken");
		held.fail();
		queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
		await expect(queue.drain()).rejects.toMatchObject({ count: 1 });
		const seen: [boolean, Promise<void>][] = [];
		let busy = false;
		queue.subscribe(() => {
			const { frozen } = queue.getSnapshot();
			if (busy || seen.some(([before]) => before === frozen)) return;
			busy = true;
			if (!frozen) held.clear();
			seen.push([
				frozen,
				frozen ? owner.retire() : lifecycle.retireZeroClients(),
			]);
			busy = false;
		});
		const first = owner.retire();
		expect(seen).toEqual([[true, first]]);
		await expect(first).rejects.toMatchObject({ count: 1 });
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		// The second attempt keeps its own hold and finishes the job.
		expect(queue.getSnapshot().frozen).toBe(true);
		await seen[1]?.[1];
		expect(queue.getSnapshot().frozen).toBe(true);
		expect(mutate).toHaveBeenCalledOnce();
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("stops waiting for a seal after ten seconds", async () => {
		const zero = client();
		const { queue, gate, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		const held = gate.hold("Stuck");
		queue.enqueue(edits.list(newPrivateId(), "Stuck"), keys);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const settled = vi.fn();
			const retiring = lifecycle.retireZeroClients().catch(settled);
			await vi.advanceTimersByTimeAsync(9_999);
			expect(settled).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await retiring;
			expect(settled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					name: "PrivateEditsUnsavedError",
					count: 1,
				}),
			);
		} finally {
			vi.useRealTimers();
		}
		expect(zero.close).not.toHaveBeenCalled();
		expect(queue.getSnapshot()).toMatchObject({ pending: 1, frozen: false });
		await expect(zero.mutate().client).resolves.toMatchObject({
			type: "success",
		});
		mutate.mockClear();
		expect(queue.discard("first")).toBe(1);
		await lifecycle.retireZeroClients();
		held.release();
		await settle();
		expect(mutate).not.toHaveBeenCalled();
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("keeps waiting for a local commit after the ten seconds", async () => {
		const local = deferred<{ type: string }>();
		const zero = client();
		zero.mutate.mockReturnValueOnce({
			client: local.promise,
			server: new Promise<unknown>(() => {}),
		});
		const { queue, keys } = register("a", zero);
		const mutate = vi.spyOn(zero, "mutate");
		queue.enqueue(edits.list(newPrivateId()), keys);
		await vi.waitFor(() => expect(mutate).toHaveBeenCalledOnce());
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const settled = vi.fn();
		const retiring = lifecycle.retireZeroClients();
		void retiring.then(settled, settled);
		try {
			await vi.advanceTimersByTimeAsync(60_000);
		} finally {
			vi.useRealTimers();
		}
		expect(settled).not.toHaveBeenCalled();
		local.resolve({ type: "success" });
		await retiring;
		expect(zero.close).toHaveBeenCalledOnce();
	});

	it("notices an edit that reached Zero while its queue was counted", async () => {
		const zero = client();
		const count = deferred<number>();
		const { queue, keys } = register("a", zero, {
			storageFailed: () => false,
			pendingMutations: () => count.promise,
		});
		const unsynced = lifecycle.hasUnsyncedEdits(0);
		queue.enqueue(edits.list(newPrivateId()), keys);
		await queue.drain();
		expect(queue.getSnapshot().pending).toBe(0);
		count.resolve(0); // Counted before the edit arrived.
		expect(await unsynced).toBe(true);
	});

	it("reports edits that are still sealing as unsynced", async () => {
		const zero = client();
		const { queue, gate, keys } = register("a", zero, {
			storageFailed: () => false,
			pendingMutations: async () => 0,
		});
		expect(await lifecycle.hasUnsyncedEdits(0)).toBe(false);
		const held = gate.hold("Slow");
		queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
		expect(await lifecycle.hasUnsyncedEdits(0)).toBe(true);
		held.release();
		await queue.drain();
		expect(await lifecycle.hasUnsyncedEdits(0)).toBe(false);
	});

	it("drains while an export waits for the same edits", async () => {
		const answer = deferred<unknown>();
		const zero = client();
		zero.mutate.mockImplementation(() => ({
			client: Promise.resolve({ type: "success" }),
			server: answer.promise,
		}));
		const { queue, gate, keys } = register("a", zero);
		const entries = new Map<string, string>();
		const boundary = createExportBoundary({
			userID: "a",
			clientID: "c",
			isConnected: () => true,
			storage: {
				get length() {
					return entries.size;
				},
				key: (index) => [...entries.keys()][index] ?? null,
				getItem: (key) => entries.get(key) ?? null,
				setItem: (key, value) => void entries.set(key, value),
				removeItem: (key) => void entries.delete(key),
				clear: () => entries.clear(),
			},
		});
		const tracker = createSyncTracker();
		trackMutations(zero, tracker);
		const tracked = zero.mutate as unknown as (request: unknown) => {
			client: Promise<unknown>;
			server: Promise<unknown>;
		};
		Object.defineProperty(zero, "mutate", {
			value: (request: unknown) =>
				boundary.wrapMutation(() => tracked(request)),
		});
		const held = gate.hold("Slow");
		queue.enqueue(edits.list(newPrivateId()), keys);
		queue.enqueue(edits.list(newPrivateId(), "Slow"), keys);
		await vi.waitFor(() => expect(boundary.getSnapshot().pending).toBe(1));
		const exporting = boundary.waitForSaved({
			signal: new AbortController().signal,
		});
		const retiring = lifecycle.retireZeroClients();
		held.release();
		await retiring;
		// Both went through the wrappers the other edits use.
		expect(boundary.getSnapshot().pending).toBe(2);
		expect(tracker.getSnapshot().pending).toBe(2);
		answer.resolve({ type: "success" });
		await expect(exporting).resolves.toBe(true);
	});

	it("leaves a navigation's hold in place when retirement fails", async () => {
		const zero = client();
		const { queue, gate, keys } = register("a", zero);
		const navigation = queue.freeze();
		await expect(queue.drain()).resolves.toBeUndefined();
		expect(queue.getSnapshot().frozen).toBe(true);
		navigation.resume();
		gate.hold("Broken").fail();
		queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
		const second = queue.freeze();
		await expect(lifecycle.retireZeroClients()).rejects.toMatchObject({
			count: 1,
		});
		expect(queue.getSnapshot().frozen).toBe(true);
		second.resume();
		expect(queue.getSnapshot().frozen).toBe(false);
	});
});
