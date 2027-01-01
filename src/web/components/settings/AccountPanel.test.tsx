import { isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { registerTaskDraftSource } from "../../lib/task-draft-navigation.ts";
import { AccountPanel } from "./AccountPanel.tsx";

const fixture = vi.hoisted(() => ({
	changeServer: vi.fn(async () => {}),
	confirm: vi.fn<() => Promise<boolean>>(),
	hasUnsynced: vi.fn(async () => true),
	signOut: vi.fn(async () => ({ dataKept: false })),
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useState: (initial: unknown) => [initial, vi.fn()],
	useRef: (current: unknown) => ({ current }),
}));
vi.mock("../../lib/native-account.tsx", () => ({
	useNativeAccount: () => ({
		origin: "https://example.com",
		profile: {},
		changeServer: fixture.changeServer,
	}),
}));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: () => ({ signOut: vi.fn(), userId: "user-1" }),
}));
vi.mock("../../lib/sign-out.ts", () => ({
	hasUnsyncedReplicas: fixture.hasUnsynced,
	signOutAndRemoveReplicas: fixture.signOut,
}));
vi.mock("../ui/snackbar.tsx", () => ({
	useSnackbar: () => ({ show: vi.fn() }),
}));
vi.mock("../ui/confirm.tsx", () => ({ useConfirm: () => fixture.confirm }));
vi.mock("./LinkedProvidersPanel.tsx", () => ({
	LinkedProvidersPanel: () => null,
}));

function findAction(
	node: ReactNode,
	match: (props: Record<string, unknown>) => boolean,
): (() => void) | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const action = findAction(child, match);
			if (action) return action;
		}
	}
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	if (typeof node.type === "function" && node.type.name === "AccountContent")
		return findAction(
			(node.type as (props: Record<string, unknown>) => ReactNode)(node.props),
			match,
		);
	if (match(node.props)) return node.props.onClick as () => void;
	return findAction(node.props.children as ReactNode, match);
}

test("Change server can be cancelled while a task draft exists", async () => {
	const dispose = registerTaskDraftSource({
		ids: () => ["draft"],
		subscribe: () => () => {},
	});
	try {
		fixture.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const changeServer = findAction(
			AccountPanel(),
			(props) => props.children === "Change server",
		);
		expect(changeServer).toBeTypeOf("function");
		changeServer?.();
		await vi.waitFor(() => expect(fixture.confirm).toHaveBeenCalledOnce());
		expect(fixture.changeServer).not.toHaveBeenCalled();
		changeServer?.();
		await vi.waitFor(() => expect(fixture.changeServer).toHaveBeenCalledOnce());
		expect(fixture.confirm).toHaveBeenCalledTimes(2);
	} finally {
		dispose();
	}
});

test("signing out asks about drafts once, also when unsynced edits need a choice", async () => {
	const dispose = registerTaskDraftSource({
		ids: () => ["draft"],
		subscribe: () => () => {},
	});
	const press = (testId: string) =>
		findAction(AccountPanel(), (props) => props["data-testid"] === testId)?.();
	try {
		fixture.confirm
			.mockReset()
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(true);
		press("sign-out");
		await vi.waitFor(() => expect(fixture.confirm).toHaveBeenCalledOnce());
		expect(fixture.hasUnsynced).not.toHaveBeenCalled();
		press("sign-out");
		await vi.waitFor(() => expect(fixture.hasUnsynced).toHaveBeenCalledOnce());
		expect(fixture.signOut).not.toHaveBeenCalled();
		press("sign-out-keep-changes");
		await vi.waitFor(() => expect(fixture.signOut).toHaveBeenCalledOnce());
		expect(fixture.confirm).toHaveBeenCalledTimes(2);
	} finally {
		dispose();
	}
});
