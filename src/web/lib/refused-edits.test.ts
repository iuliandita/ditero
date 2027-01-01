import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	browserRefusedEdits,
	createRefusedEdits,
	type RefusedEditSource,
} from "./refused-edits.ts";

const edit = (id: string) => ({
	id,
	mutator: "task.update",
	reason: "denied" as const,
	limit: null,
	fields: [{ field: "title", text: "Tea" }],
	createdAt: 1,
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function setup(load: RefusedEditSource["load"]) {
	const source = { load: vi.fn(load), dismiss: vi.fn(async () => {}) };
	return { source, store: createRefusedEdits(source) };
}

it("reports a failed load as failed, never as an empty list", async () => {
	let fail = true;
	const { store } = setup(async () => {
		if (fail) throw new Error("503");
		return { version: "1", edits: [edit("a")] };
	});
	await store.load();
	expect(store.getSnapshot()).toEqual({ edits: null, failed: true });
	fail = false;
	await vi.advanceTimersByTimeAsync(5_000);
	expect(store.getSnapshot()).toEqual({ edits: [edit("a")], failed: false });
	fail = true;
	await store.load();
	expect(store.getSnapshot()).toEqual({ edits: [edit("a")], failed: true });
});

it("gives up after three repeats until something asks again", async () => {
	const { store, source } = setup(async () => {
		throw new Error("503");
	});
	await store.load();
	await vi.advanceTimersByTimeAsync(60 * 60_000);
	expect(source.load).toHaveBeenCalledTimes(4);
	await store.load();
	expect(source.load).toHaveBeenCalledTimes(5);
});

it("joins requests made during a load into one more load", async () => {
	const answers: (() => void)[] = [];
	const { store, source } = setup(
		() =>
			new Promise((resolve) =>
				answers.push(() => resolve({ version: null, edits: [] })),
			),
	);
	const all = [store.load(), store.load(), store.load()];
	expect(source.load).toHaveBeenCalledOnce();
	answers[0]();
	await vi.advanceTimersByTimeAsync(0);
	expect(source.load).toHaveBeenCalledTimes(2);
	answers[1]();
	await Promise.all(all);
	expect(source.load).toHaveBeenCalledTimes(2);
});

it("skips a load on return to the page while the list is fresh", async () => {
	const { store, source } = setup(async () => ({ version: null, edits: [] }));
	await store.load();
	store.loadIfStale();
	expect(source.load).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(10_000);
	store.loadIfStale();
	expect(source.load).toHaveBeenCalledTimes(2);
});

it("does not bring a dismissed edit back from a list that was on its way", async () => {
	let answer!: () => void;
	const { store } = setup(
		() =>
			new Promise((resolve) => {
				answer = () =>
					resolve({ version: null, edits: [edit("a"), edit("b")] });
			}),
	);
	const first = store.load();
	answer();
	await first;
	const second = store.load();
	await store.dismiss("a");
	expect(store.getSnapshot().edits).toEqual([edit("b")]);
	answer();
	await second;
	expect(store.getSnapshot().edits).toEqual([edit("b")]);
});

it("keeps an edit whose dismissal failed", async () => {
	const { store, source } = setup(async () => ({
		version: null,
		edits: [edit("a")],
	}));
	await store.load();
	source.dismiss.mockRejectedValue(new Error("503"));
	await expect(store.dismiss("a")).rejects.toThrow("503");
	expect(store.getSnapshot().edits).toEqual([edit("a")]);
});

it("does nothing once stopped", async () => {
	const { store, source } = setup(async () => {
		throw new Error("503");
	});
	await store.load();
	store.stop();
	await store.load();
	await vi.advanceTimersByTimeAsync(60 * 60_000);
	expect(source.load).toHaveBeenCalledOnce();
});

it("refuses another account's list and reuses an unchanged one", async () => {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json(
			{ owner: "me", edits: [edit("a")] },
			{ headers: { etag: '"1"' } },
		),
	);
	vi.stubGlobal("fetch", fetch);
	const source = browserRefusedEdits("me");
	expect(await source.load(null)).toEqual({
		version: '"1"',
		edits: [edit("a")],
	});
	fetch.mockResolvedValueOnce(new Response(null, { status: 304 }));
	expect(await source.load('"1"')).toBeNull();
	expect(fetch.mock.calls[1][1].headers).toEqual({ "if-none-match": '"1"' });
	await expect(browserRefusedEdits("other").load(null)).rejects.toThrow(
		"changed accounts",
	);
	fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await expect(source.load(null)).rejects.toThrow("503");
});
