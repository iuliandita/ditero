import { expect, type Page, test } from "@playwright/test";
import {
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
	webOrigin,
} from "./helpers.ts";
import type * as Probe from "./private-rows-browser.tsx";

const MODULE = "/tests/e2e/private-rows-browser.tsx";

async function mount(page: Page) {
	await page.route("**/__private-rows-probe", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: '<!doctype html><html lang="en"><head><title>Private rows probe</title></head><body></body></html>',
		}),
	);
	await page.goto(`${webOrigin()}/__private-rows-probe`);
	if (process.env.E2E_BROWSER_MODE !== "compiled")
		await page.addScriptTag({
			type: "module",
			content:
				'import RefreshRuntime from "/@react-refresh"; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => (type) => type; window.__vite_plugin_react_preamble_installed__ = true;',
		});
	await call(page, "mount");
}

// Runs one of the probe's functions in the page.
async function call<Name extends keyof typeof Probe>(
	page: Page,
	name: Name,
	...args: Parameters<(typeof Probe)[Name]>
): Promise<Awaited<ReturnType<(typeof Probe)[Name]>>> {
	return page.evaluate(
		async ({ path, name, args }) => {
			const probe = await import(path);
			return probe[name](...args);
		},
		{ path: MODULE, name, args },
	);
}

const list = (page: Page) => page.getByTestId("private-list");

test("private rows can be read while unlocked, and are gone with the lock", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const lines: string[] = [];
	page.on("console", (message) => lines.push(message.text()));
	page.on("pageerror", (error) => lines.push(String(error)));
	await mount(page);
	await expect(page.getByTestId("private-locked")).toBeVisible();
	await expect(page.locator("body")).not.toContainText(/Canary|dtxt1/);

	// Unlocked, but without the key of this workspace.
	await call(page, "unlock", false);
	await expect(page.locator("nav")).toContainText("does not have the key");
	await expect(page.locator("body")).not.toContainText(/Canary|dtxt1/);
	await call(page, "lock");

	const milk = await call(page, "addTask", "Canary milk", "Canary note");
	const bread = await call(page, "addTask", "Canary bread");
	await call(page, "unlock");
	await expect(page.locator("nav")).toContainText("Canary home");
	await page.getByRole("button", { name: "Canary groceries" }).click();
	await expect(list(page)).toContainText("Canary milk");
	await expect(list(page)).toContainText("Canary note");

	// Reading writes nothing, wherever the focus goes.
	const writes = await call(page, "writeCount");
	await expect(
		list(page).locator("input, textarea, select, [contenteditable]"),
	).toHaveCount(0);
	for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
	await page.keyboard.type("x ");
	await list(page).getByText("Canary milk").click();
	expect(await call(page, "writeCount")).toBe(writes);

	await call(page, "rename", milk, "Canary oat milk");
	await expect(list(page)).toContainText("Canary oat milk");
	await call(page, "copyTitle", milk, bread);
	await expect(list(page)).toContainText("could not confirm");
	await expect(list(page)).not.toContainText(/Swapped|Canary bread|dtxt1/);
	await call(page, "remove", bread);
	await expect(list(page)).not.toContainText("could not confirm");

	// In the same turn as the lock, not after a request or a timer.
	const left = await page.evaluate(async (path) => {
		const probe = (await import(path)) as typeof Probe;
		probe.lock();
		await Promise.resolve();
		return document.body.innerText;
	}, MODULE);
	expect(left).not.toMatch(/Canary/);
	await expect(list(page).getByTestId("private-locked")).toBeVisible();

	await call(page, "unlock");
	await expect(list(page)).toContainText("Canary oat milk");
	await expect
		.poll(async () => (await call(page, "stored")).includes("dtxt1"))
		.toBe(true);
	expect(await call(page, "stored")).not.toContain("Canary");
	expect(lines.join("\n")).not.toMatch(/Canary|dtxt1/);
});

test("a private list of 10,000 tasks opens as it is scrolled", async ({
	page,
}, testInfo) => {
	test.setTimeout(120_000);
	await mount(page);
	await call(page, "unlock");
	const cost = await call(page, "fill", 10_000);
	testInfo.annotations.push({
		type: "10,000 titles",
		description: JSON.stringify(cost),
	});
	console.log("10,000 titles", JSON.stringify(cost));
	expect(cost.told).toBeGreaterThanOrEqual(10_000);
	expect(cost.ms).toBeLessThan(20_000);

	await page.getByRole("button", { name: "Canary archive" }).click();
	const rows = page.locator("[data-private-task-id]");
	await expect(rows.first()).toContainText("Canary row 0");
	// Far fewer than there are, until they are scrolled to.
	expect(await rows.count()).toBeLessThan(500);
	await rows.last().scrollIntoViewIfNeeded();
	await expect.poll(() => rows.count()).toBeGreaterThan(100);
	await expect(rows.nth(120)).toContainText("Canary row 120");
});

test("desktop: the closed feature asks for nothing private and loads no code for it", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const requests: string[] = [];
	const frames: string[] = [];
	page.on("request", (request) => requests.push(request.url()));
	page.on("websocket", (socket) =>
		socket.on("framesent", ({ payload }) => frames.push(String(payload))),
	);
	await signUp(page, uniqueEmail("private-rows"));
	await waitWorkspaceReady(page);
	await expect(page.getByTestId("sync-indicator")).toHaveAttribute(
		"data-phase",
		"synced",
	);
	await expect(page.locator('[data-nav-group="private"]')).toHaveCount(0);
	expect(frames.join("\n")).toContain("karma");
	expect(frames.join("\n")).not.toMatch(/private(Workspaces|Lists|Tasks)/);
	expect(requests.some((url) => url.includes("/api/refused-edits"))).toBe(true);
	expect(requests.filter((url) => /private-ui|private=1/.test(url))).toEqual(
		[],
	);
});
