import { expect, it, vi } from "vitest";
import { createAttachmentRuntime } from "../../../apps/android/src/attachment-runtime.ts";
import { downloadLocalTextFile } from "./local-file-download.ts";

it.each([
	"Android",
	"desktop",
])("writes recovery JSON through the %s save capability", async (host) => {
	const call = vi.fn(async (_op: string, _args?: Record<string, unknown>) => ({
		ok: true,
		saveId: "save-A",
	}));
	const { pickFile } = createAttachmentRuntime(
		() => {},
		"account-A",
		host === "desktop",
		call,
	);
	const filename = "ditero-unsynced-edits.json";
	const text = JSON.stringify({ version: 1, title: "ك".repeat(35_000) });
	await downloadLocalTextFile(
		{ filename, text, type: "application/json" },
		new AbortController().signal,
		pickFile,
	);
	expect(call.mock.calls[0]).toEqual(["save.pick", { filename }]);
	const writes = call.mock.calls.slice(1, -1);
	expect(writes.length).toBeGreaterThan(1);
	writes.forEach(([op, args], seq) => {
		expect(op).toBe("save.write");
		expect(args).toMatchObject({
			saveId: "save-A",
			seq,
			data: expect.any(String),
		});
	});
	expect(
		Buffer.concat(
			writes.map(([, args]) => Buffer.from(args?.data as string, "base64")),
		).toString("utf8"),
	).toBe(text);
	expect(call.mock.calls.at(-1)).toEqual([
		"save.finish",
		{ saveId: "save-A", seq: writes.length },
	]);
});

it("cancels the native file when the viewer closes during a write", async () => {
	const controller = new AbortController();
	const call = vi.fn(async (op: string) => {
		if (op === "save.write") controller.abort();
		return { ok: true, saveId: "save-A" };
	});
	const { pickFile } = createAttachmentRuntime(
		() => {},
		"account-A",
		false,
		call,
	);
	await expect(
		downloadLocalTextFile(
			{
				filename: "ditero-unsynced-edits.json",
				text: "x".repeat(70_000),
				type: "application/json",
			},
			controller.signal,
			pickFile,
		),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(call.mock.calls.map(([op]) => op)).toEqual([
		"save.pick",
		"save.write",
		"save.cancel",
		"save.cancel",
	]);
});
