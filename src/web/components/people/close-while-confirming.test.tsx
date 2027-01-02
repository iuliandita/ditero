import type { ReactElement } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import {
	byTestId,
	find,
	mount,
	text,
} from "../../lib/hook-renderer.test-util.ts";
import { AddKid } from "./AddKid.tsx";
import { InviteDialog } from "./InviteDialog.tsx";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../lib/hook-renderer.test-util.ts")).hookMocks,
	useId: () => "id",
}));
vi.mock("../../lib/auth-client.ts", () => ({
	authClient: { $fetch: confirm },
}));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: () => ({ workspaceKey: async () => null }),
}));
vi.mock("../settings/ConfirmSignInFactor.tsx", () => ({
	ConfirmSignInFactor: "confirm",
}));
vi.mock("./InviteMailNotice", () => ({ InviteMailNotice: "p" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/select", () => ({
	Select: "div",
	SelectContent: "div",
	SelectItem: "div",
	SelectTrigger: "div",
	SelectValue: "div",
}));
vi.mock("@/components/ui/dialog", () => ({
	Dialog: "dialog",
	DialogContent: "div",
	DialogDescription: "p",
	DialogHeader: "header",
	DialogTitle: "h2",
}));

const request = vi.fn<() => Promise<Response>>();
const onCreated = vi.fn();
beforeEach(() => {
	confirm.mockReset();
	request.mockReset();
	onCreated.mockReset();
	vi.stubGlobal("fetch", request);
});

const refusal = () =>
	Response.json({ code: "SIGN_IN_CONFIRMATION_REQUIRED" }, { status: 403 });
const created = () =>
	Response.json({
		id: "i1",
		token: "t",
		link: "https://todo.example/accept#token=t",
		expiresAt: null,
		userId: "u1",
		email: "kid@managed.invalid",
	});
const settled = async () => {
	for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
};

type DialogState = { open: boolean; workspaceId: string };
const dialogs: {
	name: string;
	element: (state: DialogState) => ReactElement;
	fields: string[];
	submit: string;
	result: string;
}[] = [
	{
		name: "invite",
		element: (state) => (
			<InviteDialog
				{...state}
				callerRole="owner"
				onOpenChange={() => {}}
				onCreated={onCreated}
			/>
		),
		fields: ["invite-email"],
		submit: "invite-submit",
		result: "invite-link",
	},
	{
		name: "child account",
		element: (state) => <AddKid {...state} onOpenChange={() => {}} />,
		fields: ["add-kid-name", "add-kid-password"],
		submit: "add-kid-submit",
		result: "add-kid-handle",
	},
];

function open({ element, fields, submit, result }: (typeof dialogs)[number]) {
	const state = { open: true, workspaceId: "w1", mounted: true };
	const Shell = () =>
		state.mounted
			? element({ open: state.open, workspaceId: state.workspaceId })
			: null;
	const view = mount(<Shell />);
	const node = (id: string) => {
		const found = find(view.render(), byTestId(id));
		if (!found) throw new Error(`${id} is missing`);
		return found.props as {
			value: string;
			disabled: boolean;
			onChange(event: object): void;
			onClick(): void;
		};
	};
	const type = (value: string) => {
		for (const id of fields) node(id).onChange({ target: { value } });
	};
	return {
		type,
		prompt: () =>
			find(view.render(), ({ type }) => type === "confirm")?.props as
				| { onConfirmed(): void }
				| undefined,
		change(next: Partial<typeof state>) {
			Object.assign(state, next);
			view.render();
		},
		submit: () => node(submit).onClick(),
		reopen() {
			const dialog = find(view.render(), ({ type }) => type === "dialog");
			const close = dialog?.props.onOpenChange as (open: boolean) => void;
			close(false);
			type("second");
		},
		expectUntouched() {
			const output = view.render();
			expect(find(output, byTestId(result))).toBeUndefined();
			expect(find(output, ({ type }) => type === "confirm")).toBeUndefined();
			expect(
				find(output, ({ props }) => props.role === "alert"),
				text(output),
			).toBeUndefined();
			for (const id of fields) expect(node(id).value).toBe("second");
			expect(node(submit).disabled).toBe(false);
		},
	};
}

test.each(
	dialogs,
)("closing the $name dialog stops the retry after a pending confirmation", async (item) => {
	let confirmed = (_: object) => {};
	confirm.mockReturnValue(
		new Promise((resolve) => {
			confirmed = resolve;
		}),
	);
	request.mockResolvedValueOnce(refusal()).mockResolvedValue(created());
	const dialog = open(item);
	dialog.type("first");
	dialog.submit();
	await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
	dialog.reopen();
	confirmed({ data: { status: true }, error: null });
	await settled();
	expect(request).toHaveBeenCalledOnce();
	dialog.expectUntouched();
});

test.each(
	dialogs,
)("a late answer leaves the reopened $name form alone", async (item) => {
	let answer = (_: Response) => {};
	request.mockReturnValue(
		new Promise((resolve) => {
			answer = resolve;
		}),
	);
	const dialog = open(item);
	dialog.type("first");
	dialog.submit();
	await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
	dialog.reopen();
	answer(created());
	await settled();
	dialog.expectUntouched();
	// The invite exists, so the pending list still gets its link.
	expect(onCreated).toHaveBeenCalledTimes(item.name === "invite" ? 1 : 0);
});

test.each(
	dialogs.flatMap((item) => [
		{ ...item, event: "was closed", change: { open: false } },
		{ ...item, event: "moved on", change: { workspaceId: "w2" } },
		{ ...item, event: "was removed", change: { mounted: false } },
	]),
)("a password accepted after the $name dialog $event sends nothing", async (item) => {
	request.mockResolvedValue(
		Response.json({ code: "PASSWORD_CONFIRMATION_REQUIRED" }, { status: 403 }),
	);
	const dialog = open(item);
	dialog.type("first");
	dialog.submit();
	await settled();
	const prompt = dialog.prompt();
	expect(prompt).toBeDefined();
	dialog.change(item.change);
	expect(dialog.prompt()).toBeUndefined();
	prompt?.onConfirmed();
	await settled();
	expect(request).toHaveBeenCalledOnce();
});
