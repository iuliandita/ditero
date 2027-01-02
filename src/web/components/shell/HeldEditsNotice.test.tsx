import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { markRefused } from "../../../domain/private-refusal.ts";
import { newPrivateId } from "../../../domain/private-workspace.ts";
import {
	createPrivateQueue,
	type PrivateQueue,
} from "../../lib/private-edit-queue.ts";
import {
	edits,
	gatedSeal,
	unlocked,
} from "../../lib/private-queue.test-util.ts";
import { provideUnlockedKeys } from "../../lib/unlocked-keys.ts";
import {
	heldEdits,
	registerZeroClient,
	retireZeroClients,
} from "../../lib/zero-lifecycle.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { HeldEditsNotice } from "./HeldEditsNotice.tsx";

const render = () =>
	renderToStaticMarkup(
		<ConfirmProvider>
			<HeldEditsNotice />
		</ConfirmProvider>,
	);

let queue: PrivateQueue;
function setup(client: unknown = { type: "success" }) {
	const gate = gatedSeal();
	registerZeroClient(
		"a",
		{
			userID: "a",
			mutate: () => ({
				client: Promise.resolve(client),
				server: new Promise(() => {}),
			}),
			close: async () => {},
		},
		() => {},
		undefined,
		undefined,
		(mutate) => {
			queue = createPrivateQueue({
				userId: "a",
				mutate,
				isStored: () => false,
				mark: () => true,
				seal: gate.seal,
			});
			return queue;
		},
	);
	return { gate, ...unlocked() };
}
const held = () => vi.waitFor(() => expect(heldEdits()).toHaveLength(1));

afterEach(async () => {
	queue.discard("all");
	await retireZeroClients();
	expect(render()).toBe("");
});

it("shows what could not be saved only while its workspace is unlocked", async () => {
	const { gate, keys, lock } = setup();
	gate.hold("Secret title").fail();
	queue.enqueue(edits.list(newPrivateId(), "Secret title"), keys);
	await held();
	expect(render()).not.toContain("Secret title");
	expect(render()).toContain("Unlock the workspace");

	const withdraw = provideUnlockedKeys(keys);
	const html = render();
	expect(html).toContain("Secret title");
	expect(html).toContain('data-reason="seal"');
	expect(html).toContain("Try again");
	expect(html).not.toContain("Unlock the workspace");

	// The key goes before anything renders again.
	lock();
	expect(render()).not.toContain("Secret title");
	withdraw();
	const other = provideUnlockedKeys(unlocked("b").keys);
	expect(render()).not.toContain("Secret title");
	other();
});

it("offers no retry for a refused edit", async () => {
	const { keys } = setup({
		type: "error",
		error: markRefused(
			Object.assign(new Error("access denied"), { type: "app" }),
		),
	});
	queue.enqueue(edits.list(newPrivateId()), keys);
	await held();
	const html = render();
	expect(html).toContain('data-reason="refused"');
	expect(html).toContain("Discard this change");
	expect(html).not.toContain("Try again");
});
