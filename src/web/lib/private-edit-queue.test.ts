import { afterEach, expect, it, vi } from "vitest";
import {
	deriveTextKey,
	openText,
	type SealedTextField,
} from "../../domain/e2e/text.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { zql } from "../../zero/schema.gen.ts";
import {
	createPrivateQueue,
	type Mutation,
	type PrivateEdit,
	PrivateEditRefusedError,
	PrivateEditsUnsavedError,
} from "./private-edit-queue.ts";
import {
	edits,
	gatedSeal,
	offlineZero,
	recordMutations,
	settle,
	unlocked,
	workspaceId,
} from "./private-queue.test-util.ts";

const open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(open.splice(0).map((zero) => zero.close()));
});

async function setup() {
	const { zero } = await offlineZero();
	open.push(zero);
	const sent = recordMutations(zero);
	const gate = gatedSeal();
	const queue = createPrivateQueue({
		userId: "a",
		mutate: (request) =>
			(zero.mutate as unknown as (request: unknown) => Mutation)(request),
		seal: gate.seal,
	});
	return { zero, sent, gate, queue, ...unlocked() };
}

const names = (sent: { name: string }[]) => sent.map(({ name }) => name);
const ok = { type: "success" };
const failure = (type: string) => ({
	type: "error",
	error: { type, message: "x" },
});
const never = new Promise<unknown>(() => {});
const readable = async (
	value: unknown,
	field: SealedTextField,
	id: string,
	keyVersion = 1,
) =>
	openText(
		String(value),
		await deriveTextKey(
			new Uint8Array(32).fill(keyVersion),
			workspaceId,
			keyVersion,
		),
		field,
		id,
	);

it("keeps the order when a long note seals slower than the edits behind it", async () => {
	const { zero, sent, gate, queue, keys } = await setup();
	const [listId, taskId] = [newPrivateId(), newPrivateId()];
	queue.enqueue(edits.list(listId), keys);
	queue.enqueue(edits.task(taskId, listId), keys);
	await queue.drain();

	const long = "long canary ".repeat(1000);
	const held = gate.hold(long);
	queue.enqueue(edits.notes(taskId, long), keys);
	const last = queue.enqueue(edits.notes(taskId, "short canary"), keys);
	await settle();
	expect(sent).toHaveLength(2);
	expect(queue.getSnapshot()).toMatchObject({ pending: 2, failed: null });

	held.release();
	await queue.drain();
	expect(await last.client).toMatchObject(ok);
	expect(names(sent).slice(2)).toEqual([
		"privateTask.update",
		"privateTask.update",
	]);
	expect(await readable(sent[2]?.args.notes, "task.notes", taskId)).toBe(long);
	const stored = await zero.run(zql.task.where("id", taskId).one());
	expect(await readable(stored?.notes, "task.notes", taskId)).toBe(
		"short canary",
	);
	expect(JSON.stringify([sent, stored])).not.toContain("canary");
	expect(queue.getSnapshot()).toEqual({
		pending: 0,
		failed: null,
		frozen: false,
	});
});

it("sends a create before the move that needs it", async () => {
	const { zero, sent, gate, queue, keys } = await setup();
	const [from, to, taskId] = [newPrivateId(), newPrivateId(), newPrivateId()];
	const held = gate.hold("Slow");
	queue.enqueue(edits.list(from), keys);
	queue.enqueue(edits.list(to), keys);
	queue.enqueue(edits.task(taskId, from, "Slow"), keys);
	const move = queue.enqueue(edits.move(taskId, to), keys);
	await settle();
	expect(names(sent)).toEqual(["privateList.create", "privateList.create"]);
	held.release();
	expect(await move.client).toMatchObject(ok);
	expect(names(sent).slice(2)).toEqual([
		"privateTask.create",
		"privateTask.move",
	]);
	expect(await zero.run(zql.task.where("id", taskId).one())).toMatchObject({
		listId: to,
	});
});

it("seals what was accepted, with the key that was active then, even after a lock", async () => {
	const { sent, gate, queue, keys, lock, reads } = await setup();
	const [listId, otherId] = [newPrivateId(), newPrivateId()];
	const held = gate.hold("First");
	const first = edits.list(listId, "First");
	queue.enqueue(first, keys);
	const second = edits.list(otherId, "Second");
	queue.enqueue(second, keys);
	second.text.title = "Changed later";
	second.args.sortKey = "a9";
	expect(reads()).toBe(2);
	lock();
	expect(() => queue.enqueue(edits.list(newPrivateId()), keys)).toThrow(
		"locked",
	);
	held.release();
	await queue.drain();
	expect(reads()).toBe(3);
	expect(sent).toHaveLength(2);
	expect(sent[1]?.args).toMatchObject({ sortKey: "a0", keyVersion: 1 });
	expect(await readable(sent[0]?.args.title, "list.title", listId)).toBe(
		"First",
	);
	expect(await readable(sent[1]?.args.title, "list.title", otherId)).toBe(
		"Second",
	);
});

it("keeps the key version of an edit that waits through a rotation", async () => {
	const { sent, gate, queue, keys } = await setup();
	const [first, second] = [newPrivateId(), newPrivateId()];
	const held = gate.hold("Old");
	queue.enqueue(edits.list(first, "Old"), keys);
	queue.enqueue(edits.list(second, "New"), unlocked("a", 2).keys);
	held.release();
	await queue.drain();
	expect(sent.map(({ args }) => args.keyVersion)).toEqual([1, 2]);
	expect(await readable(sent[1]?.args.title, "list.title", second, 2)).toBe(
		"New",
	);
});

it("refuses an edit it cannot send, without repeating its text", async () => {
	const { sent, queue, keys, lock } = await setup();
	const id = newPrivateId();
	const list = edits.list(id, "canary");
	const reason = (edit: unknown, by = keys) => {
		try {
			queue.enqueue(edit as PrivateEdit, by);
		} catch (error) {
			expect(error).toBeInstanceOf(PrivateEditRefusedError);
			expect(String(error)).not.toContain("canary");
			return (error as PrivateEditRefusedError).reason;
		}
		return undefined;
	};
	const titled = (title: unknown) => ({ ...list, text: { title } });
	expect(reason(list, unlocked("b").keys)).toBe("wrong-account");
	expect(
		reason({ ...list, args: { ...list.args, title: "canary" }, text: {} }),
	).toBe("invalid");
	expect(reason({ ...list, args: { ...list.args, title: "canary" } })).toBe(
		"invalid",
	);
	expect(reason({ ...list, args: { ...list.args, sortKey: "?" } })).toBe(
		"invalid",
	);
	expect(reason({ ...list, args: { ...list.args, more: 1 } })).toBe("invalid");
	expect(reason(titled("canary \ud800"))).toBe("invalid");
	expect(reason(titled("  "))).toBe("invalid");
	expect(reason(titled(7))).toBe("invalid");
	expect(reason(titled("canary".repeat(100)))).toBe("too-long");
	const hold = queue.freeze();
	expect(reason(list)).toBe("frozen");
	hold.resume();
	lock();
	expect(reason(list)).toBe("locked");
	await settle();
	expect(sent).toEqual([]);
	expect(queue.getSnapshot().pending).toBe(0);
});

it("stops at a failed seal, keeps the values, and sends each edit once on retry", async () => {
	const { sent, gate, queue, keys, lock } = await setup();
	const [listId, taskId] = [newPrivateId(), newPrivateId()];
	const held = gate.hold("Broken");
	const create = queue.enqueue(edits.list(listId, "Broken"), keys);
	const behind = queue.enqueue(edits.task(taskId, listId, "Behind"), keys);
	const settled = vi.fn();
	void create.client.then(settled);
	held.fail();
	await expect(queue.drain()).rejects.toEqual(new PrivateEditsUnsavedError(2));
	expect(queue.getSnapshot()).toEqual({
		pending: 2,
		failed: { workspaceId, id: listId, reason: "seal" },
		frozen: false,
	});
	expect(JSON.stringify(queue.getSnapshot())).not.toContain("Broken");
	expect(queue.unsaved()).toMatchObject([
		{ text: { title: "Broken" } },
		{ text: { title: "Behind" } },
	]);
	expect(sent).toEqual([]);
	expect(settled).not.toHaveBeenCalled();

	lock();
	held.clear();
	expect(queue.retry()).toBe(true);
	expect(queue.retry()).toBe(false);
	await queue.drain();
	expect(await create.client).toMatchObject(ok);
	expect(await behind.client).toMatchObject(ok);
	expect(names(sent)).toEqual(["privateList.create", "privateTask.create"]);
	expect(queue.unsaved()).toEqual([]);
});

it("sends nothing when sealing returns readable text", async () => {
	const mutate = vi.fn(() => ({ client: never, server: never }));
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		seal: async (text) => text,
	});
	queue.enqueue(edits.list(newPrivateId(), "canary"), unlocked().keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.getSnapshot().failed?.reason).toBe("seal");
	expect(mutate).not.toHaveBeenCalled();
});

it("stops when Zero refuses an edit locally, and goes on only after a discard", async () => {
	const { sent, queue, keys } = await setup();
	const [missing, listId] = [newPrivateId(), newPrivateId()];
	const orphan = queue.enqueue(edits.notes(missing, "kept"), keys);
	const behind = queue.enqueue(edits.list(listId), keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.getSnapshot().failed).toEqual({
		workspaceId,
		id: missing,
		reason: "local",
	});
	expect(queue.unsaved()[0]?.text).toEqual({ notes: "kept" });
	// Zero stored nothing, so the same sealed bytes may go again.
	await expect(queue.drain({ retryFailed: true })).rejects.toThrow();
	expect(names(sent)).toEqual(["privateTask.update", "privateTask.update"]);
	expect(sent[1]?.args).toEqual(sent[0]?.args);

	queue.discard("failed");
	expect(await orphan.client).toMatchObject({ error: { type: "zero" } });
	expect(await orphan.server).toMatchObject({ error: { type: "zero" } });
	expect(await behind.client).toMatchObject(ok);
	await queue.drain();
	expect(names(sent)).toHaveLength(3);
});

it("drops everything unsaved on request", async () => {
	const { sent, gate, queue, keys } = await setup();
	gate.hold("Broken").fail();
	const first = queue.enqueue(edits.list(newPrivateId(), "Broken"), keys);
	const second = queue.enqueue(edits.list(newPrivateId()), keys);
	queue.discard("all"); // Nothing has failed yet: no effect.
	expect(queue.getSnapshot().pending).toBe(2);
	await expect(queue.drain()).rejects.toThrow();
	queue.discard("all");
	await queue.drain();
	expect(await first.client).toMatchObject({ type: "error" });
	expect(await second.client).toMatchObject({ type: "error" });
	expect(sent).toEqual([]);
});

it.each([
	[
		"an error after Zero stored it",
		() => Promise.resolve(failure("app")),
		never,
	],
	[
		"an error while the connection drops",
		() => Promise.resolve(failure("app")),
		Promise.resolve(failure("zero")),
	],
	["an unknown answer", () => Promise.resolve({}), never],
	["a rejection", () => Promise.reject(new Error("x")), never],
])("never sends an edit again after %s", async (_, client, server) => {
	const mutate = vi.fn(() => ({ client: client(), server }));
	const queue = createPrivateQueue({ userId: "a", mutate });
	queue.enqueue(edits.list(newPrivateId()), unlocked().keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.getSnapshot().failed?.reason).toBe("uncertain");
	expect(queue.retry()).toBe(false);
	await expect(queue.drain({ retryFailed: true })).rejects.toThrow();
	expect(mutate).toHaveBeenCalledOnce();
	expect(queue.unsaved()).toHaveLength(1);
	queue.discard("failed");
	await queue.drain();
	expect(mutate).toHaveBeenCalledOnce();
});

it("does not wait for the server, and passes its answer on", async () => {
	const answers = [
		Promise.withResolvers<unknown>(),
		Promise.withResolvers<unknown>(),
	];
	let calls = 0;
	const queue = createPrivateQueue({
		userId: "a",
		mutate: () => ({
			client: Promise.resolve(ok),
			server: answers[calls++]?.promise ?? never,
		}),
	});
	const { keys } = unlocked();
	const first = queue.enqueue(edits.list(newPrivateId()), keys);
	queue.enqueue(edits.list(newPrivateId()), keys);
	await queue.drain();
	expect(calls).toBe(2);
	answers[0]?.resolve(failure("app"));
	expect(await first.server).toEqual(failure("app"));
	expect(queue.getSnapshot().failed).toBeNull();
});

it("survives listeners that add edits or throw while one is being sent", async () => {
	const { keys } = unlocked();
	const results: unknown[] = [failure("zero"), ok, ok, ok];
	const [first, added] = [newPrivateId(), newPrivateId()];
	const ids: unknown[] = [];
	const mutate = vi.fn((request: unknown) => {
		ids.push((request as { args: { id: string } }).args.id);
		if (ids.length === 2) queue.enqueue(edits.list(added), keys);
		const result = Promise.resolve(results[mutate.mock.calls.length - 1]);
		return { client: result, server: result };
	});
	const queue = createPrivateQueue({ userId: "a", mutate });
	const report = vi.spyOn(console, "error").mockImplementation(() => {});
	queue.subscribe(() => {
		throw new Error("broken view");
	});
	queue.enqueue(edits.list(first), keys);
	await expect(queue.drain()).rejects.toThrow();
	queue.retry();
	await queue.drain();
	expect(ids).toEqual([first, first, added]);
	expect(report).toHaveBeenCalled();
	report.mockRestore();
});

it("sends an edit added the moment the one before it was saved", async () => {
	const { sent, queue, keys } = await setup();
	const done = Promise.withResolvers<void>();
	let left = 5;
	const next = () => {
		if (left-- === 0) return done.resolve();
		void queue.enqueue(edits.list(newPrivateId()), keys).client.then(next);
	};
	next();
	await done.promise;
	await queue.drain();
	expect(sent).toHaveLength(5);
});

it("sends an edit added just after the queue ran empty", async () => {
	const { sent, queue, keys } = await setup();
	const added = Promise.withResolvers<unknown>();
	const stop = queue.subscribe(() => {
		if (queue.getSnapshot().pending > 0) return;
		stop();
		queueMicrotask(() =>
			added.resolve(queue.enqueue(edits.list(newPrivateId()), keys).client),
		);
	});
	queue.enqueue(edits.list(newPrivateId()), keys);
	expect(await added.promise).toMatchObject(ok);
	expect(sent).toHaveLength(2);
});

it("stays frozen until every hold is released", async () => {
	const { queue, keys } = await setup();
	const [one, two] = [queue.freeze(), queue.freeze()];
	one.resume();
	one.resume();
	expect(queue.getSnapshot().frozen).toBe(true);
	expect(() => queue.enqueue(edits.list(newPrivateId()), keys)).toThrow(
		"frozen",
	);
	two.resume();
	queue.enqueue(edits.list(newPrivateId()), keys);
	await queue.drain();
});
