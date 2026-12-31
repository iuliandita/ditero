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

test.each([
	["invalid text", "not-an-email", 200],
	["failed lookup", "guest@example.test", 500],
] as const)("%s never offers an invitation", async (_case, query, status) => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValue(
			status === 200 ? Response.json([]) : new Response(null, { status }),
		);
	vi.stubGlobal("fetch", fetcher);
	(find(render(), "assignee-email").onChange as (event: unknown) => void)({
		target: { value: query },
	});
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	await vi.waitFor(() => {
		expect(fetcher).toHaveBeenCalledOnce();
		expect(find(render(), "assignee-email").disabled).toBe(false);
	});
	expect(() => find(render(), "assignee-invite-email")).toThrow();
});

test("a lookup that finds a member keeps their assign toggle", async () => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([{ id: "owner", name: "Owner", image: null }]),
			),
	);
	(find(render(), "assignee-email").onChange as (event: unknown) => void)({
		target: { value: "owner@example.test" },
	});
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	await vi.waitFor(() =>
		expect(find(render(), "assignee-email").disabled).toBe(false),
	);
	expect(() => find(render(), "assignee-invite-email")).toThrow();
	function countOptions(node: ReactNode): number {
		if (Array.isArray(node))
			return node.reduce<number>(
				(count, child) => count + countOptions(child),
				0,
			);
		if (!isValidElement<Record<string, unknown>>(node)) return 0;
		const children = node.props.children;
		return (
			(node.props["data-testid"] === "assignee-option" ? 1 : 0) +
			(Array.isArray(children) ? children : [children]).reduce<number>(
				(count, child) => count + countOptions(child as ReactNode),
				0,
			)
		);
	}
	expect(countOptions(render())).toBe(2);
});

test("a network failure clears an earlier empty lookup", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json([]))
		.mockRejectedValueOnce(new Error("network error"));
	vi.stubGlobal("fetch", fetcher);
	(find(render(), "assignee-email").onChange as (event: unknown) => void)({
		target: { value: "guest@example.test" },
	});
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	await vi.waitFor(() => find(render(), "assignee-invite-email"));
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	await vi.waitFor(() => {
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(find(render(), "assignee-email").disabled).toBe(false);
	});
	expect(() => find(render(), "assignee-invite-email")).toThrow();
});

test("a lookup that finishes after the picker closes does not offer an invite for cleared input", async () => {
	let resolveLookup!: (response: Response) => void;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>().mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveLookup = resolve;
				}),
		),
	);
	(find(render(), "assignee-email").onChange as (event: unknown) => void)({
		target: { value: "guest@example.test" },
	});
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	const popover = render().props.children as {
		props: { onOpenChange: (open: boolean) => void };
	};
	popover.props.onOpenChange(false);
	resolveLookup(Response.json([{ id: "guest", name: "Guest", image: null }]));
	await vi.waitFor(() =>
		expect(find(render(), "assignee-email").disabled).toBe(false),
	);
	function containsGuest(node: ReactNode): boolean {
		if (Array.isArray(node)) return node.some(containsGuest);
		if (!isValidElement<Record<string, unknown>>(node)) return node === "Guest";
		return containsGuest(node.props.children as ReactNode);
	}
	expect(containsGuest(render())).toBe(false);
});
