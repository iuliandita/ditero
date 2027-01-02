import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LazyStore } from "../../../node_modules/@rocicorp/zero/out/replicache/src/dag/lazy-store.js";
import { SubscriptionsManagerImpl } from "../../../node_modules/@rocicorp/zero/out/replicache/src/subscriptions.js";
import {
	deriveTextKey,
	openText,
	type SealedTextField,
	sealText,
} from "../../domain/e2e/text.ts";
import { occurrenceOf } from "../../domain/occurrence.ts";
import {
	type PrivateMutationName,
	parsePrivateEdit,
	privateMutationInputs,
} from "../../domain/private-mutation-input.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mutators } from "../../zero/mutators.ts";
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

async function setup(options?: Parameters<typeof offlineZero>[1]) {
	const { zero } = await offlineZero("a", options);
	open.push(zero);
	const sent = recordMutations(zero);
	const gate = gatedSeal();
	const queue = createPrivateQueue({
		userId: "a",
		mutate: (request) =>
			(zero.mutate as unknown as (request: unknown) => Mutation)(request),
		isStored: (args) => zero.hasStoredMutation(args),
		mark: () => true,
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
		unsent: 0,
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
	// Shaped like sealed text, but nothing here sealed it.
	const envelope = `dtxt1.1.${btoa("canary".repeat(20)).slice(0, 123)}`;
	for (const column of ["title", "notes", "quantity"])
		expect(
			reason({ ...list, args: { ...list.args, [column]: envelope } }),
		).toBe("invalid");
	const task = edits.task(id, newPrivateId(), "Task");
	expect(reason({ ...task, args: { ...task.args, notes: envelope } })).toBe(
		"invalid",
	);
	for (const edit of [task, list])
		expect(reason({ ...edit, args: { ...edit.args, actedAt: 1 } })).toBe(
			"invalid",
		);
	expect(reason({ ...list, text: { title: "x", sortKey: "a0" } })).toBe(
		"invalid",
	);
	for (const quantity of ["canary", "0", "1234567", "1,2345"])
		expect(reason({ ...task, text: { title: "Task", quantity } })).toBe(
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

// Built in every case: two lists, a repeating task and a habit.
const [listId, habitsId, taskId, habitId, newId] = Array.from(
	{ length: 5 },
	newPrivateId,
) as [string, string, string, string, string];
const day = { workspaceId, habitId, date: "2027-01-02" };
const first = { consumed: 0, start: Date.UTC(2027, 0, 2) };
const today = { consumed: 0, start: null };
const everyEdit: { [Name in PrivateMutationName]: PrivateEdit<Name> } = {
	"privateList.create": edits.list(newId),
	"privateList.update": {
		name: "privateList.update",
		args: { workspaceId, id: listId, completedDisplay: "hide" },
		text: { title: "Renamed" },
	},
	"privateList.delete": {
		name: "privateList.delete",
		args: { workspaceId, id: listId },
	},
	"privateTask.create": edits.task(newId, listId, "Task", "Notes"),
	"privateTask.update": edits.notes(taskId, "Notes"),
	"privateTask.move": edits.move(taskId, habitsId),
	"privateTask.delete": {
		name: "privateTask.delete",
		args: { workspaceId, id: taskId },
	},
	"privateTask.complete": edits.complete(taskId, first),
	"privateTask.skipOccurrence": {
		name: "privateTask.skipOccurrence",
		args: { workspaceId, id: taskId, occurrence: first },
	},
	"privateHabit.log": {
		name: "privateHabit.log",
		args: { ...day, status: "done" },
	},
	"privateHabit.unlog": { name: "privateHabit.unlog", args: day },
};

it.each(
	Object.keys(privateMutationInputs) as PrivateMutationName[],
)("sends %s in the form its mutator takes", async (name) => {
	const { sent, queue, keys } = await setup();
	const list = edits.list(habitsId, "Habits");
	queue.enqueue(edits.list(listId), keys);
	queue.enqueue({ ...list, args: { ...list.args, kind: "habits" } }, keys);
	queue.enqueue(edits.task(taskId, listId), keys);
	queue.enqueue(
		{
			name: "privateTask.update",
			args: {
				workspaceId,
				id: taskId,
				dueAt: first.start,
				rrule: "FREQ=DAILY;INTERVAL=1",
			},
		},
		keys,
	);
	queue.enqueue(edits.task(habitId, habitsId, "Habit"), keys);
	await queue.drain();
	expect(sent).toHaveLength(5);

	const edit = everyEdit[name];
	expect(await queue.enqueue(edit, keys).client).toEqual(ok);
	expect(sent[5]?.name).toBe(name);
	expect(sent[5]?.args).toMatchObject(edit.args);
	expect(parsePrivateEdit(name, sent[5]?.args)).toEqual(sent[5]?.args);
});

it.each([
	"complete",
	"skipOccurrence",
] as const)("takes a double tap as one %s while an earlier edit is still sealing", async (action) => {
	const { zero, gate, queue, keys } = await setup();
	const read = async () => {
		const row = await zero.run(zql.task.where("id", taskId).one());
		if (!row) throw new Error("no task");
		return row;
	};
	const tap = async () =>
		queue.enqueue(
			{
				name: `privateTask.${action}`,
				args: {
					workspaceId,
					id: taskId,
					occurrence: occurrenceOf(await read()) ?? first,
				},
			},
			keys,
		);
	queue.enqueue(edits.list(listId), keys);
	queue.enqueue(edits.task(taskId, listId), keys);
	queue.enqueue(
		{
			name: "privateTask.update",
			args: {
				workspaceId,
				id: taskId,
				dueAt: first.start,
				rrule: "FREQ=DAILY;INTERVAL=1",
			},
		},
		keys,
	);
	await queue.drain();
	const held = gate.hold("Slow");
	queue.enqueue(edits.notes(taskId, "Slow"), keys);
	await tap();
	const second = await tap();
	held.release();
	await queue.drain();
	expect(await second.client).toEqual(ok);
	expect(await read()).toMatchObject({
		recurrenceConsumed: 1,
		dueAt: first.start + 86_400_000,
	});
	// Once the first tap shows, another one is for the next day.
	await tap();
	await queue.drain();
	expect((await read()).recurrenceConsumed).toBe(2);
});

it("names the habit when its log cannot be saved", async () => {
	const { queue, keys } = await setup();
	queue.enqueue(everyEdit["privateHabit.log"], keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.getSnapshot().failed).toEqual({
		workspaceId,
		id: habitId,
		reason: "refused",
	});
});

describe("the time of an action", () => {
	const noon = Date.UTC(2027, 0, 2, 12);
	const hour = 3_600_000;
	// Only the clock: Zero and the queue still need real timers.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: noon });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("is when the edit was accepted, whatever the clock does before it is sealed", async () => {
		const { sent, gate, queue, keys } = await setup();
		queue.enqueue(edits.list(listId), keys);
		const held = gate.hold("Slow");
		queue.enqueue(edits.task(taskId, listId, "Slow"), keys);
		vi.setSystemTime(noon - hour);
		queue.enqueue(edits.complete(taskId), keys);
		await settle();
		vi.setSystemTime(noon + hour);
		held.release();
		await queue.drain();
		expect(sent.map(({ args }) => args.actedAt)).toEqual([
			undefined,
			noon,
			noon - hour,
		]);
	});

	it.each([
		["the seal failed", "seal"],
		["the key could not be derived", "key"],
		["Zero could not store it", "zero"],
	])("stays the same in a retry much later, after %s", async (_, broken) => {
		const { sent, gate, queue, keys } = await setup();
		queue.enqueue(edits.list(listId), keys);
		await queue.drain();
		const held = gate.hold("Task");
		if (broken === "seal") held.fail();
		else held.release();
		const derive = vi.spyOn(crypto.subtle, "deriveKey");
		if (broken === "key") derive.mockRejectedValueOnce(new Error("no key"));
		const write = vi.spyOn(LazyStore.prototype, "write");
		if (broken === "zero") write.mockRejectedValueOnce(new Error("no write"));
		try {
			queue.enqueue(edits.task(taskId, listId), keys);
			await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
			expect(queue.getSnapshot().failed?.reason).toBe(
				broken === "zero" ? "local" : "seal",
			);
			held.clear();
			vi.setSystemTime(noon + 30 * 24 * hour);
			expect(queue.retry(unlocked("a", 2).keys)).toBe(true);
			await queue.drain();
		} finally {
			derive.mockRestore();
			write.mockRestore();
		}
		expect(sent.at(-1)?.args).toMatchObject({
			id: taskId,
			actedAt: noon,
			keyVersion: broken === "key" ? 2 : 1,
		});
	});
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
		unsent: 2,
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
		isStored: () => false,
		mark: () => true,
		seal: async (text) => text,
	});
	queue.enqueue(edits.list(newPrivateId(), "canary"), unlocked().keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.getSnapshot().failed?.reason).toBe("seal");
	expect(mutate).not.toHaveBeenCalled();
});

const yearly = {
	name: "privateTask.update" as const,
	args: {
		workspaceId,
		id: taskId,
		dueAt: Date.UTC(2027, 1, 10),
		// February never has a 31st.
		rrule: "FREQ=MONTHLY;INTERVAL=12;BYMONTHDAY=31",
	},
};
it.each<[string, PrivateEdit, PrivateEdit[]?]>([
	[
		"in a workspace of someone else",
		{
			name: "privateList.delete",
			args: { workspaceId: newPrivateId(), id: listId },
		},
	],
	[
		"of a list that is gone",
		{ ...everyEdit["privateList.delete"], args: { workspaceId, id: newId } },
	],
	["of a task that is gone", edits.notes(newId, "kept")],
	["that creates a row twice", edits.list(habitsId)],
	["that would reopen a finished task", yearly, [edits.complete(taskId)]],
	[
		"to complete a task without a next date",
		edits.complete(taskId, { consumed: 0, start: yearly.args.dueAt }),
		[yearly],
	],
	["to complete a habit as a task", edits.complete(habitId, today)],
	[
		"to skip a habit as a task",
		{
			name: "privateTask.skipOccurrence",
			args: { workspaceId, id: habitId, occurrence: today },
		},
	],
	[
		"to log a task as a habit",
		{
			name: "privateHabit.log",
			args: { ...day, habitId: taskId, status: "done" },
		},
	],
	[
		"to log a habit in the future",
		{
			name: "privateHabit.log",
			args: { ...day, date: "9999-01-01", status: "done" },
		},
	],
])("stops for good at an edit %s, until it is discarded", async (_, edit, before = []) => {
	const { sent, queue, keys } = await setup();
	const list = edits.list(habitsId, "Habits");
	for (const ready of [
		edits.list(listId),
		{ ...list, args: { ...list.args, kind: "habits" as const } },
		edits.task(taskId, listId),
		edits.task(habitId, habitsId, "Habit"),
		...before,
	])
		queue.enqueue(ready, keys);
	await queue.drain();
	const count = sent.length;

	const refused = queue.enqueue(edit, keys);
	const behind = queue.enqueue(edits.list(newPrivateId()), keys);
	await expect(queue.drain()).rejects.toEqual(new PrivateEditsUnsavedError(2));
	expect(queue.getSnapshot().failed).toMatchObject({
		workspaceId: edit.args.workspaceId,
		reason: "refused",
	});
	expect(queue.unsaved()[0]).toMatchObject(edit);
	expect(queue.retry(keys)).toBe(false);
	await expect(queue.drain({ retryFailed: true })).rejects.toThrow();
	// The one behind may depend on it.
	expect(sent).toHaveLength(count + 1);

	expect(queue.discard("first")).toBe(1);
	expect(await refused.client).toMatchObject({ error: { type: "zero" } });
	expect(await refused.server).toMatchObject({ error: { type: "zero" } });
	expect(await behind.client).toEqual(ok);
	expect(sent).toHaveLength(count + 2);
});

it("discards an edit that never finishes sealing, and never sends it", async () => {
	const { sent, gate, queue, keys } = await setup();
	const [stuck, next] = [newPrivateId(), newPrivateId()];
	const held = gate.hold("Stuck");
	const first = queue.enqueue(edits.list(stuck, "Stuck"), keys);
	const second = queue.enqueue(edits.list(next), keys);
	await settle();
	expect(queue.unsaved()).toHaveLength(2);
	expect(queue.discard("first")).toBe(1);
	expect(await first.client).toMatchObject({ error: { type: "zero" } });
	expect(await second.client).toMatchObject(ok);
	held.release();
	await settle();
	expect(sent.map(({ args }) => args.id)).toEqual([next]);
	expect(queue.discard("all")).toBe(0);
});

it("does not send an edit discarded in the moment its seal is ready", async () => {
	for (let ticks = 0; ticks < 12; ticks++) {
		const sealed = Promise.withResolvers<string>();
		const mutate = vi.fn(() => ({ client: never, server: never }));
		const queue = createPrivateQueue({
			userId: "a",
			mutate,
			isStored: () => false,
			mark: () => true,
			seal: () => sealed.promise,
		});
		const id = newPrivateId();
		const list = queue.enqueue(edits.list(id), unlocked().keys);
		await settle();
		const text = await sealText(
			"List",
			await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1),
			"list.title",
			id,
		);
		sealed.resolve(text);
		for (let tick = 0; tick < ticks; tick++) await null;
		const dropped = queue.discard("first");
		await settle();
		// Sent or discarded, never both.
		expect(mutate).toHaveBeenCalledTimes(1 - dropped);
		if (dropped) expect(await list.client).toMatchObject({ type: "error" });
	}
});

it("keeps an edit Zero is working on when the rest is discarded", async () => {
	const client = Promise.withResolvers<unknown>();
	const mutate = vi.fn(() => ({ client: client.promise, server: never }));
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		isStored: () => false,
		mark: () => true,
	});
	const { keys } = unlocked();
	const first = queue.enqueue(edits.list(newPrivateId()), keys);
	queue.enqueue(edits.list(newPrivateId()), keys);
	await vi.waitFor(() => expect(mutate).toHaveBeenCalled());
	expect(queue.discard("first")).toBe(0);
	expect(queue.discard("all")).toBe(1);
	client.resolve(ok);
	expect(await first.client).toEqual(ok);
	await queue.drain();
	expect(mutate).toHaveBeenCalledOnce();
});

describe("against Zero's own record", () => {
	it("goes on after an edit whose notification failed", async () => {
		const { zero, sent, queue, keys } = await setup();
		const [listId, taskId] = [newPrivateId(), newPrivateId()];
		const fire = vi.spyOn(SubscriptionsManagerImpl.prototype, "fire");
		const outcomes: unknown[] = [];
		const mutate = zero.mutate as unknown as (request: unknown) => Mutation;
		Object.defineProperty(zero, "mutate", {
			value: (request: unknown) => {
				if (sent.length === 0)
					fire.mockRejectedValueOnce(new Error("callback failed"));
				const mutation = mutate(request);
				void mutation.client.then((result) => outcomes.push(result));
				return mutation;
			},
		});
		try {
			const create = queue.enqueue(edits.list(listId), keys);
			queue.enqueue(edits.task(taskId, listId), keys);
			await queue.drain();
			// Zero reports an error for an edit it kept.
			expect(outcomes).toMatchObject([{ error: { type: "app" } }, ok]);
			expect(await create.client).toEqual(ok);
			expect(sent.map(({ args }) => args.id)).toEqual([listId, taskId]);
			expect(await zero.pendingMutations()).toBe(3); // With the seed.
		} finally {
			fire.mockRestore();
		}
	});

	it.each([
		["a refusal", "refused", false],
		["an error", "local", true],
	])("sees %s that comes after the connection was given up", async (_, reason, retries) => {
		const refuse = Promise.withResolvers<void>();
		const { fn } = mutators.privateTask.update;
		const update = vi
			.spyOn(mutators.privateTask.update, "fn")
			.mockImplementation(async (options) => {
				await refuse.promise;
				if (retries) throw new Error("broken");
				return fn(options);
			});
		try {
			const { zero, sent, queue, keys } = await setup({
				// Nothing listens here.
				cacheURL: "http://127.0.0.1:9",
				auth: "unused",
				disconnectTimeoutMs: 300,
			});
			const answers: unknown[] = [];
			const mutate = zero.mutate as unknown as (request: unknown) => Mutation;
			Object.defineProperty(zero, "mutate", {
				value: (request: unknown) => {
					const mutation = mutate(request);
					void mutation.server.then((answer) => answers.push(answer));
					return mutation;
				},
			});
			queue.enqueue(edits.notes(newPrivateId(), "kept"), keys);
			await vi.waitFor(() => expect(answers).toHaveLength(1), 5_000);
			expect(answers[0]).toMatchObject({ error: { type: "zero" } });
			refuse.resolve();
			await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
			expect(queue.getSnapshot().failed?.reason).toBe(reason);
			expect(zero.hasStoredMutation(sent[0]?.args as object)).toBe(false);
			expect(queue.retry()).toBe(retries);
			await queue.drain().catch(() => {});
			expect(sent).toHaveLength(retries ? 2 : 1);
		} finally {
			update.mockRestore();
		}
	});

	it("can retry an edit for which no local write could start", async () => {
		const { zero, sent, queue, keys } = await setup();
		const id = newPrivateId();
		const mutate = zero.mutate as unknown as (request: unknown) => Mutation;
		const write = vi.spyOn(LazyStore.prototype, "write");
		let servers = 0;
		Object.defineProperty(zero, "mutate", {
			configurable: true,
			value: (request: unknown) => {
				if (sent.length === 0)
					write.mockRejectedValueOnce(new Error("no write"));
				const mutation = mutate(request);
				void mutation.server.then(() => servers++);
				return mutation;
			},
		});
		try {
			const create = queue.enqueue(edits.list(id), keys);
			await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
			// Zero never settles this one, so its answer cannot be what decides.
			expect(servers).toBe(0);
			expect(queue.getSnapshot().failed?.reason).toBe("local");
			expect(queue.retry()).toBe(true);
			expect(await create.client).toEqual(ok);
			expect(sent).toHaveLength(2);
			// The same sealed bytes.
			expect(sent[1]?.args).toBe(sent[0]?.args);
			expect(await zero.pendingMutations()).toBe(2);
		} finally {
			write.mockRestore();
		}
	});
});

it("waits for an unsettled edit instead of sending it again", async () => {
	const client = Promise.withResolvers<unknown>();
	const mutate = vi.fn(() => ({ client: client.promise, server: never }));
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		isStored: () => false,
		mark: () => true,
	});
	queue.enqueue(edits.list(newPrivateId()), unlocked().keys);
	await vi.waitFor(() => expect(mutate).toHaveBeenCalled());
	expect(queue.retry()).toBe(false);
	const drained = queue.drain({ retryFailed: true });
	await settle();
	expect(mutate).toHaveBeenCalledOnce();
	client.reject(new Error("x"));
	await expect(drained).rejects.toThrow(PrivateEditsUnsavedError);
	expect(queue.retry()).toBe(true);
	expect(mutate).toHaveBeenCalledOnce();
	await settle();
	expect(mutate).toHaveBeenCalledTimes(2);
});

it("derives a new key for a retry only from an unlocked workspace of this account", async () => {
	const { sent, queue, keys } = await setup();
	const id = newPrivateId();
	const derive = vi
		.spyOn(crypto.subtle, "deriveKey")
		.mockRejectedValueOnce(new Error("no key"));
	queue.enqueue(edits.list(id, "First"), keys);
	await expect(queue.drain()).rejects.toThrow(PrivateEditsUnsavedError);
	derive.mockRestore();
	expect(queue.getSnapshot().failed?.reason).toBe("seal");
	const gone = unlocked();
	gone.lock();
	for (const source of [undefined, unlocked("b").keys, gone.keys])
		expect(queue.retry(source)).toBe(false);
	expect(queue.getSnapshot().failed?.reason).toBe("seal");
	// The workspace key was rotated meanwhile.
	expect(queue.retry(unlocked("a", 2).keys)).toBe(true);
	await queue.drain();
	expect(sent[0]?.args.keyVersion).toBe(2);
	expect(await readable(sent[0]?.args.title, "list.title", id, 2)).toBe(
		"First",
	);
});

it("gives out copies of the unsaved edits", async () => {
	const { sent, gate, queue, keys } = await setup();
	const held = gate.hold("Slow");
	const id = newPrivateId();
	queue.enqueue(edits.list(id, "Slow"), keys);
	queue.enqueue(edits.list(newPrivateId(), "Next"), keys);
	for (const edit of queue.unsaved()) {
		Object.assign(edit.args, { sortKey: "a9" });
		Object.assign(edit.text ?? {}, { title: "Changed" });
	}
	held.release();
	await queue.drain();
	expect(sent.map(({ args }) => args.sortKey)).toEqual(["a0", "a0"]);
	expect(await readable(sent[0]?.args.title, "list.title", id)).toBe("Slow");
});

it("keeps its own copy of the occurrence", async () => {
	const { gate, queue, keys } = await setup();
	gate.hold("Slow");
	queue.enqueue(edits.list(listId, "Slow"), keys);
	const seen = { ...first };
	queue.enqueue(edits.complete(taskId, seen), keys);
	seen.consumed = 5;
	for (const { args } of queue.unsaved())
		if ("occurrence" in args)
			Object.assign(args.occurrence ?? {}, { start: 1 });
	expect(queue.unsaved()[1]?.args).toMatchObject({ occurrence: first });
	queue.discard("all");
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
		isStored: () => true,
		mark: () => true,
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
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		isStored: () => false,
		mark: () => true,
	});
	const report = vi.spyOn(console, "error").mockImplementation(() => {});
	queue.subscribe(() => {
		throw new Error("canary");
	});
	queue.subscribe((async () => {
		throw new Error("canary");
	}) as () => void);
	queue.enqueue(edits.list(first), keys);
	await expect(queue.drain()).rejects.toThrow();
	queue.retry();
	await queue.drain();
	expect(ids).toEqual([first, first, added]);
	await settle();
	expect(new Set(report.mock.calls.map((call) => call.join()))).toEqual(
		new Set(["Private edit listener failed"]),
	);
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

it("tells which accepted edits Zero does not know about yet", async () => {
	const local = Promise.withResolvers<unknown>();
	const mutate = vi.fn(() => ({
		client: local.promise,
		server: new Promise(() => {}),
	}));
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		isStored: () => false,
		mark: () => true,
	});
	const { keys } = unlocked();
	queue.enqueue(edits.list(newPrivateId()), keys);
	queue.enqueue(edits.list(newPrivateId()), keys);
	expect(queue.getSnapshot()).toMatchObject({ pending: 2, unsent: 2 });
	await vi.waitFor(() => expect(mutate).toHaveBeenCalledOnce());
	expect(queue.getSnapshot()).toMatchObject({ pending: 2, unsent: 1 });
	local.resolve({ type: "success" });
	await queue.drain();
	expect(queue.getSnapshot()).toMatchObject({ pending: 0, unsent: 0 });
});

it("takes no edit that this device could not note down first", async () => {
	const { zero } = await offlineZero();
	open.push(zero);
	const mutate = vi.fn();
	const mark = vi.fn(() => false);
	const queue = createPrivateQueue({
		userId: "a",
		mutate,
		isStored: () => false,
		mark,
	});
	expect(() =>
		queue.enqueue(edits.list(newPrivateId()), unlocked().keys),
	).toThrow(expect.objectContaining({ reason: "unavailable" }));
	expect(queue.getSnapshot().pending).toBe(0);
	await settle();
	expect(mutate).not.toHaveBeenCalled();
});
