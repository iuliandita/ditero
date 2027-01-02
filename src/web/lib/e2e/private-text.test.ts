import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deriveTextKey,
	openText,
	type SealedTextField,
	sealText,
} from "../../../domain/e2e/text.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import type { OpenKeys, PrivateKeyStatus } from "../unlocked-keys.ts";
import {
	changedPrivateText,
	createPrivateText,
	type PrivateFieldRef,
	type PrivateTextState,
	PrivateTextUnreadableError,
} from "./private-text.ts";

const workspaceId = newPrivateId();
const rowId = newPrivateId();

const wdkOf = (version: number) => new Uint8Array(32).fill(version);

// Wipes its key on lock, as the real keyring does.
function keyring(userId = "a", versions = [1]) {
	let epoch = 1;
	let held = new Map(versions.map((version) => [version, wdkOf(version)]));
	let open = true;
	let status: PrivateKeyStatus = "settled";
	const keys: OpenKeys = {
		userId,
		activeKey: () => undefined,
		key: (workspace, version) =>
			open && workspace === workspaceId ? held.get(version) : undefined,
		generation: () => (open ? epoch : undefined),
		privateKeys: {
			status: () => status,
			want: () => {},
			retry: () => {},
		},
	};
	return {
		keys,
		report: (next: PrivateKeyStatus) => {
			status = next;
		},
		add: (version: number, wdk = wdkOf(version)) => held.set(version, wdk),
		remove: (version: number) => held.delete(version),
		lock() {
			open = false;
			for (const wdk of held.values()) wdk.fill(0);
		},
		unlock() {
			open = true;
			epoch++;
			held = new Map(versions.map((version) => [version, wdkOf(version)]));
		},
	};
}

async function seal(
	text: string,
	{
		field = "task.title" as SealedTextField,
		row = rowId,
		version = 1,
		workspace = workspaceId,
	} = {},
) {
	const key = await deriveTextKey(wdkOf(version), workspace, version);
	return sealText(text, key, field, row);
}

const ref = (
	value: PrivateFieldRef["value"],
	over: Partial<PrivateFieldRef> = {},
): PrivateFieldRef => ({
	workspaceId,
	rowId,
	field: "task.title",
	value,
	...over,
});

// Holds every open until it is released, in the order they were asked for.
function heldOpen() {
	const waiting: { rowId: string; release: () => void }[] = [];
	return {
		waiting,
		open: (async (value, key, field, row) => {
			const gate = Promise.withResolvers<void>();
			waiting.push({ rowId: row, release: gate.resolve });
			await gate.promise;
			return openText(value, key, field, row);
		}) as typeof openText,
	};
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 40));

async function opened(
	text: ReturnType<typeof createPrivateText>,
	field: PrivateFieldRef,
): Promise<PrivateTextState> {
	const stop = text.watch(field, () => {});
	await vi.waitFor(() => expect(text.read(field).status).not.toBe("loading"));
	const state = text.read(field);
	stop();
	return state;
}

afterEach(() => vi.restoreAllMocks());

describe("opening a field", () => {
	it("goes from loading to ready and tells the watcher", async () => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const field = ref(await seal("milk"));
		const listener = vi.fn();
		text.watch(field, listener);
		expect(text.read(field)).toEqual({ status: "loading" });
		await vi.waitFor(() => expect(listener).toHaveBeenCalled());
		expect(text.read(field)).toEqual({ status: "ready", text: "milk" });
	});

	it.each<[string, () => Promise<PrivateFieldRef>, string]>([
		[
			"a value from another field",
			async () => ref(await seal("x", { field: "task.notes" })),
			"failed-authentication",
		],
		[
			"a value from another row",
			async () => ref(await seal("x", { row: newPrivateId() })),
			"failed-authentication",
		],
		[
			"a value from another workspace",
			async () => ref(await seal("x", { workspace: newPrivateId() })),
			"failed-authentication",
		],
		[
			"a changed byte",
			async () => {
				const value = await seal("x");
				const at = value.length - 10;
				const other = value[at] === "A" ? "B" : "A";
				return ref(value.slice(0, at) + other + value.slice(at + 1));
			},
			"failed-authentication",
		],
		[
			"a key version this account does not hold",
			async () => ref(await seal("x", { version: 2 })),
			"missing-key",
		],
		[
			"a later format",
			async () => ref((await seal("x")).replace("dtxt1.", "dtxt2.")),
			"unsupported",
		],
		["plain text", async () => ref("buy milk"), "malformed"],
		["an empty value", async () => ref(""), "malformed"],
		["a required value that is null", async () => ref(null), "malformed"],
		[
			"an optional value that is null",
			async () => ref(null, { field: "task.notes" }),
			"absent",
		],
	])("reports %s", async (_, make, status) => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		// The state holds nothing else: no value, no reason, no text.
		expect(await opened(text, await make())).toEqual({ status });
	});

	it("keeps an unreadable field out of every log", async () => {
		const calls = (["log", "info", "warn", "error", "debug"] as const).map(
			(level) => vi.spyOn(console, level).mockImplementation(() => {}),
		);
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		await opened(text, ref(await seal("secret", { row: newPrivateId() })));
		await opened(text, ref(await seal("secret")));
		for (const call of calls) expect(call).not.toHaveBeenCalled();
		expect(JSON.stringify(text.size())).not.toContain("secret");
	});

	it("waits for keys that may still arrive, then opens with them", async () => {
		const ring = keyring("a", []);
		ring.report("pending");
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await settled();
		expect(text.read(field).status).toBe("loading");

		ring.report("unavailable");
		text.refresh();
		await settled();
		expect(text.read(field).status).toBe("key-unavailable");
		ring.report("unverified");
		text.refresh();
		await settled();
		expect(text.read(field).status).toBe("key-unverified");

		ring.report("settled");
		text.refresh();
		await settled();
		expect(text.read(field).status).toBe("missing-key");

		ring.add(1);
		text.refresh();
		await settled();
		expect(text.read(field)).toEqual({ status: "ready", text: "milk" });
	});
});

describe("locking", () => {
	it("hides the text at once, before anything was told about the lock", async () => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const field = ref(await seal("milk"));
		expect((await opened(text, field)).status).toBe("ready");
		ring.lock();
		expect(text.read(field)).toEqual({ status: "locked" });
		expect(text.size()).toMatchObject({ entries: 0, characters: 0 });
	});

	it("drops an open that finishes after the lock", async () => {
		const ring = keyring();
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			open: held.open,
		});
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(1));
		ring.lock();
		held.waiting[0]?.release();
		await settled();
		expect(text.read(field).status).toBe("locked");
		expect(text.size()).toMatchObject({ entries: 0, active: 0 });
	});

	it("drops an open from an earlier unlock, even without a word in between", async () => {
		const ring = keyring();
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			open: held.open,
		});
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(1));
		ring.lock();
		ring.unlock();
		held.waiting[0]?.release();
		await settled();
		expect(text.size().entries).toBe(0);

		// The watcher is still there, so the new unlock opens it again.
		text.refresh();
		await vi.waitFor(() => expect(held.waiting).toHaveLength(2));
		held.waiting[1]?.release();
		await settled();
		expect(text.read(field)).toEqual({ status: "ready", text: "milk" });
	});

	it("reads nothing with the keyring of another account", async () => {
		const ring = keyring("a");
		let keys = ring.keys;
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => keys,
			open: held.open,
		});
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(1));
		keys = keyring("b").keys;
		held.waiting[0]?.release();
		await settled();
		expect(text.read(field).status).toBe("locked");
		expect(text.size().entries).toBe(0);
	});

	it("tells the watchers at once", async () => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const field = ref(await seal("milk"));
		const listener = vi.fn();
		text.watch(field, listener);
		await vi.waitFor(() => expect(text.read(field).status).toBe("ready"));
		await settled();
		listener.mockClear();
		ring.lock();
		text.refresh();
		expect(listener).toHaveBeenCalled();
	});
});

describe("workspace keys that change during one unlock", () => {
	it.each([
		["removed", undefined, "missing-key"],
		["replaced", new Uint8Array(32).fill(9), "failed-authentication"],
	])("closes only what a %s key had opened", async (_, other, status) => {
		const ring = keyring("a", [1, 2]);
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const lost = ref(await seal("milk"));
		const unseen = ref(await seal("tea", { row: workspaceId }), {
			rowId: workspaceId,
		});
		const kept = ref(await seal("bread", { version: 2 }));
		const listener = vi.fn();
		text.watch(lost, listener);
		text.watch(kept, () => {});
		await opened(text, unseen);
		await vi.waitFor(() => expect(text.size().entries).toBe(3));
		await settled();
		listener.mockClear();

		if (other) ring.add(1, other);
		else ring.remove(1);
		text.refresh();
		expect(listener).toHaveBeenCalled();
		expect(text.size().entries).toBe(1);
		expect(text.read(kept)).toEqual({ status: "ready", text: "bread" });
		await settled();
		expect(text.read(lost)).toEqual({ status });

		ring.add(1);
		text.refresh();
		await settled();
		expect(text.read(lost)).toEqual({ status: "ready", text: "milk" });
	});

	it("drops an open that finishes after its key was removed", async () => {
		const ring = keyring();
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			open: held.open,
		});
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(1));
		ring.remove(1);
		held.waiting[0]?.release();
		await settled();
		expect(text.size()).toMatchObject({ entries: 0, active: 0 });
		expect(text.read(field).status).not.toBe("ready");
	});
});

describe("rows that change", () => {
	it("never shows the old text for a replaced value", async () => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		const old = ref(await seal("old"));
		const next = ref(await seal("new"));
		await opened(text, old);
		expect(text.read(next).status).toBe("loading");
		text.retain(({ value }) => value === next.value);
		expect(text.size().entries).toBe(0);
		expect(await opened(text, next)).toEqual({ status: "ready", text: "new" });
	});

	it("drops an open that finishes after the row was removed", async () => {
		const ring = keyring();
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			open: held.open,
		});
		const field = ref(await seal("milk"));
		text.watch(field, () => {});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(1));
		text.retain(() => false);
		held.waiting[0]?.release();
		await settled();
		expect(text.read(field).status).toBe("loading");
		expect(text.size()).toMatchObject({ entries: 0, active: 0 });
	});

	it("keeps nothing after it is cleared", async () => {
		const ring = keyring();
		const text = createPrivateText({ userId: "a", keys: () => ring.keys });
		await opened(text, ref(await seal("milk")));
		text.clear();
		expect(text.size()).toEqual({
			entries: 0,
			characters: 0,
			active: 0,
			waiting: 0,
		});
	});
});

describe("bounds", () => {
	async function rows(count: number) {
		return Promise.all(
			Array.from({ length: count }, async (_, i) => {
				const id = newPrivateId();
				return ref(await seal(`row ${i}`, { row: id }), { rowId: id });
			}),
		);
	}

	it("opens what is on screen first and no more at once than allowed", async () => {
		const ring = keyring();
		const held = heldOpen();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			open: held.open,
			concurrency: 2,
		});
		const all = await rows(6);
		all.forEach((field, i) => {
			text.watch(field, () => {}, i >= 4);
		});
		await vi.waitFor(() => expect(held.waiting).toHaveLength(2));
		await settled();
		// The first two started before the visible ones were known.
		expect(held.waiting).toHaveLength(2);
		for (const { release } of held.waiting.splice(0)) release();
		await vi.waitFor(() => expect(held.waiting).toHaveLength(2));
		expect(held.waiting.map(({ rowId }) => rowId).sort()).toEqual(
			[all[4]?.rowId, all[5]?.rowId].sort(),
		);
	});

	it("gives up the text shown longest ago, never what is on screen", async () => {
		const ring = keyring();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			maxEntries: 2,
		});
		const [first, second, third, fourth] = (await rows(4)) as [
			PrivateFieldRef,
			PrivateFieldRef,
			PrivateFieldRef,
			PrivateFieldRef,
		];
		text.watch(first, () => {});
		await vi.waitFor(() => expect(text.read(first).status).toBe("ready"));
		await opened(text, second);
		await opened(text, third);
		expect(text.size().entries).toBe(2);
		expect(text.read(first).status).toBe("ready");
		expect(text.read(second).status).toBe("loading");
		expect(text.read(third).status).toBe("ready");

		// Rows out of sight do not push each other out in a loop.
		text.watch(fourth, () => {}, false);
		await settled();
		expect(text.read(fourth).status).toBe("loading");
		expect(text.size().active).toBe(0);
	});

	it("bounds the characters as well", async () => {
		const ring = keyring();
		const text = createPrivateText({
			userId: "a",
			keys: () => ring.keys,
			maxCharacters: 10,
		});
		for (const field of await rows(4)) await opened(text, field);
		expect(text.size().characters).toBeLessThanOrEqual(10);
	});
});

it("opens 10,000 rows without a render for each and without going over its bounds", async () => {
	const ring = keyring();
	const count = 10_000;
	const key = await deriveTextKey(wdkOf(1), workspaceId, 1);
	const all = await Promise.all(
		Array.from({ length: count }, async (_, i) => {
			const id = newPrivateId();
			return ref(await sealText(`row ${i}`, key, "task.title", id), {
				rowId: id,
			});
		}),
	);
	let most = 0;
	let now = 0;
	const text = createPrivateText({
		userId: "a",
		keys: () => ring.keys,
		maxEntries: 6_000,
		open: async (...args) => {
			most = Math.max(most, ++now);
			try {
				return await openText(...args);
			} finally {
				now--;
			}
		},
	});
	const listener = vi.fn();
	all.forEach((field, i) => {
		text.watch(field, listener, i < 50);
	});
	await vi.waitFor(() => expect(text.size().entries).toBe(6_000), {
		timeout: 20_000,
	});
	expect(text.size().active).toBe(0);
	expect(most).toBeLessThanOrEqual(8);
	expect(all.slice(0, 50).map((field) => text.read(field))).toEqual(
		all.slice(0, 50).map((_, i) => ({ status: "ready", text: `row ${i}` })),
	);
	// One listener for all of them: told once per batch, not once per row.
	expect(listener.mock.calls.length).toBeLessThan(count / 10);

	ring.lock();
	text.refresh();
	expect(text.size()).toMatchObject({ entries: 0, characters: 0, active: 0 });
	expect(all.every((field) => text.read(field).status === "locked")).toBe(true);
}, 30_000);

describe("what an edit may send", () => {
	const ready = (text: string): PrivateTextState => ({ status: "ready", text });
	const shown = {
		title: ready("milk"),
		notes: { status: "absent" } as PrivateTextState,
		unit: { status: "failed-authentication" } as PrivateTextState,
	};

	it("sends nothing for an editor that was only opened, focused or left", () => {
		expect(changedPrivateText(shown, {})).toEqual({});
		expect(changedPrivateText(shown, { title: "milk", notes: "" })).toEqual({});
		expect(changedPrivateText(shown, { notes: null })).toEqual({});
	});

	it("sends only the text that changed", () => {
		expect(changedPrivateText(shown, { title: "milk", notes: "2 l" })).toEqual({
			notes: "2 l",
		});
	});

	it.each([
		"loading",
		"locked",
		"missing-key",
		"unsupported",
		"malformed",
		"failed-authentication",
	] as const)("never writes over a field that is %s", (status) => {
		const write = () =>
			changedPrivateText({ title: { status } }, { title: "typed" });
		expect(write).toThrow(PrivateTextUnreadableError);
		expect(write).not.toThrow(/typed/);
		expect(changedPrivateText({ title: { status } }, {})).toEqual({});
	});
});
