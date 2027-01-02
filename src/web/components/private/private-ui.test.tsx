import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deriveTextKey,
	type SealedTextField,
	sealText,
} from "../../../domain/e2e/text.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import { m } from "../../../paraglide/messages.js";
import type { List, Task, Workspace } from "../../../zero/schema.gen.ts";
import { createPrivateText } from "../../lib/e2e/private-text.ts";
import { unlocked } from "../../lib/private-queue.test-util.ts";
import { provideUnlockedKeys, unlockedKeys } from "../../lib/unlocked-keys.ts";
import { PrivateLists, PrivateListView } from "./private-ui.tsx";
import {
	fieldOf,
	listsIn,
	type PrivateRows,
	storedIn,
	tasksIn,
} from "./rows.ts";

vi.mock("../e2e/UnlockDialog.tsx", () => ({ UnlockDialog: () => null }));

const workspaceId = newPrivateId();
const listId = newPrivateId();

async function seal(text: string, field: SealedTextField, rowId: string) {
	const key = await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1);
	return sealText(text, key, field, rowId);
}

async function task(title: string, over: Partial<Task> = {}): Promise<Task> {
	const id = over.id ?? newPrivateId();
	return {
		listId,
		sortKey: "a0",
		parentId: null,
		done: false,
		completedAt: null,
		dueAt: null,
		notes: null,
		quantity: null,
		unit: null,
		category: null,
		title: await seal(title, "task.title", id),
		...over,
		id,
	} as Task;
}

async function collection(tasks: Task[]): Promise<PrivateRows> {
	return {
		workspaces: [
			{
				id: workspaceId,
				name: await seal("Home", "workspace.name", workspaceId),
			} as Workspace,
		],
		memberships: [],
		lists: [
			{
				id: listId,
				workspaceId,
				sortKey: "a0",
				title: await seal("Groceries", "list.title", listId),
			} as List,
		],
		tasks,
		habitLogs: [],
		complete: true,
	};
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

// Static markup runs no effects, so the fields are opened first.
async function openAll(rows: PrivateRows) {
	const text = createPrivateText({ userId: "a", keys: unlockedKeys });
	const fields: [SealedTextField, { id: string }, string | null][] = [
		...rows.workspaces.map((row) => ["workspace.name", row, row.name] as const),
		...rows.lists.map((row) => ["list.title", row, row.title] as const),
		...rows.tasks.flatMap((row) =>
			(["title", "notes", "quantity", "unit", "category"] as const).map(
				(column) => [`task.${column}`, row, row[column] ?? null] as const,
			),
		),
	].map(([field, row, value]) => [field, row, value]);
	for (const [field, { id: rowId }, value] of fields) {
		const ref = { workspaceId, rowId, field, value };
		text.watch(ref, () => {});
		await vi.waitFor(() => expect(text.read(ref).status).not.toBe("loading"));
	}
	return text;
}

describe("the private part of the navigation", () => {
	it("names nothing while locked, and everything while unlocked", async () => {
		const ring = unlocked();
		stop = provideUnlockedKeys(ring.keys);
		const rows = await collection([]);
		const text = await openAll(rows);
		const draw = () =>
			renderToStaticMarkup(
				<PrivateLists
					rows={rows}
					text={text}
					userId="a"
					openListId={listId}
					onOpenList={() => {}}
				/>,
			);
		const open = draw();
		expect(open).toContain("Home");
		expect(open).toContain("Groceries");
		expect(open).not.toContain("dtxt1");

		ring.lock();
		const locked = draw();
		expect(locked).toContain("Unlock to see your private lists.");
		expect(locked).not.toMatch(/Home|Groceries|dtxt1|data-private-list-id/);
	});
});

describe("a key that is not here", () => {
	it.each([
		["pending", "Getting the key for your private lists", false],
		["unavailable", "could not be fetched. Ditero will try again", true],
		["unverified", "could not be verified. You can fetch it again", true],
		["settled", "Your account has no key for this text", false],
	] as const)("is described as it is: %s", async (status, message, retry) => {
		const { keys } = unlocked();
		const rows = await collection([await task("Milk")]);
		stop = provideUnlockedKeys({
			...keys,
			activeKey: () => undefined,
			key: () => undefined,
			privateKeys: { ...keys.privateKeys, status: () => status },
		});
		const text = createPrivateText({ userId: "a", keys: unlockedKeys });
		for (const row of rows.lists)
			text.watch(
				fieldOf(workspaceId, row.id, "list.title", row.title),
				() => {},
			);
		await new Promise((resolve) => setTimeout(resolve, 30));
		for (const drawn of [
			<PrivateLists
				key="nav"
				rows={rows}
				text={text}
				userId="a"
				openListId={null}
				onOpenList={() => {}}
			/>,
			<PrivateListView
				key="list"
				rows={rows}
				text={text}
				userId="a"
				listId={listId}
			/>,
		]) {
			const html = renderToStaticMarkup(drawn);
			expect(html).toContain(message);
			expect(html.includes("Try again</button>")).toBe(retry);
			expect(html).not.toMatch(/Milk|Groceries|dtxt1/);
		}
	});

	it("is not reported while every key is open", async () => {
		const { keys } = unlocked();
		stop = provideUnlockedKeys({
			...keys,
			privateKeys: { ...keys.privateKeys, status: () => "unavailable" },
		});
		const rows = await collection([]);
		const html = renderToStaticMarkup(
			<PrivateLists
				rows={rows}
				text={await openAll(rows)}
				userId="a"
				openListId={null}
				onOpenList={() => {}}
			/>,
		);
		expect(html).toContain("Groceries");
		expect(html).not.toContain("could not be fetched");
	});
});

describe("a private list", () => {
	it("shows its tasks to read, and nothing to write with", async () => {
		const ring = unlocked();
		stop = provideUnlockedKeys(ring.keys);
		const parent = newPrivateId();
		const note = newPrivateId();
		const foreign = await seal("Swapped", "task.title", newPrivateId());
		const rows = await collection([
			await task("Milk", { id: parent }),
			await task("Oat milk", { parentId: parent }),
			await task("Bread", {
				id: note,
				sortKey: "a1",
				notes: await seal("Rye\nsliced", "task.notes", note),
			}),
			await task("", { sortKey: "a2", title: foreign }),
			await task("Done thing", { done: true, completedAt: 1 }),
		]);
		const text = await openAll(rows);
		const draw = () =>
			renderToStaticMarkup(
				<PrivateListView rows={rows} text={text} userId="a" listId={listId} />,
			);
		const open = draw();
		for (const shown of [
			"Groceries",
			"Milk",
			"Oat milk",
			"Bread",
			"Rye\nsliced",
		])
			expect(open).toContain(shown);
		// An unreadable title says so. It is not an empty one.
		expect(open).toContain("could not confirm that this text is genuine");
		expect(open).not.toMatch(/Swapped|dtxt1/);
		expect(open).not.toMatch(/<(input|textarea|select|form)|contenteditable/i);
		// The only control opens the completed tasks.
		expect(open.match(/<button/g)).toHaveLength(1);

		ring.lock();
		const locked = draw();
		expect(locked).toContain("Unlock to see your private lists.");
		expect(locked).not.toMatch(
			/Groceries|Milk|Bread|Rye|dtxt1|data-private-task-id/,
		);
	});

	it.each([
		["sink", false],
		["hide", false],
		["keep", true],
	] as const)("places completed tasks as the list asks: %s", async (completedDisplay, inPlace) => {
		stop = provideUnlockedKeys(unlocked().keys);
		const rows = await collection([
			await task("Done thing", { done: true, completedAt: 1 }),
			await task("Milk", { sortKey: "a1" }),
		]);
		const lists = rows.lists.map((list) => ({ ...list, completedDisplay }));
		const open = renderToStaticMarkup(
			<PrivateListView
				rows={{ ...rows, lists }}
				text={await openAll(rows)}
				userId="a"
				listId={listId}
			/>,
		);
		expect(/Done thing.*Milk/s.test(open)).toBe(inPlace);
		// Otherwise they are in the closed group, behind the only control.
		expect(open.includes("<button")).toBe(!inPlace);
	});

	it("says when the list is gone", async () => {
		stop = provideUnlockedKeys(unlocked().keys);
		const rows = await collection([]);
		const text = await openAll(rows);
		expect(
			renderToStaticMarkup(
				<PrivateListView
					rows={{ ...rows, lists: [] }}
					text={text}
					userId="a"
					listId={listId}
				/>,
			),
		).toContain("This private list was not found.");
	});
});

describe("without a server", () => {
	it.each([
		[true, true],
		[true, false],
		[false, false],
	] as const)("says what is here (offline %s, complete %s)", async (offline, complete) => {
		stop = provideUnlockedKeys(unlocked().keys);
		const rows = { ...(await collection([])), offline, complete };
		const text = await openAll(rows);
		const note = complete
			? m.private_offline_saved()
			: m.private_offline_incomplete();
		for (const [drawn, empty] of [
			[
				<PrivateLists
					key="nav"
					rows={rows}
					text={text}
					userId="a"
					openListId={null}
					onOpenList={() => {}}
				/>,
				null,
			],
			[
				<PrivateListView
					key="list"
					rows={rows}
					text={text}
					userId="a"
					listId={listId}
				/>,
				m.list_empty(),
			],
			[
				<PrivateListView
					key="gone"
					rows={rows}
					text={text}
					userId="a"
					listId={newPrivateId()}
				/>,
				m.private_list_not_found(),
			],
		] as const) {
			const html = renderToStaticMarkup(drawn);
			expect(html.includes(note)).toBe(offline);
			if (!empty) continue;
			// A missing row is only called missing when all of them are here.
			expect(html.includes(empty)).toBe(complete);
			expect(html.includes(m.app_loading())).toBe(!offline);
		}
	});
});

describe("the synced rows", () => {
	it("knows which values are still stored", async () => {
		const milk = await task("Milk");
		const rows = await collection([milk]);
		const isStored = storedIn(rows);
		const ref = {
			workspaceId,
			rowId: milk.id,
			field: "task.title" as const,
			value: milk.title,
		};
		expect(isStored(ref)).toBe(true);
		expect(isStored({ ...ref, value: "dtxt1.1.older" })).toBe(false);
		expect(isStored({ ...ref, field: "task.notes" })).toBe(false);
		expect(storedIn({ ...rows, tasks: [] })(ref)).toBe(false);
	});

	it("keeps lists in their workspace, and a subtask without its parent", async () => {
		const lost = await task("Lost", { parentId: newPrivateId() });
		const elsewhere = await task("Elsewhere", { listId: newPrivateId() });
		const rows = await collection([lost, elsewhere]);
		expect(tasksIn(rows, listId).top).toEqual([lost]);
		expect(listsIn(rows, workspaceId)).toHaveLength(1);
		expect(listsIn(rows, newPrivateId())).toEqual([]);
	});
});
