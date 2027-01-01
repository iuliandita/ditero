import { isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { registerTaskDraftSource } from "../../lib/task-draft-navigation.ts";
import { AccountPanel } from "./AccountPanel.tsx";

const fixture = vi.hoisted(() => ({
	changeServer: vi.fn(async () => {}),
	confirm: vi.fn<() => Promise<boolean>>(),
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock("../../lib/native-account.tsx", () => ({
	useNativeAccount: () => ({
		origin: "https://example.com",
		profile: {},
		changeServer: fixture.changeServer,
	}),
}));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: () => ({}),
}));
vi.mock("../ui/confirm.tsx", () => ({ useConfirm: () => fixture.confirm }));
vi.mock("./LinkedProvidersPanel.tsx", () => ({
	LinkedProvidersPanel: () => null,
}));

function findAction(node: ReactNode): (() => void) | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const action = findAction(child);
			if (action) return action;
		}
	}
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	if (typeof node.type === "function" && node.type.name === "AccountContent")
		return findAction(
			(node.type as (props: Record<string, unknown>) => ReactNode)(node.props),
		);
	if (node.props.children === "Change server")
		return node.props.onClick as () => void;
	return findAction(node.props.children as ReactNode);
}

test("Change server can be cancelled while a task draft exists", async () => {
	const dispose = registerTaskDraftSource({
		ids: () => ["draft"],
		subscribe: () => () => {},
	});
	try {
		fixture.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const changeServer = findAction(AccountPanel());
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
