import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Task } from "../../../zero/schema.gen.ts";
import { AssigneePicker } from "./AssigneePicker.tsx";

const fixture = vi.hoisted(() => ({
	cursor: 0,
	slots: [] as unknown[],
	memberships: [] as unknown[],
}));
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
		query === "memberships" ? fixture.memberships : [],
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
function findAll(node: ReactNode, testId: string): Record<string, unknown>[] {
	if (Array.isArray(node))
		return node.flatMap((child) => findAll(child, testId));
	if (!isValidElement<Record<string, unknown>>(node)) return [];
	return [
		...(node.props["data-testid"] === testId ? [node.props] : []),
		...findAll(node.props.children as ReactNode, testId),
	];
}

function find(node: ReactNode, testId: string): Record<string, unknown> {
	const [found] = findAll(node, testId);
	if (!found) throw new Error(`Missing ${testId}`);
	return found;
}

beforeEach(() => {
	fixture.slots = [];
	fixture.memberships = [
		{
			userId: "owner",
			workspaceId: "workspace-1",
			role: "owner",
			workspace: { kind: "shared", name: "Shared" },
			user: { name: "Owner" },
		},
	];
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
	["invalid address", "a#b@example.test", 200],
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
	expect(findAll(render(), "assignee-option")).toHaveLength(2);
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

test.each([
	true,
	false,
])("a directory prefix match is actionable only for a connection (connected: %s)", async (connected) => {
	if (connected) {
		fixture.memberships.push(
			{ userId: "owner", workspaceId: "workspace-2" },
			{ userId: "bob", workspaceId: "workspace-2", user: { name: "Bob" } },
		);
	}
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json([{ id: "bob", name: "Bob", image: null }]),
		)
		.mockResolvedValueOnce(
			Response.json({ link: "https://example.test/invite" }),
		);
	vi.stubGlobal("fetch", fetcher);
	(find(render(), "assignee-email").onChange as (event: unknown) => void)({
		target: { value: "bo" },
	});
	(find(render(), "assignee-email").onKeyDown as (event: unknown) => void)({
		key: "Enter",
	});
	await vi.waitFor(() =>
		expect(find(render(), "assignee-email").disabled).toBe(false),
	);
	const options = findAll(render(), "assignee-option");
	if (!connected) {
		expect(options).toHaveLength(1);
		expect(find(render(), "assignee-lookup-unavailable").children).toBe(
			"assignee_lookup_unavailable",
		);
		return;
	}
	expect(options).toHaveLength(3);
	const option = options[2];
	if (!option) throw new Error("Missing connection lookup option");
	(option.onClick as () => void)();
	(find(render(), "assignee-invite-confirm-submit").onClick as () => void)();
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
	const invite = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
	expect(invite).toMatchObject({
		attachKind: "assign",
		attachTaskId: "task-1",
	});
	expect(invite).not.toHaveProperty("email");
});
