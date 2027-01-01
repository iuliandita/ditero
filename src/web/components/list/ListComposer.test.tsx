import { isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import type { List } from "../../../zero/schema.gen.ts";
import { type ComposerDraft, ListComposer } from "./ListComposer.tsx";

const fixture = vi.hoisted(() => ({
	mutate: vi.fn(),
}));

vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useState: (initial: unknown) => [initial, vi.fn()],
	useRef: (initial: unknown) => ({ current: initial }),
	useMemo: (factory: () => unknown) => factory(),
	useEffect: () => {},
	useLayoutEffect: () => {},
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({ mutate: fixture.mutate }),
}));
vi.mock("../../../zero/mutators.ts", () => ({
	mutators: { task: { create: (input: unknown) => input } },
}));
vi.mock("./TitleSuggestInput.tsx", () => ({ TitleSuggestInput: "task-input" }));

function findInput(node: ReactNode): Record<string, unknown> | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = findInput(child);
			if (found) return found;
		}
	}
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	return node.props["data-testid"] === "new-task"
		? node.props
		: findInput(node.props.children as ReactNode);
}

test.each([
	{ accepted: true, next: "eggs", expected: "eggs" },
	{ accepted: false, next: "eggs", expected: "eggs" },
	{ accepted: false, next: "", expected: "milk" },
])("inline add clears before the local write (accepted=$accepted, next=$next)", async ({
	accepted,
	next,
	expected,
}) => {
	const original: ComposerDraft = { text: "milk", kept: [] };
	let draft = original;
	let settle!: (ok: boolean) => void;
	const finished = new Promise<boolean>((resolve) => {
		settle = resolve;
	});
	const run = vi.fn(() => finished);
	const list = { id: "list", workspaceId: "workspace" } as List;
	const field = () => {
		const input = findInput(
			ListComposer({
				list,
				kind: "shopping",
				lists: [list],
				tasks: [],
				labels: [],
				canAttach: true,
				isDesktop: true,
				inputRef: { current: null },
				candidates: [],
				run,
				draft,
				onDraft: (next) => {
					draft = typeof next === "function" ? next(draft) : next;
				},
				focusHandoff: { current: null },
			}),
		);
		if (!input) throw new Error("Missing inline add field");
		return input;
	};
	(field().onSubmit as () => void)();
	expect(run).toHaveBeenCalledOnce();
	expect(fixture.mutate).toHaveBeenLastCalledWith(
		expect.objectContaining({ title: "milk" }),
	);
	expect(field().value).toBe("");
	if (next) (field().onChange as (value: string) => void)(next);
	settle(accepted);
	await finished;
	expect(field().value).toBe(expected);
	expect(draft.refused ?? []).toEqual(!accepted && next ? [original.text] : []);
	if (!accepted && next) {
		(field().onChange as (value: string) => void)("eggs and oats");
		expect(draft.refused).toEqual([original.text]);
	}
});
