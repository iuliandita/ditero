import { expect, it, vi } from "vitest";
import type { EarlierEditRecovery } from "../../lib/earlier-edit-recovery.ts";
import {
	byTestId,
	find,
	mount,
	text,
} from "../../lib/hook-renderer.test-util.ts";
import { EarlierEditsDialog } from "./EarlierEditsDialog.tsx";

const { copyText, saveFile, updated } = vi.hoisted(() => ({
	copyText: vi.fn(),
	saveFile: vi.fn(async () => {}),
	updated: vi.fn(),
}));
vi.mock("react", async (original) => {
	const { hookMocks } = await import("../../lib/hook-renderer.test-util.ts");
	return {
		...(await original<typeof import("react")>()),
		...hookMocks,
		useState(initial: unknown) {
			const [value, set] = hookMocks.useState(initial);
			return [
				value,
				(next: unknown) => {
					updated(next);
					(set as (next: unknown) => void)(next);
				},
			];
		},
	};
});
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => ({
	Dialog: "dialog",
	DialogContent: "div",
	DialogDescription: "p",
	DialogHeader: "header",
	DialogTitle: "h2",
	DialogTrigger: "span",
}));
vi.mock("../../lib/clipboard.ts", () => ({ copyText }));
vi.mock("../../lib/local-file-download.ts", () => ({
	downloadLocalTextFile: saveFile,
}));
vi.mock("../../../paraglide/runtime.js", () => ({
	getLocale: () => "en",
	experimentalStaticLocale: undefined,
}));

const recovery: EarlierEditRecovery = {
	edits: [
		{
			mutator: "task.update",
			fields: [{ field: "title", text: "Private edit" }],
		},
		{ mutator: "task.update", fields: [] },
		{ mutator: "task.complete", fields: [] },
		{ mutator: null, fields: [] },
	],
	incomplete: false,
};

function openDialog(
	load: (signal: AbortSignal) => Promise<EarlierEditRecovery>,
	isCurrent = () => true,
	canDownload = false,
) {
	const view = mount(
		<EarlierEditsDialog
			load={load}
			isCurrent={isCurrent}
			canDownload={canDownload}
		/>,
	);
	const setOpen = find(view.render(), (node) => node.type === "dialog")?.props
		.onOpenChange as (open: boolean) => void;
	setOpen(true);
	view.render();
	return { ...view, close: () => setOpen(false) };
}

it("ignores an old account's slow read when its owner changes", async () => {
	const pending = Promise.withResolvers<EarlierEditRecovery>();
	let owner = "first";
	const view = openDialog(
		() => pending.promise,
		() => owner === "first",
	);
	updated.mockClear();
	owner = "second";
	pending.resolve(recovery);
	await pending.promise;
	expect(updated).not.toHaveBeenCalledWith(recovery);
	expect(find(view.render(), byTestId("earlier-edit"))).toBeUndefined();
});

it("aborts a slow read on close and ignores a late result", async () => {
	const pending = Promise.withResolvers<EarlierEditRecovery>();
	const load = vi.fn((_signal: AbortSignal) => pending.promise);
	const view = openDialog(load);
	view.close();
	view.render();
	expect(load.mock.calls[0][0].aborted).toBe(true);
	updated.mockClear();
	pending.resolve(recovery);
	await pending.promise;
	expect(updated).not.toHaveBeenCalledWith(recovery);
});

it("shows a failed copy and keeps its button available without announcing success", async () => {
	copyText.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const view = openDialog(async () => recovery);
	const output = await view.until(
		(tree) => !!find(tree, byTestId("earlier-edit")),
	);
	expect(text(output)).toContain("Change without text");
	expect(text(output)).toContain("Unsupported edit");
	const copy = find(
		output,
		(node) => node.type === "button" && text(node.children) === "Copy",
	)?.props.onClick as () => void;
	copy();
	const failed = await view.until(
		(tree) => !!find(tree, (node) => node.props.role === "alert"),
	);
	expect(copyText).toHaveBeenLastCalledWith("Private edit");
	expect(text(failed)).not.toContain("Copied");
	copy();
	const copied = await view.until((tree) => text(tree).includes("Copied"));
	expect(find(copied, (node) => node.props.role === "alert")).toBeUndefined();
});

it("uses the action label for textless edits when it has one", async () => {
	const view = openDialog(async () => ({
		...recovery,
		edits: recovery.edits.filter((edit) => edit.fields.length === 0),
	}));
	const output = await view.until(
		(tree) => !!find(tree, byTestId("earlier-edit")),
	);
	expect(text(output)).toContain("Changed task");
	expect(text(output)).toContain("Change without text");
	expect(text(output)).toContain("Unsupported edit");
});

it("checks ownership before starting a download with the loaded edits", async () => {
	let owner = true;
	const view = openDialog(
		async () => recovery,
		() => owner,
		true,
	);
	const output = await view.until(
		(tree) => !!find(tree, byTestId("earlier-edit")),
	);
	const download = find(
		output,
		(node) =>
			node.props["aria-describedby"] === "earlier-edits-download-privacy",
	)?.props.onClick as () => void;
	owner = false;
	download();
	expect(saveFile).not.toHaveBeenCalled();

	owner = true;
	download();
	expect(saveFile).toHaveBeenCalledWith(
		expect.objectContaining({
			text: JSON.stringify({ version: 1, ...recovery }, null, 2),
		}),
		expect.any(AbortSignal),
		undefined,
	);
});
