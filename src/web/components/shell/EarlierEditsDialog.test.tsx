import { expect, it, vi } from "vitest";
import { deriveTextKey, sealText } from "../../../domain/e2e/text.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import type { EarlierEditRecovery } from "../../lib/earlier-edit-recovery.ts";
import {
	byTestId,
	find,
	mount,
	text,
} from "../../lib/hook-renderer.test-util.ts";
import { unlocked } from "../../lib/private-queue.test-util.ts";
import { provideUnlockedKeys } from "../../lib/unlocked-keys.ts";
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
// The opener of the dialog, to see what it still holds.
const openers = vi.hoisted(
	() => [] as import("../../lib/e2e/private-text.ts").PrivateText[],
);
vi.mock("../../lib/e2e/private-text.ts", async (original) => {
	const actual =
		await original<typeof import("../../lib/e2e/private-text.ts")>();
	return {
		...actual,
		createPrivateText: (
			...args: Parameters<typeof actual.createPrivateText>
		) => {
			const text = actual.createPrivateText(...args);
			openers.push(text);
			return text;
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
vi.mock("../e2e/UnlockDialog.tsx", () => ({ UnlockDialog: "unlock" }));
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
			userId="a"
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

it("opens private text only while unlocked, and never puts it in the file", async () => {
	const workspaceId = newPrivateId();
	const id = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1);
	const sealed = {
		workspaceId,
		id,
		keyVersion: 1,
		fields: { "task.title": await sealText("Secret", key, "task.title", id) },
	};
	const privateEdit = { mutator: "privateTask.update", fields: [], sealed };
	const hasText = (tree: Parameters<typeof text>[0]) =>
		!!find(tree, byTestId("earlier-edit-text"));

	const only = openDialog(
		async () => ({ edits: [privateEdit], incomplete: false }),
		undefined,
		true,
	);
	const locked = await only.until((tree) =>
		text(tree).includes("Changed task"),
	);
	expect(text(locked)).toContain("Unlock the workspace");
	expect(text(locked)).not.toContain("Download");
	expect(hasText(locked)).toBe(false);
	only.close();

	const view = openDialog(
		async () => ({ ...recovery, edits: [...recovery.edits, privateEdit] }),
		undefined,
		true,
	);
	const ring = unlocked();
	const stop = provideUnlockedKeys(ring.keys);
	const shown = await view.until((tree) => text(tree).includes("Secret"));
	expect(text(shown)).not.toContain("Unlock the workspace");
	expect(text(shown)).toContain("private workspaces are not in the file");

	saveFile.mockClear();
	const download = find(
		shown,
		(node) =>
			node.props["aria-describedby"] === "earlier-edits-download-privacy",
	)?.props.onClick as () => void;
	download();
	expect(saveFile).toHaveBeenCalledWith(
		expect.objectContaining({
			text: JSON.stringify({ version: 1, ...recovery }, null, 2),
		}),
		expect.any(AbortSignal),
		undefined,
	);

	const copies = () => {
		const buttons: (() => void)[] = [];
		find(shown, (node) => {
			if (node.type === "button" && text(node.children) === "Copy")
				buttons.push(node.props.onClick as () => void);
			return false;
		});
		return buttons;
	};
	const copy = copies().at(-1) as () => void;
	copyText.mockReset().mockResolvedValue(true);
	copy();
	expect(copyText).toHaveBeenCalledWith("Secret");
	// A button drawn before the lock copies nothing after it.
	copyText.mockClear();
	ring.lock();
	copy();
	expect(copyText).not.toHaveBeenCalled();
	stop();
	expect(text(view.render())).not.toContain("Secret");
});

it("forgets the text of an edit that a refresh no longer finds", async () => {
	const workspaceId = newPrivateId();
	const id = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1);
	const sealed = {
		workspaceId,
		id,
		keyVersion: 1,
		fields: { "task.title": await sealText("Secret", key, "task.title", id) },
	};
	const stop = provideUnlockedKeys(unlocked().keys);
	const load = vi
		.fn<() => Promise<EarlierEditRecovery>>()
		.mockResolvedValueOnce({
			edits: [{ mutator: "privateTask.update", fields: [], sealed }],
			incomplete: false,
		})
		.mockResolvedValue({ edits: [], incomplete: false });
	const view = openDialog(load);
	const shown = await view.until((tree) => text(tree).includes("Secret"));
	expect(openers.at(-1)?.size().entries).toBe(1);
	const refresh = find(
		shown,
		(node) => node.type === "button" && text(node.children) === "Refresh",
	)?.props.onClick as () => void;
	refresh();
	await view.until((tree) => text(tree).includes("No "));
	expect(openers.at(-1)?.size().entries).toBe(0);
	stop();
});
