import { isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { NameDialog } from "./NameDialog.tsx";

const fixture = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useState: (initial: unknown) => {
		const slot = fixture.cursor++;
		if (!(slot in fixture.slots)) fixture.slots[slot] = initial;
		return [
			fixture.slots[slot],
			(value: unknown) => {
				fixture.slots[slot] = value;
			},
		];
	},
	useRef: (initial: unknown) => {
		const slot = fixture.cursor++;
		if (!(slot in fixture.slots)) fixture.slots[slot] = { current: initial };
		return fixture.slots[slot];
	},
}));
vi.mock("../../../paraglide/messages.js", () => ({
	m: new Proxy({}, { get: (_target, key) => () => String(key) }),
}));

function find(
	node: ReactNode,
	prop: string,
	value: string,
): Record<string, unknown> | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const match = find(child, prop, value);
			if (match) return match;
		}
	}
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	return node.props[prop] === value
		? node.props
		: find(node.props.children as ReactNode, prop, value);
}

test("the name dialog keeps the typed name and stays open when a write is refused", async () => {
	const onOpenChange = vi.fn();
	const onSubmit = vi.fn(async (_value, onError: (message: string) => void) => {
		onError("Limit reached");
		return false;
	});
	const render = () => {
		fixture.cursor = 0;
		return NameDialog({
			open: true,
			initialName: "Initial",
			title: "Rename",
			fieldLabel: "Title",
			testId: "rename",
			maxLength: 10,
			onSubmit,
			onOpenChange,
		});
	};
	const control = (id: string) => {
		const props = find(render(), "data-testid", id);
		if (!props) throw new Error(`Missing ${id}`);
		return props;
	};
	const input = () => control("rename-input");
	const save = () => control("rename-save");
	(input().onChange as (event: unknown) => void)({
		target: { value: "Too long to send" },
	});
	await (save().onClick as () => Promise<void>)();
	expect(onSubmit).not.toHaveBeenCalled();
	expect(find(render(), "role", "alert")?.children).toBe(
		"mutator_limit_characters",
	);
	expect(input().value).toBe("Too long to send");
	(input().onChange as (event: unknown) => void)({
		target: { value: "Valid name" },
	});
	await (save().onClick as () => Promise<void>)();
	expect(onSubmit).toHaveBeenCalledWith("Valid name", expect.any(Function));
	expect(onOpenChange).not.toHaveBeenCalled();
	expect(input().value).toBe("Valid name");
	expect(find(render(), "role", "alert")?.children).toBe("Limit reached");
});
