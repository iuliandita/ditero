import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, text } from "../../lib/hook-renderer.test-util.ts";
import { unlocked } from "../../lib/private-queue.test-util.ts";
import { provideUnlockedKeys } from "../../lib/unlocked-keys.ts";
import { PrivateRowsProvider } from "./PrivateRowsProvider.tsx";
import type { PrivateRows } from "./rows.ts";

const made = vi.hoisted(() => ({
	workspaces: [] as { id: string }[],
	capable: true,
	server: "https://sync.example" as string | null,
	loaded: 0,
	kept: vi.fn(),
	useQuery: vi.fn(),
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../lib/hook-renderer.test-util.ts")).hookMocks,
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({ userID: "a", server: made.server }),
	useQuery: made.useQuery,
}));
vi.mock("../../lib/secure-context.ts", () => ({
	webCryptoAvailable: () => made.capable,
}));
vi.mock("../../lib/pwa.ts", () => ({ keepPrivateUiOffline: made.kept }));
vi.mock("./private-ui.tsx", async (original) => {
	made.loaded++;
	return original();
});

beforeEach(() => {
	made.capable = true;
	made.useQuery
		.mockReset()
		.mockImplementation((request) => [
			request.query.queryName === "privateWorkspaces.mine"
				? made.workspaces
				: [],
			{ type: "complete" },
		]);
});
afterEach(() => vi.restoreAllMocks());

const asked = () => [
	...new Set(
		made.useQuery.mock.calls.map(([request]) => request.query.queryName),
	),
];
const open = () =>
	mount(
		<PrivateRowsProvider>
			<p>app</p>
		</PrivateRowsProvider>,
	);
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

it("asks for nothing in a browser that could not open the text", async () => {
	made.capable = false;
	made.workspaces = [{ id: "w" }];
	const view = open();
	expect(text(view.render())).toBe("app");
	await settled();
	view.render();
	expect(asked()).toEqual([]);
	expect(made.loaded).toBe(0);
});

it("loads the rows and their code only for an account with a private workspace", async () => {
	made.workspaces = [];
	const without = open();
	without.render();
	await settled();
	without.render();
	expect(asked()).toEqual(["privateWorkspaces.mine"]);
	expect(made.loaded).toBe(0);
	expect(made.kept).not.toHaveBeenCalled();

	made.workspaces = [{ id: "w" }];
	const view = open();
	await vi.waitFor(
		() => {
			view.render();
			expect(asked()).toHaveLength(5);
		},
		{ timeout: 10_000, interval: 50 },
	);
	expect(asked()).toEqual([
		"privateWorkspaces.mine",
		"privateMemberships.mine",
		"privateLists.mine",
		"privateTasks.mine",
		"privateHabitLogs.mine",
	]);
	expect(made.loaded).toBe(1);
	expect(made.kept).toHaveBeenCalledOnce();
	expect(text(view.render())).toBe("app");
});

it.each([
	["https://sync.example", "cached", false],
	[null, "cached", true],
	[null, "unknown", false],
] as const)("with the server at %s takes %s rows for all of them: %s", async (server, type, complete) => {
	const { PrivateRowsSync } = await import("./private-ui.tsx");
	made.server = server;
	made.useQuery.mockReturnValue([[], { type }]);
	const onRows = vi.fn<(rows: PrivateRows | null) => void>();
	mount(
		<PrivateRowsSync
			userId="a"
			workspaces={[]}
			text={{ retain: () => {} } as never}
			onRows={onRows}
		/>,
	).render();
	expect(onRows.mock.lastCall?.[0]).toMatchObject({
		complete,
		offline: server === null,
	});
	made.server = "https://sync.example";
});

it("gives up the text of rows that were removed, and of all with the account", async () => {
	const { PrivateRowsSync } = await import("./private-ui.tsx");
	const task = { id: "t", title: "dtxt1.1.x" };
	let tasks = [task];
	let shown = true;
	made.useQuery.mockImplementation((request) => [
		request.query.queryName === "privateTasks.mine" ? tasks : made.workspaces,
		{ type: "complete" },
	]);
	const retain = vi.fn<(isStored: (ref: object) => boolean) => void>();
	const onRows = vi.fn<(rows: PrivateRows | null) => void>();
	const text = { retain } as never;
	const App = () =>
		shown ? (
			<PrivateRowsSync
				userId="a"
				workspaces={made.workspaces as never}
				text={text}
				onRows={onRows}
			/>
		) : null;
	const view = mount(<App />);
	const isStored = () =>
		retain.mock.lastCall?.[0]({
			workspaceId: "w",
			rowId: "t",
			field: "task.title",
			value: task.title,
		});
	view.render();
	expect(isStored()).toBe(true);
	tasks = [];
	view.render();
	expect(isStored()).toBe(false);

	tasks = [task];
	view.render();
	expect(isStored()).toBe(true);
	shown = false;
	view.render();
	expect(isStored()).toBe(false);
	expect(onRows).toHaveBeenLastCalledWith(null);
});

it.each([
	"settled",
	"unverified",
] as const)("asks for the key of a workspace that arrived after the keys did, beside one that is %s", async (status) => {
	const { PrivateRowsSync } = await import("./private-ui.tsx");
	const { keys } = unlocked();
	const want = vi.fn();
	const activeKey = keys.activeKey;
	const stop = provideUnlockedKeys({
		...keys,
		activeKey: (id) =>
			id === "old" && status === "settled" ? activeKey(id) : undefined,
		privateKeys: {
			...keys.privateKeys,
			status: (id) => (id === "old" ? status : "settled"),
			want,
		},
	});
	made.workspaces = [{ id: "old" }];
	const view = mount(
		<Sync component={PrivateRowsSync} text={{ retain: () => {} } as never} />,
	);
	view.render();
	want.mockClear();
	made.workspaces = [{ id: "old" }, { id: "new" }];
	view.render();
	expect(want).toHaveBeenCalledExactlyOnceWith(["old", "new"]);
	stop();
});
const ignore = () => {};
function Sync({
	component: PrivateRowsSync,
	text,
}: {
	component: typeof import("./private-ui.tsx").PrivateRowsSync;
	text: never;
}) {
	return (
		<PrivateRowsSync
			userId="a"
			workspaces={made.workspaces as never}
			text={text}
			onRows={ignore}
		/>
	);
}
