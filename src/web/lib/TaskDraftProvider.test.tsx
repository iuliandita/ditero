import { afterEach, expect, test, vi } from "vitest";
import {
	createTaskDraftStore,
	TaskDraftProvider,
} from "./TaskDraftProvider.tsx";
import { confirmDraftDeparture } from "./task-draft-navigation.ts";

const fixture = vi.hoisted(() => ({
	store: undefined as ReturnType<typeof createTaskDraftStore> | undefined,
	tasks: [] as { id: string }[],
	result: "unknown",
	cleanups: [] as (() => void)[],
}));

vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useState: () => [fixture.store],
	useSyncExternalStore: (_subscribe: unknown, snapshot: () => boolean) =>
		snapshot(),
	useEffect: (effect: () => (() => void) | undefined) => {
		const cleanup = effect();
		if (cleanup) fixture.cleanups.push(cleanup);
	},
}));
vi.mock("@rocicorp/zero/react", () => ({
	useQuery: () => [fixture.tasks, { type: fixture.result }],
}));
vi.mock("../../zero/queries.ts", () => ({
	queries: { tasks: { mine: () => ({}) } },
}));

function render() {
	for (const cleanup of fixture.cleanups.splice(0)) cleanup();
	TaskDraftProvider({ children: null });
}

afterEach(() => {
	for (const cleanup of fixture.cleanups.splice(0)) cleanup();
	vi.unstubAllGlobals();
});

test("drafts survive incomplete task results and are pruned on confirmed removal", () => {
	const store = createTaskDraftStore();
	fixture.store = store;
	fixture.result = "unknown";
	fixture.tasks = [];
	const window = new EventTarget();
	vi.stubGlobal("window", window);
	const unloadAllowed = () =>
		window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

	render();
	expect(unloadAllowed()).toBe(true);
	const draft = { value: "Local edit", base: "Saved" };
	store.update("remaining", { title: draft });
	store.update("removed", { title: draft });
	render();
	expect(store.ids()).toEqual(["remaining", "removed"]);
	expect(store.get("remaining")?.title).toEqual(draft);
	expect(unloadAllowed()).toBe(false);

	fixture.result = "complete";
	fixture.tasks = [{ id: "remaining" }];
	render();
	expect(store.ids()).toEqual(["remaining"]);
	expect(store.get("removed")).toBeUndefined();
	expect(store.get("remaining")?.title).toEqual(draft);

	store.update("remaining", { title: undefined });
	render();
	expect(unloadAllowed()).toBe(true);
});

test("only a reload accepted in the draft dialog skips the unload warning", async () => {
	const store = createTaskDraftStore();
	fixture.store = store;
	fixture.result = "unknown";
	const window = new EventTarget();
	vi.stubGlobal("window", window);
	store.update("draft", { title: { value: "Local edit", base: "Saved" } });
	render();
	const unloadAllowed = () =>
		window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
	const options = { body: "Drop drafts?", confirmLabel: "Reload" };
	expect(await confirmDraftDeparture(async () => false, options)).toBeNull();
	expect(unloadAllowed()).toBe(false);

	const reload = await confirmDraftDeparture(async () => true, options);
	expect(reload).toBeTypeOf("function");
	reload?.(() => expect(unloadAllowed()).toBe(true));
	expect(unloadAllowed()).toBe(false);
	expect(store.ids()).toEqual(["draft"]);
});
