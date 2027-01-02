import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { deriveTextKey, sealText } from "../../domain/e2e/text.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import {
	createPrivateText,
	type PrivateFieldRef,
	type PrivateText,
} from "../lib/e2e/private-text.ts";
import { unlocked } from "../lib/private-queue.test-util.ts";
import { provideUnlockedKeys, unlockedKeys } from "../lib/unlocked-keys.ts";
import { usePrivateField } from "./usePrivateField.ts";

const workspaceId = newPrivateId();
const rowId = newPrivateId();

function Field({ text, value }: { text: PrivateText } & PrivateFieldRef) {
	const state = usePrivateField(text, {
		workspaceId,
		rowId,
		field: "task.title",
		value,
	});
	return <p>{state.status === "ready" ? state.text : state.status}</p>;
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

it("shows the text while the mounted keyring is open and nothing after", async () => {
	const ring = unlocked();
	stop = provideUnlockedKeys(ring.keys);
	const key = await deriveTextKey(new Uint8Array(32).fill(1), workspaceId, 1);
	const ref: PrivateFieldRef = {
		workspaceId,
		rowId,
		field: "task.title",
		value: await sealText("milk", key, "task.title", rowId),
	};
	const text = createPrivateText({ userId: "a", keys: unlockedKeys });
	const shown = () => renderToStaticMarkup(<Field text={text} {...ref} />);
	expect(shown()).toBe("<p>loading</p>");
	text.watch(ref, () => {});
	await vi.waitFor(() => expect(shown()).toBe("<p>milk</p>"));
	ring.lock();
	expect(shown()).toBe("<p>locked</p>");
	stop();
	expect(shown()).toBe("<p>locked</p>");
});
