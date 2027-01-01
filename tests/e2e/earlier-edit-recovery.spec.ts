import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { cookieName } from "../../src/paraglide/runtime.js";
import {
	sidebarLists,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

async function savedCopy(page: Page, title: string, damage = false) {
	return page.evaluate(
		async ({ title, damage }) => {
			const done = <T>(request: IDBRequest<T>) =>
				new Promise<T>((resolve, reject) => {
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
			for (const { name } of await indexedDB.databases()) {
				if (!name?.startsWith("rep:zero-")) continue;
				const db = await done(indexedDB.open(name));
				try {
					const store = db
						.transaction("chunks", damage ? "readwrite" : "readonly")
						.objectStore("chunks");
					const keys = await done(store.getAllKeys());
					for (const key of keys) {
						if (typeof key !== "string" || !/^c\/.+\/d$/.test(key)) continue;
						const data = await done(store.get(key));
						if (data?.meta?.mutatorArgsJSON?.title !== title) continue;
						if (damage) {
							await done(
								store.put(-1, `c/${await done(store.get("h/clients"))}/r`),
							);
							data.meta.mutatorArgsJSON.inviteToken = "hidden-test-invite";
							await done(store.put(data, key));
						}
						return {
							name,
							bytes: JSON.stringify([keys, await done(store.getAll())]),
						};
					}
				} finally {
					db.close();
				}
			}
			return null;
		},
		{ title, damage },
	);
}

test("reads, copies and downloads a kept offline edit without sending a push", async ({
	page,
	context,
}, testInfo) => {
	test.setTimeout(120_000);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	let phase: "setup" | "hold" | "recovery" = "setup";
	const held: string[] = [];
	const recoveryPushes: string[] = [];
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const text = message.toString();
			const frame: unknown = JSON.parse(text);
			if (Array.isArray(frame) && frame[0] === "push") {
				if (phase === "hold") {
					held.push(text);
					return;
				}
				if (phase === "recovery") recoveryPushes.push(text);
			}
			server.send(message);
		});
	});

	await signUp(page, uniqueEmail("earlier-edits"));
	await waitWorkspaceReady(page);
	const list = "Recovery test list";
	await page.getByTestId("sidebar-create").click();
	await page.getByTestId("sidebar-new-list").click();
	await page.getByTestId("new-list").fill(list);
	await page.getByTestId("new-list-submit").click();
	await sidebarLists(page)
		.getByRole("button", { name: list, exact: true })
		.click();
	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "synced");

	phase = "hold";
	const title = `Offline ${crypto.randomUUID()} ${"wide".repeat(35)}`;
	await page.getByTestId("new-task").fill(title);
	await page.getByTestId("new-task-submit").click();
	await expect(
		page.getByTestId("list").getByText(title, { exact: true }),
	).toBeVisible();
	await expect
		.poll(() => held.some((frame) => frame.includes(title)))
		.toBe(true);
	await expect
		.poll(() => savedCopy(page, title), { timeout: 20_000 })
		.not.toBeNull();

	const url = page.url();
	await page.goto(new URL("/api/config", url).href);
	const damaged = await savedCopy(page, title, true);
	expect(damaged).not.toBeNull();
	expect(damaged?.bytes).toContain("hidden-test-invite");

	phase = "recovery";
	await context.addCookies([{ name: cookieName, value: "ar", url }]);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(url);
	await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
	const notice = page.getByTestId("earlier-unsynced-edits");
	const view = notice.getByRole("button", {
		name: "عرض التعديلات غير المُزامَنة",
	});
	await expect(view).toBeVisible({ timeout: 30_000 });
	await view.click();
	const dialog = page.getByRole("dialog", {
		name: "تعديلات غير مُزامَنة على هذا الجهاز",
	});
	const row = dialog.getByTestId("earlier-edit");
	await expect(row).toHaveCount(1);
	await expect(row.getByTestId("earlier-edit-text")).toHaveText(title);
	await expect(dialog).not.toContainText("hidden-test-invite");
	await expect(dialog.locator("time")).toHaveCount(0);
	const bounds = await dialog.boundingBox();
	expect(bounds?.x).toBeGreaterThanOrEqual(0);
	expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(390);
	expect(await dialog.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
		await dialog.evaluate((node) => node.clientWidth),
	);
	const { violations } = await new AxeBuilder({ page })
		.include('[role="dialog"]')
		.analyze();
	expect(
		violations.filter(
			({ impact }) => impact === "serious" || impact === "critical",
		),
	).toEqual([]);

	await row.getByRole("button").click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe(title);
	await dialog.getByRole("button", { name: "تحديث", exact: true }).click();
	await expect(row.getByTestId("earlier-edit-text")).toHaveText(title);
	await expect(dialog).toContainText("نص غير مشفّر");
	const downloaded = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "تنزيل JSON" }).click();
	const file = await downloaded;
	const filename = "ditero-unsynced-edits.json";
	expect(file.suggestedFilename()).toBe(filename);
	const destination = testInfo.outputPath(filename);
	await file.saveAs(destination);
	const json = await readFile(destination, "utf8");
	expect(json).not.toContain("hidden-test-invite");
	expect(JSON.parse(json)).toEqual({
		version: 1,
		edits: [
			{ mutator: "task.create", fields: [{ field: "title", text: title }] },
		],
		incomplete: false,
	});
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(view).toBeFocused();
	await expect(indicator).toHaveAttribute("data-phase", "synced");
	expect(await savedCopy(page, title)).toEqual(damaged);
	expect(recoveryPushes).toEqual([]);
});
