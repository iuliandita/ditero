import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONTENT_LIMITS } from "../../../domain/content-limits.ts";
import { MutatorError } from "../../../domain/mutator-error.ts";
import type { List, Task } from "../../../zero/schema.gen.ts";
import { createTaskDraftStore } from "../../lib/TaskDraftProvider.tsx";
import { TaskDetail } from "./TaskDetail.tsx";

const fixture = vi.hoisted(() => ({
	cursor: 0,
	slots: [] as unknown[],
	layoutEffects: [] as (() => void)[],
	cleanups: new Map<number, () => void>(),
	pendingCleanups: [] as (() => void)[],
	docked: true,
	drafts: null as ReturnType<typeof createTaskDraftStore> | null,
	mutate: vi.fn(),
	openChange: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useState: (initial: unknown) => {
		const slot = fixture.cursor++;
		if (!(slot in fixture.slots))
			fixture.slots[slot] = typeof initial === "function" ? initial() : initial;
		return [
			fixture.slots[slot],
			(next: unknown) => {
				fixture.slots[slot] =
					typeof next === "function" ? next(fixture.slots[slot]) : next;
			},
		];
	},
	useRef: (initial: unknown) => {
		const slot = fixture.cursor++;
		if (!(slot in fixture.slots)) fixture.slots[slot] = { current: initial };
		return fixture.slots[slot];
	},
	useMemo: (factory: () => unknown) => factory(),
	useCallback: (callback: unknown) => callback,
	useId: () => "detail-id",
	useContext: () => fixture.drafts,
	useEffect: () => {},
	useLayoutEffect: (
		effect: () => undefined | (() => void),
		deps?: readonly unknown[],
	) => {
		const slot = fixture.cursor++;
		const previous = fixture.slots[slot] as typeof deps;
		if (
			deps &&
			previous &&
			deps.every((value, i) => Object.is(value, previous[i]))
		)
			return;
		fixture.slots[slot] = deps;
		const cleanup = fixture.cleanups.get(slot);
		if (cleanup) fixture.pendingCleanups.push(cleanup);
		fixture.layoutEffects.push(() => {
			const next = effect();
			if (next) fixture.cleanups.set(slot, next);
			else fixture.cleanups.delete(slot);
		});
	},
	useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) =>
		getSnapshot(),
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({ userID: "user", mutate: fixture.mutate }),
	useQuery: () => [[]],
}));
vi.mock("../../../zero/queries.ts", () => ({
	queries: new Proxy({}, { get: () => ({ mine: () => ({}) }) }),
}));
vi.mock("../../../zero/mutators.ts", () => ({
	mutators: { task: { update: (input: unknown) => input } },
}));
vi.mock("../../../paraglide/messages.js", () => ({
	m: new Proxy({}, { get: (_target, key) => () => String(key) }),
}));
vi.mock("../../../paraglide/runtime.js", () => ({ getLocale: () => "en" }));
vi.mock("@/lib/native-account", () => ({
	useAccountStorageScope: () => "scope",
}));
vi.mock("@/lib/use-media-query", () => ({
	useMediaQuery: () => fixture.docked,
}));
vi.mock("../../focus/useFocusTimer.tsx", () => ({ useFocusTimer: () => ({}) }));
vi.mock("../../hooks/useFocusSessions.ts", () => ({
	useFocusSessions: () => ({ sessions: [] }),
}));
vi.mock("../../hooks/useHabitLogs.ts", () => ({
	useHabitLogs: () => ({ logs: [] }),
}));
vi.mock("../../hooks/useTaskImportActivation.ts", () => ({
	useTaskImportActivation: () => ({
		status: "native",
		canWrite: true,
		canWriteWorkspace: true,
	}),
	useTaskImportActivationMap: () => ({ canWriteTask: () => true }),
}));
vi.mock("../../hooks/useTaskToggle.ts", () => ({
	useTaskToggle: () => vi.fn(),
}));
vi.mock("../../hooks/useUserPref.ts", () => ({
	useUserPref: () => ({ pref: { timezone: "UTC" } }),
}));
vi.mock("../ui/confirm.tsx", () => ({ useConfirm: () => vi.fn() }));
vi.mock("../ui/snackbar.tsx", () => ({
	useSnackbar: () => ({ show: vi.fn() }),
}));

const list = {
	id: "list",
	kind: "checklist",
	workspaceId: "workspace",
} as List;
const task = (id: string, notes: string) =>
	({ id, title: id, notes, listId: list.id }) as Task;
const a = task("first", "Stored notes");
const b = task("second", "Other notes");
const large = "x".repeat(CONTENT_LIMITS.notes + 1);

function render(row: Task | null) {
	fixture.cursor = 0;
	fixture.layoutEffects = [];
	fixture.pendingCleanups = [];
	const tree = TaskDetail({
		task: row,
		open: row !== null,
		onOpenChange: fixture.openChange,
		list,
		allLists: [list],
		allTasks: [a, b],
		allLabels: [],
		taskLabelIds: [],
	});
	for (const cleanup of fixture.pendingCleanups) cleanup();
	for (const effect of fixture.layoutEffects) effect();
	return tree;
}

function find(
	node: ReactNode,
	prop: string,
	value: string,
): Record<string, unknown> | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const match = find(child, prop, value);
			if (match) return match;
		}
	}
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	return node.props[prop] === value
		? node.props
		: find(node.props.children as ReactNode, prop, value);
}

function control(tree: ReactNode, prop: string, value: string) {
	const match = find(tree, prop, value);
	if (!match) throw new Error(`Missing ${prop}=${value}`);
	return match;
}

const notes = (tree: ReactNode) =>
	control(tree, "aria-label", "task_field_notes");
const close = (tree: ReactNode) =>
	(control(tree, "data-testid", "task-detail-close").onClick as () => void)();
const change = (tree: ReactNode, value: string) =>
	(notes(tree).onChange as (event: unknown) => void)({
		currentTarget: { value },
	});
const blur = (tree: ReactNode, value: string) =>
	(notes(tree).onBlur as (event: unknown) => void)({
		currentTarget: { value },
	});

beforeEach(() => {
	fixture.slots = [];
	fixture.cleanups.clear();
	fixture.docked = true;
	fixture.drafts = createTaskDraftStore();
	fixture.openChange.mockReset();
	fixture.mutate.mockReset();
	vi.stubGlobal("document", { activeElement: null, body: {} });
	vi.stubGlobal("HTMLElement", class {});
});
afterEach(() => vi.unstubAllGlobals());

test("the close guard keeps oversized notes open until the user discards the draft", () => {
	change(render(a), large);
	close(render(a));
	expect(fixture.openChange).not.toHaveBeenCalled();
	expect(notes(render(a))["aria-invalid"]).toBe(true);
	const discard = control(render(a), "children", "task_notes_discard_draft");
	(discard.onClick as () => void)();
	expect(notes(render(a)).value).toBe(a.notes);
	close(render(a));
	expect(fixture.openChange).toHaveBeenCalledWith(false);
	// An untouched imported value may be too long and contain CRLF on disk.
	const imported = task("imported", `${large}\r\nfrom an archive`);
	const textarea = render(imported);
	const normalized = `${large}\nfrom an archive`;
	expect(notes(textarea).value).toBe(normalized);
	blur(textarea, normalized);
	close(textarea);
	expect(fixture.mutate).not.toHaveBeenCalled();
	expect(fixture.openChange).toHaveBeenCalledTimes(2);
});

test("refused notes survive task switches and sheet remounts without following the next task", async () => {
	fixture.mutate.mockReturnValueOnce({
		client: Promise.resolve({
			type: "error",
			error: {
				type: "app",
				message: new MutatorError("denied", "Denied").message,
			},
		}),
	});
	change(render(a), "A refused edit");
	blur(render(a), "A refused edit");
	await vi.waitFor(() =>
		expect(find(render(a), "role", "alert")?.children).toBe(
			"mutator_error_denied",
		),
	);
	change(render(a), large);
	blur(render(a), large);
	expect(notes(render(b)).value).toBe(b.notes);
	expect(find(render(b), "role", "alert")).toBeUndefined();
	fixture.docked = false;
	expect(notes(render(a)).value).toBe(large);
	expect(find(render(a), "role", "alert")?.children).toBe(
		"mutator_limit_characters",
	);
	render(null);
	fixture.docked = true;
	expect(notes(render(a)).value).toBe(large);
	close(render(a));
	expect(fixture.openChange).not.toHaveBeenCalled();
});

async function refuseNotes() {
	fixture.mutate.mockReturnValueOnce({
		client: Promise.resolve({
			type: "error",
			error: { type: "zero", message: "Disconnected" },
		}),
	});
	change(render(a), "Offline draft");
	await blur(render(a), "Offline draft");
}

test("refused notes are marked unsaved on return and can be discarded", async () => {
	await refuseNotes();
	render(b);
	expect(notes(render(a)).value).toBe("Offline draft");
	expect(find(render(a), "children", "task_notes_unsaved")).toBeDefined();
	const discard = control(render(a), "children", "task_notes_discard_draft");
	(discard.onClick as () => void)();
	expect(notes(render(a)).value).toBe(a.notes);
});

test("refused notes cannot replace newer synced notes without an explicit choice", async () => {
	await refuseNotes();
	const revised = { ...a, notes: "Another member's update" };
	const conflicted = render(revised);
	fixture.mutate.mockReturnValue({
		client: Promise.resolve({ type: "success" }),
	});
	await blur(conflicted, "Offline draft");
	close(conflicted);
	expect(fixture.openChange).not.toHaveBeenCalled();
	expect(fixture.mutate).toHaveBeenCalledTimes(1);

	expect(find(conflicted, "children", "task_notes_conflict")).toBeDefined();
	const focus = vi.fn();
	(notes(conflicted).ref as { current: unknown }).current = { focus };
	const save = control(render(revised), "children", "task_notes_replace");
	await (save.onClick as () => Promise<void>)();
	expect(focus).toHaveBeenCalledOnce();
	expect(fixture.mutate).toHaveBeenLastCalledWith({
		id: a.id,
		notes: "Offline draft",
	});
	const saved = { ...a, notes: "Offline draft" };
	expect(find(render(saved), "children", "task_notes_unsaved")).toBeUndefined();
	expect(notes(render({ ...saved, notes: "A later update" })).value).toBe(
		"A later update",
	);
});

test("unsaved titles are keyed by task and untouched titles follow sync", () => {
	const title = (tree: ReactNode) =>
		control(tree, "data-testid", "task-detail-title");
	const edit = (row: Task, value: string) =>
		(title(render(row)).onChange as (event: unknown) => void)({
			currentTarget: { value },
		});
	edit(a, "F".repeat(CONTENT_LIMITS.title + 1));
	edit(b, "S".repeat(CONTENT_LIMITS.title + 1));
	const field = title(render(a));
	expect(field.value ?? field.defaultValue).toBe(
		"F".repeat(CONTENT_LIMITS.title + 1),
	);
	const c = title(render(task("third", "")));
	expect(c.value ?? c.defaultValue).toBe("third");
	const revised = title(
		render({ ...task("third", ""), title: "Synced title" }),
	);
	expect(revised.value ?? revised.defaultValue).toBe("Synced title");
});

test("notes typed during an accepted save are submitted without retry", async () => {
	let accept!: (result: { type: string }) => void;
	const client = new Promise<{ type: string }>((resolve) => {
		accept = resolve;
	});
	fixture.mutate
		.mockReturnValueOnce({ client })
		.mockReturnValue({ client: Promise.resolve({ type: "success" }) });
	change(render(a), "First edit");
	const saving = blur(render(a), "First edit");
	change(render({ ...a, notes: "First edit" }), "Newer edit");
	accept({ type: "success" });
	await saving;
	expect(fixture.mutate.mock.calls.map(([args]) => args.notes)).toEqual([
		"First edit",
		"Newer edit",
	]);
});

test("a title drafted before a remote rename requires a choice", async () => {
	const field = (row: Task) =>
		control(render(row), "data-testid", "task-detail-title");
	(field(a).onChange as (event: unknown) => void)({
		currentTarget: { value: "My title" },
	});
	const revised = { ...a, title: "Remote title" };
	fixture.mutate.mockReturnValue({
		client: Promise.resolve({ type: "success" }),
	});
	await (field(revised).onBlur as (event: unknown) => void)({
		currentTarget: { value: "My title" },
	});
	expect(fixture.mutate).not.toHaveBeenCalled();
	const replace = control(render(revised), "children", "task_title_replace");
	await (replace.onClick as () => Promise<void>)();
	expect(fixture.mutate).toHaveBeenCalledWith({ id: a.id, title: "My title" });
});

test.each([
	"switch",
	"unmount",
])("the outgoing editor commits both fields without a blur on %s", async (action) => {
	fixture.mutate.mockReturnValue({
		client: Promise.resolve({ type: "success" }),
	});
	const editor = render(a);
	change(editor, "Outgoing notes");
	const title = control(editor, "data-testid", "task-detail-title");
	(title.onChange as (event: unknown) => void)({
		currentTarget: { value: "Outgoing title" },
	});
	// Commit a fresh render with the latest server values and no blur.
	render(a);
	if (action === "switch") render(b);
	else for (const cleanup of fixture.cleanups.values()) cleanup();

	await vi.waitFor(() =>
		expect(fixture.mutate.mock.calls.map(([args]) => args)).toEqual([
			{ id: a.id, title: "Outgoing title" },
			{ id: a.id, notes: "Outgoing notes" },
		]),
	);
});

test("correcting refused notes allows the next blur to save", async () => {
	await refuseNotes();
	fixture.mutate.mockReturnValue({
		client: Promise.resolve({ type: "success" }),
	});
	change(render(a), "Corrected notes");
	await blur(render(a), "Corrected notes");
	expect(fixture.mutate).toHaveBeenLastCalledWith({
		id: a.id,
		notes: "Corrected notes",
	});
	expect(fixture.drafts?.get(a.id)).toBeUndefined();
});

test("correcting a refused title allows Enter to save", async () => {
	fixture.mutate
		.mockReturnValueOnce({
			client: Promise.resolve({ type: "error", error: { type: "zero" } }),
		})
		.mockReturnValue({ client: Promise.resolve({ type: "success" }) });
	const title = () => control(render(a), "data-testid", "task-detail-title");
	const edit = (value: string) =>
		(title().onChange as (event: unknown) => void)({
			currentTarget: { value },
		});
	edit("Refused");
	await (title().onBlur as () => Promise<void>)();
	edit("Corrected");
	(title().onKeyDown as (event: unknown) => void)({
		key: "Enter",
		nativeEvent: {},
		preventDefault: vi.fn(),
	});
	await vi.waitFor(() =>
		expect(fixture.mutate).toHaveBeenLastCalledWith({
			id: a.id,
			title: "Corrected",
		}),
	);
});

test("retry returns focus to the notes field before saving", async () => {
	await refuseNotes();
	fixture.mutate.mockReturnValue({
		client: Promise.resolve({ type: "success" }),
	});
	const editor = render(a);
	const focus = vi.fn();
	(notes(editor).ref as { current: unknown }).current = { focus };
	const retry = control(editor, "children", "action_retry");
	await (retry.onClick as () => Promise<void>)();
	expect(focus).toHaveBeenCalledOnce();
	expect(focus.mock.invocationCallOrder[0]).toBeLessThan(
		fixture.mutate.mock.invocationCallOrder[1] ?? 0,
	);
});

test("clearing a title while an earlier title is saving keeps the empty draft visible", async () => {
	let accept!: (result: unknown) => void;
	fixture.mutate.mockReturnValueOnce({
		client: new Promise((resolve) => {
			accept = resolve;
		}),
	});
	const title = (row: Task) =>
		control(render(row), "data-testid", "task-detail-title");
	const edit = (row: Task, value: string) =>
		(title(row).onChange as (event: unknown) => void)({
			currentTarget: { value },
		});
	edit(a, "Renamed");
	const saving = (title(a).onBlur as () => Promise<void>)();
	const renamed = { ...a, title: "Renamed" };
	edit(renamed, "");
	accept({ type: "success" });
	await saving;
	expect(title(renamed).value).toBe("");
	expect(title(renamed)["aria-invalid"]).toBe(true);
	expect(fixture.mutate).toHaveBeenCalledOnce();
});

test("reverting to the saved value during a refused save clears the draft", async () => {
	let rejectSave!: (result: unknown) => void;
	fixture.mutate.mockReturnValueOnce({
		client: new Promise((resolve) => {
			rejectSave = resolve;
		}),
	});
	change(render(a), "New notes");
	blur(render(a), "New notes");
	await Promise.resolve();
	change(render(a), a.notes ?? "");
	rejectSave({ type: "error", error: { type: "zero", message: "Refused" } });
	await vi.waitFor(() => expect(fixture.drafts?.ids()).toEqual([]));
});

test("a draft clears when the same value arrives through sync", () => {
	change(render(a), "Remote match");
	expect(fixture.drafts?.ids()).toEqual([a.id]);
	render({ ...a, notes: "Remote match" });
	expect(fixture.drafts?.ids()).toEqual([]);
});
