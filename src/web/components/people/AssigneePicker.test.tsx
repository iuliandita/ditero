import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Task } from "../../../zero/schema.gen.ts";
import { AssigneePicker } from "./AssigneePicker.tsx";

const fixture = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useState: (initial: unknown) => {
		const index = fixture.cursor++;
		if (!(index in fixture.slots)) fixture.slots[index] = initial;
		return [
			fixture.slots[index],
			(value: unknown) => {
				fixture.slots[index] = value;
			},
		];
	},
	useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({ userID: "owner" }),
	useQuery: (query: string) => [
		query === "memberships"
			? [
					{
						userId: "owner",
						workspaceId: "workspace-1",
						role: "owner",
						workspace: { kind: "shared", name: "Shared" },
						user: { name: "Owner" },
					},
				]
			: [],
	],
}));
vi.mock("../../../zero/queries.ts", () => ({
	queries: {
		memberships: { mine: () => "memberships" },
		assignees: { mine: () => "assignees" },
	},
}));
vi.mock("../../../zero/mutators.ts", () => ({ mutators: {} }));
vi.mock("../../../paraglide/messages.js", () => ({
	m: new Proxy({}, { get: (_target, key) => () => String(key) }),
}));
vi.mock("../../../paraglide/runtime.js", () => ({ getLocale: () => "en" }));

function render() {
	fixture.cursor = 0;
	return AssigneePicker({
		task: { id: "task-1" } as Task,
		workspaceId: "workspace-1",
	});
}
function find(node: ReactNode, testId: string): Record<string, unknown> {
	function visit(value: ReactNode): Record<string, unknown> | undefined {
		if (!isValidElement<Record<string, unknown>>(value)) return;
		if (value.props["data-testid"] === testId) return value.props;
		const children = value.props.children;
		for (const child of Array.isArray(children) ? children : [children]) {
			const found = visit(child as ReactNode);
			if (found) return found;
		}
	}
	const found = visit(node);
	if (!found) throw new Error(`Missing ${testId}`);
	return found;
}

beforeEach(() => {
	fixture.slots = [];
});
afterEach(() => vi.unstubAllGlobals());

test("an unmatched email can be invited and assigned without identifying an account", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json([]))
		.mockResolvedValueOnce(
			Response.json({ link: "https://example.test/invite" }),
		);
	vi.stubGlobal("fetch", fetcher);
	const email = find(render(), "assignee-email");
	(email.onChange as (event: unknown) => void)({
		target: { value: "guest@example.test" },
	});
	const updated = find(render(), "assignee-email");
	(updated.onKeyDown as (event: unknown) => void)({ key: "Enter" });
	await vi.waitFor(() => find(render(), "assignee-invite-email"));
	(find(render(), "assignee-invite-email").onClick as () => void)();
	find(render(), "assignee-invite-confirm");
	(find(render(), "assignee-invite-confirm-submit").onClick as () => void)();
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
	expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
		email: "guest@example.test",
		attachKind: "assign",
		attachTaskId: "task-1",
	});
});
