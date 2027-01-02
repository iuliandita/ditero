import { beforeEach, expect, test, vi } from "vitest";
import type { Role } from "../../../domain/role.ts";
import { m } from "../../../paraglide/messages.js";
import { find, mount, text } from "../../lib/hook-renderer.test-util.ts";
import type { RowAction } from "../ui/row-action.ts";
import { MembersPanel } from "./MembersPanel.tsx";

const app = vi.hoisted(() => ({
	confirm: vi.fn(),
	mutate: vi.fn(),
	native: null as object | null,
	pending: vi.fn<() => Promise<number>>(),
	connection: "connected",
	rows: [] as object[],
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../lib/hook-renderer.test-util.ts")).hookMocks,
	useId: () => "id",
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({
		userID: "me",
		mutate: app.mutate,
		pendingMutations: app.pending,
		connection: { state: { current: { name: app.connection } } },
	}),
	useQuery: (query: string) => [query === "members" ? app.rows : []],
}));
vi.mock("../../../zero/queries.ts", () => ({
	queries: {
		memberships: { mine: () => "members" },
		invites: { forWorkspace: () => "invites" },
	},
}));
vi.mock("../../lib/auth-client.ts", () => ({
	authClient: { $fetch: app.confirm },
}));
vi.mock("../../lib/native-account.tsx", () => ({
	useNativeAccount: () => app.native,
}));
vi.mock("../settings/ConfirmSignInFactor.tsx", () => ({
	ConfirmSignInFactor: "confirm",
}));
vi.mock("../settings/NativeBrowserSettings.tsx", () => ({
	NativeBrowserSettings: "browser-note",
}));
vi.mock("../ui/confirm.tsx", () => ({ useConfirm: () => async () => true }));
vi.mock("../ui/row-actions.tsx", () => ({ RowActions: "row-actions" }));
vi.mock("./AddKid.tsx", () => ({ AddKid: () => null }));
vi.mock("./InviteDialog.tsx", () => ({ InviteDialog: () => null }));
vi.mock("./avatar.tsx", () => ({ MemberAvatar: "img" }));
vi.mock("@/lib/use-media-query", () => ({ useIsDesktop: () => true }));
vi.mock("@/components/ui/badge", () => ({ Badge: "b" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/sheet", () => ({
	Sheet: "sheet",
	SheetContent: "div",
	SheetDescription: "p",
	SheetFooter: "footer",
	SheetHeader: "header",
	SheetTitle: "h2",
}));

const request = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const row = (id: string, role: Role) => ({
	id,
	userId: id,
	workspaceId: "w1",
	role,
	workspace: { kind: "shared", ownerId: "me" },
	user: { name: id },
});
beforeEach(() => {
	app.confirm.mockReset();
	app.mutate.mockReset().mockReturnValue({ client: Promise.resolve({}) });
	app.native = null;
	app.pending.mockReset().mockResolvedValue(0);
	app.connection = "connected";
	app.rows = [row("me", "owner"), row("sam", "member")];
	request.mockReset();
	vi.stubGlobal("fetch", request);
	vi.stubGlobal("navigator", { onLine: true });
	vi.spyOn(console, "error").mockImplementation(() => {});
});

const refusal = (code: string) => Response.json({ code }, { status: 403 });
const settled = async () => {
	for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
};

function panel() {
	const state = { open: true, workspaceId: "w1" };
	const Shell = () => (
		<MembersPanel
			open={state.open}
			workspaceId={state.workspaceId}
			workspaceName="Home"
			onOpenChange={() => {}}
		/>
	);
	const view = mount(<Shell />);
	const shown = () => view.render();
	const roles = () => {
		const menu = (actions: unknown) =>
			(actions as RowAction[]).find(
				({ id, hidden }) => id === "role" && !hidden,
			);
		const sam = find(
			shown(),
			({ type, props }) =>
				type === "row-actions" && menu(props.actions) !== undefined,
		);
		return menu(sam?.props.actions)?.submenu ?? [];
	};
	return {
		state,
		shown,
		roles,
		choose: (role: Role) =>
			roles()
				.find(({ id }) => id === `role:${role}`)
				?.onSelect?.(),
		alert: () => {
			const found = find(shown(), ({ props }) => props.role === "alert");
			return found && text([found]);
		},
		prompt: () =>
			find(shown(), ({ type }) => type === "confirm")?.props as
				| { action: string; onConfirmed(): void }
				| undefined,
	};
}

test("a raise goes over HTTP and asks for the password only when refused", async () => {
	request
		.mockResolvedValueOnce(refusal("PASSWORD_CONFIRMATION_REQUIRED"))
		.mockResolvedValueOnce(Response.json({}));
	const view = panel();
	expect(view.prompt()).toBeUndefined();
	view.choose("admin");
	expect(text(view.shown())).toContain(m.quiet_hours_saving());
	expect(
		view.roles().every(({ disabledReason }) => disabledReason !== undefined),
	).toBe(true);
	await settled();
	expect(view.prompt()?.action).toBe("raise-member-role");
	expect(text(view.shown())).not.toContain(m.quiet_hours_saving());
	view.prompt()?.onConfirmed();
	await settled();
	expect(view.prompt()).toBeUndefined();
	expect(view.alert()).toBeUndefined();
	expect(app.mutate).not.toHaveBeenCalled();
	expect(
		request.mock.calls.map(([path, { body }]) => [path, String(body)]),
	).toEqual(
		Array(2).fill([
			"/api/membership/role",
			JSON.stringify({ id: "sam", role: "admin" }),
		]),
	);
});

test.each([
	["admin", "member"],
	["admin", "viewer"],
	["viewer", "member"],
	["owner", "admin"],
] as const)("%s to %s stays a sync edit", async (from, to) => {
	app.rows = [row("me", "owner"), row("sam", from)];
	panel().choose(to);
	await settled();
	expect(app.mutate).toHaveBeenCalledOnce();
	expect(request).not.toHaveBeenCalled();
});

test("without a connection the change is reported as not saved", async () => {
	request.mockRejectedValue(new TypeError("Failed to fetch"));
	const view = panel();
	view.choose("owner");
	await settled();
	expect(view.alert()).toBe(m.mutation_offline_not_saved());
	expect(view.roles()[0].disabledReason).toBeUndefined();
});

test("a raise waits until the edits queued in this browser were sent", async () => {
	let sent = (_: number) => {};
	app.pending.mockReturnValueOnce(
		new Promise((resolve) => {
			sent = resolve;
		}),
	);
	request.mockResolvedValue(Response.json({}));
	const view = panel();
	view.choose("admin");
	await settled();
	expect(request).not.toHaveBeenCalled();
	expect(text(view.shown())).toContain(m.quiet_hours_saving());
	sent(1);
	await settled();
	expect(request).not.toHaveBeenCalled();
	await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
	await settled();
	expect(view.alert()).toBeUndefined();
	expect(text(view.shown())).not.toContain(m.quiet_hours_saving());
});

test("closing the panel stops a raise that still waits", async () => {
	let sent = (_: number) => {};
	app.pending.mockReturnValueOnce(
		new Promise((resolve) => {
			sent = resolve;
		}),
	);
	const view = panel();
	view.choose("admin");
	view.state.open = false;
	view.shown();
	sent(0);
	await settled();
	expect(request).not.toHaveBeenCalled();
	expect(view.alert()).toBeUndefined();
});

test.each([
	["just offline", false, "connected", m.mutation_offline_not_saved],
	["a server out of reach", true, "connecting", m.mutation_offline_not_saved],
	["a server that does not answer", true, "connected", m.pat_error_retry],
] as const)("nothing is sent while older edits wait: %s", async (_, onLine, connection, message) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		vi.stubGlobal("navigator", { onLine });
		app.connection = connection;
		app.pending.mockResolvedValue(1);
		const view = panel();
		view.choose("admin");
		await vi.advanceTimersByTimeAsync(11_000);
		expect(request).not.toHaveBeenCalled();
		expect(view.alert()).toBe(message());
		expect(view.roles()[0].disabledReason).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

test.each([
	["the panel closed", { open: false }],
	["another workspace was opened", { workspaceId: "w2" }],
])("a password accepted after %s sends nothing", async (_, change) => {
	request.mockResolvedValue(refusal("PASSWORD_CONFIRMATION_REQUIRED"));
	const view = panel();
	view.choose("admin");
	await settled();
	const prompt = view.prompt();
	Object.assign(view.state, change);
	view.shown();
	expect(view.prompt()).toBeUndefined();
	prompt?.onConfirmed();
	await settled();
	expect(request).toHaveBeenCalledOnce();
});

test("another refusal is reported without asking again", async () => {
	request.mockResolvedValue(
		new Response("access denied: need admin+", { status: 403 }),
	);
	const view = panel();
	view.choose("admin");
	await settled();
	expect(view.alert()).toBe(m.mutation_failed());
	expect(view.prompt()).toBeUndefined();
});

test("closing the panel stops the retry after a pending confirmation", async () => {
	let confirmed = (_: object) => {};
	app.confirm.mockReturnValue(
		new Promise((resolve) => {
			confirmed = resolve;
		}),
	);
	request.mockResolvedValue(refusal("SIGN_IN_CONFIRMATION_REQUIRED"));
	const view = panel();
	view.choose("admin");
	await vi.waitFor(() => expect(app.confirm).toHaveBeenCalledOnce());
	view.state.open = false;
	view.shown();
	confirmed({ data: { status: true }, error: null });
	await settled();
	expect(request).toHaveBeenCalledOnce();
	expect(view.alert()).toBeUndefined();
	expect(view.roles()[0].disabledReason).toBeUndefined();
});

test("the apps offer the browser instead of a request that cannot work", async () => {
	app.native = {};
	const view = panel();
	view.choose("admin");
	await settled();
	const note = find(view.shown(), ({ type }) => type === "browser-note");
	expect(note?.props).toMatchObject({
		section: "security",
		note: m.member_role_browser_note(),
	});
	expect(request).not.toHaveBeenCalled();
	expect(app.mutate).not.toHaveBeenCalled();
	view.choose("viewer");
	await settled();
	expect(app.mutate).toHaveBeenCalledOnce();
	expect(
		find(view.shown(), ({ type }) => type === "browser-note"),
	).toBeUndefined();
});
