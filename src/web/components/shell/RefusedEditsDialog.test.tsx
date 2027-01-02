import { afterEach, expect, it, vi } from "vitest";
import { deriveTextKey, sealText } from "../../../domain/e2e/text.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import {
	byTestId,
	find,
	mount,
	text,
} from "../../lib/hook-renderer.test-util.ts";
import { unlocked } from "../../lib/private-queue.test-util.ts";
import type { PrivateRefusedEdit } from "../../lib/refused-edits.ts";
import { provideUnlockedKeys } from "../../lib/unlocked-keys.ts";
import { RefusedEditsDialog } from "./RefusedEditsDialog.tsx";

const lists = vi.hoisted(() => ({
	standard: { store: null, edits: null, failed: false } as object,
	sealed: { store: null, edits: null, failed: false } as object,
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../lib/hook-renderer.test-util.ts")).hookMocks,
}));
vi.mock("@rocicorp/zero/react", () => ({ useZero: () => ({ userID: "a" }) }));
vi.mock("../../hooks/useSyncStatus.ts", () => ({
	useRefusedEdits: () => lists.standard,
	usePrivateRefusedEdits: () => lists.sealed,
}));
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
}));
vi.mock("../e2e/UnlockDialog.tsx", () => ({ UnlockDialog: "unlock" }));
vi.mock("../../../paraglide/runtime.js", () => ({
	getLocale: () => "en",
	experimentalStaticLocale: undefined,
}));

const workspaceId = newPrivateId();
const store = () => ({
	load: vi.fn(async () => {}),
	dismiss: vi.fn(async () => {}),
});

async function refusal(over: Partial<PrivateRefusedEdit> = {}) {
	const id = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1);
	return {
		id: "p1",
		mutator: "privateTask.update",
		// The row was deleted elsewhere before this edit arrived.
		reason: "not_found",
		limit: null,
		createdAt: 2,
		recovery: {
			workspaceId,
			id,
			keyVersion: 1,
			fields: { "task.title": await sealText("Secret", key, "task.title", id) },
		},
		...over,
	} satisfies PrivateRefusedEdit;
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

const dialog = () =>
	mount(
		<RefusedEditsDialog open onOpenChange={() => {}} onClosed={() => {}} />,
	);

it("opens a private refusal after unlocking, though its row is gone", async () => {
	const sealed = store();
	lists.standard = {
		store: store(),
		edits: [
			{
				id: "s1",
				mutator: "task.update",
				reason: "denied",
				limit: null,
				createdAt: 1,
				fields: [{ field: "title", text: "Tea" }],
			},
		],
		failed: false,
	};
	lists.sealed = { store: sealed, edits: [await refusal()], failed: false };
	const view = dialog();
	const locked = text(view.render());
	expect(sealed.load).toHaveBeenCalledOnce();
	expect(locked).toContain("Unlock the workspace to see what you wrote.");
	expect(locked).toContain("Tea");
	expect(locked).not.toMatch(/dtxt|Secret/);

	const ring = unlocked();
	stop = provideUnlockedKeys(ring.keys);
	const shown = await view.until((tree) => text(tree).includes("Secret"));
	expect(text(shown)).not.toContain("Unlock the workspace");
	// The newest first, whichever list it came from.
	expect(text(shown).indexOf("Secret")).toBeLessThan(
		text(shown).indexOf("Tea"),
	);

	const dismiss = find(shown, (node) => "data-refused-dismiss" in node.props)
		?.props.onClick as () => void;
	dismiss();
	expect(sealed.dismiss).toHaveBeenCalledWith("p1");

	ring.lock();
	expect(text(view.render())).not.toContain("Secret");
});

it("says when the text was not kept, and when it cannot be read", async () => {
	stop = provideUnlockedKeys(unlocked("a", 2).keys);
	lists.standard = { store: store(), edits: [], failed: false };
	lists.sealed = {
		store: store(),
		edits: [await refusal(), await refusal({ id: "p2", recovery: null })],
		failed: false,
	};
	const shown = await dialog().until((tree) =>
		text(tree).includes("does not have the key"),
	);
	expect(text(shown)).toContain("was not kept");
	expect(find(shown, byTestId("refused-edit-text"))).toBeUndefined();
});

it("forgets the text of a dismissed edit while the dialog stays open", async () => {
	stop = provideUnlockedKeys(unlocked().keys);
	lists.standard = { store: store(), edits: [], failed: false };
	const kept = await refusal({ id: "p2" });
	lists.sealed = {
		store: store(),
		edits: [await refusal(), kept],
		failed: false,
	};
	const view = dialog();
	await view.until((tree) => text(tree).split("Secret").length === 3);
	expect(openers.at(-1)?.size().entries).toBe(2);
	lists.sealed = { ...lists.sealed, edits: [kept] };
	view.render();
	expect(openers.at(-1)?.size().entries).toBe(1);
	expect(text(view.render())).toContain("Secret");
});
