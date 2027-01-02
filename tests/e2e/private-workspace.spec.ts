import { expect, test } from "@playwright/test";
import { encodeBytes } from "../../src/domain/e2e/wire.ts";
import {
	goToSettings,
	leaveSettings,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";
import { createWorkspace, enroll } from "./private-helpers.ts";

// Runs alone, against an API server that has the feature open:
// E2E_PRIVATE_WORKSPACES=1 bun run test:e2e private-workspace

test("a synced private list opens with its fetched key, and offers nothing that would write", async ({
	page,
}) => {
	test.setTimeout(150_000);
	const keyRequests: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/api/e2e/private-workspaces/keys"))
			keyRequests.push(request.method());
	});
	const userId = await signUp(page, uniqueEmail("private-workspace"));
	await enroll(page);
	const nav = page.locator('[data-nav-group="private"]');
	await expect(nav).toHaveCount(0);

	// The keys were already asked for, so this needs the second request.
	await expect.poll(() => keyRequests.length).toBeGreaterThan(0);
	const { workspaceId, listId, wdk } = await createWorkspace(page, userId);
	await expect(nav).toContainText("Canary home", { timeout: 30_000 });
	await nav.getByRole("button", { name: "Canary groceries" }).click();
	const list = page.getByTestId("private-list");
	await expect(list).toContainText("Canary milk");
	const asked = keyRequests.length;

	// A phone has the add button, a keyboard the shortcut. Neither works here.
	const quickAdd = page.getByTestId("fab-quick-add");
	const addTask = page.getByTestId("desktop-add-task");
	const input = page.getByTestId("quickadd-input");
	await expect(addTask).toHaveCount(0);
	await page.keyboard.press("c");
	await expect(input).toHaveCount(0);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(list).toBeVisible();
	await expect(quickAdd).toHaveCount(0);
	await page.setViewportSize({ width: 1280, height: 720 });

	const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
	expect(stored).not.toMatch(/Canary/);
	expect(stored).not.toContain(encodeBytes(wdk));
	expect(stored).not.toContain(listId);
	expect(
		await page.evaluate(
			(key) => localStorage.getItem(key),
			`ditero:e2e:offline:private-keys:${encodeURIComponent(userId)}`,
		),
	).toContain(workspaceId);
	// Showing text asks for nothing more.
	expect(keyRequests).toHaveLength(asked);

	// Both exist on an ordinary page, so their absence above means something.
	await page.keyboard.press("g");
	await page.keyboard.press("t");
	await expect(list).toHaveCount(0);
	await expect(addTask).toBeVisible();
	await page.keyboard.press("c");
	await expect(input).toBeVisible();
	await page.keyboard.press("Escape");
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(quickAdd).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 720 });

	await goToSettings(page);
	await page.getByTestId("e2e-lock-now").click();
	await leaveSettings(page);
	await expect(nav.getByTestId("private-locked")).toBeVisible();
	await expect(page.locator("body")).not.toContainText(/Canary|dtxt1/);

	// After a reload the remembered device key opens the same wraps again.
	await page.reload();
	await waitWorkspaceReady(page);
	await expect(nav).toContainText("Canary groceries", { timeout: 30_000 });
	if (process.env.E2E_BROWSER_MODE !== "compiled") return;

	// Kept for offline use on this device, although it is not in the app shell.
	const shell = await (await page.request.get("/sw.js")).text();
	expect(shell.match(/const files = .*$/m)?.[0]).not.toContain("private-ui");
	const kept = () =>
		page.evaluate(async () => {
			for (const name of await caches.keys())
				for (const { url } of await (await caches.open(name)).keys())
					if (url.includes("/assets/private-ui-")) return true;
			return false;
		});
	await page.evaluate(async () => {
		await navigator.serviceWorker.register("/sw.js", { type: "module" });
		await navigator.serviceWorker.ready;
	});
	expect(shell).toContain("KEEP_PRIVATE_UI");
	await expect.poll(kept).toBe(true);
});
