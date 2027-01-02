import { expect, type Page, test } from "@playwright/test";
import { Pool } from "pg";
import {
	cachePublicShell,
	goToSettings,
	leaveSettings,
	replicasContaining,
	sidebarLists,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
	webOrigin,
} from "./helpers.ts";
import { createWorkspace, enroll, PASSPHRASE } from "./private-helpers.ts";

// Runs with private-workspace.spec.ts. See "Private workspaces" in README.md.

// Zero lists its open clients here. One without a server never connects.
const clients = (page: Page) =>
	page.evaluate(() => {
		type Client = { clientID: string; server: string | null };
		const open = (globalThis as { __zero?: Client | Record<string, Client> })
			.__zero;
		if (!open) return [];
		const all =
			typeof open.clientID === "string"
				? [open as Client]
				: Object.values(open as Record<string, Client>);
		return all.map(({ server }) => (server === null ? "offline" : "syncing"));
	});

async function unlock(page: Page, button: string, remember: boolean) {
	await page.getByTestId(button).click();
	const box = page.getByTestId("e2e-unlock-remember");
	if ((await box.isChecked()) !== remember) await box.click();
	await page.getByTestId("e2e-unlock-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-unlock-submit").click();
}

async function serverHasTask(title: string): Promise<boolean> {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const { rowCount } = await pool.query(
			"select 1 from task where title = $1",
			[title],
		);
		return (rowCount ?? 0) > 0;
	} finally {
		await pool.end();
	}
}

test("private lists can be read after an offline start, and waiting edits are sent later", async ({
	page,
	context,
	browser,
}) => {
	test.skip(
		process.env.E2E_BROWSER_MODE !== "compiled",
		"an offline start needs a built app",
	);
	test.setTimeout(240_000);
	const email = uniqueEmail("private-offline");
	const userId = await signUp(page, email);
	await enroll(page);
	await createWorkspace(page, userId);
	const nav = page.locator('[data-nav-group="private"]');
	// The key was asked for before the workspace existed.
	await expect(nav).toContainText("Canary groceries", { timeout: 30_000 });
	await nav.getByRole("button", { name: "Canary groceries" }).click();
	await expect(page.getByTestId("private-list")).toContainText("Canary milk");

	// Without a remembered key, the offline start has to ask for the passphrase.
	await goToSettings(page);
	await page.getByTestId("e2e-lock-now").click();
	await unlock(page, "e2e-unlock", false);
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Unlocked on this device",
	);
	await leaveSettings(page);

	const list = `Errands ${crypto.randomUUID().slice(0, 8)}`;
	await page.getByTestId("sidebar-create").click();
	await page.getByTestId("sidebar-new-list").click();
	await page.getByTestId("new-list").fill(list);
	await page.getByTestId("new-list-submit").click();
	const openList = (target: Page) =>
		sidebarLists(target)
			.getByRole("button", { name: list, exact: true })
			.last()
			.click();
	await openList(page);
	const addTask = async (title: string) => {
		await page.getByTestId("new-task").fill(title);
		await page.getByTestId("new-task-submit").click();
	};
	const sent = `Sent ${crypto.randomUUID()}`;
	await addTask(sent);
	await expect.poll(() => serverHasTask(sent)).toBe(true);
	await cachePublicShell(page);
	await expect
		.poll(() =>
			page.evaluate(async () => {
				for (const name of await caches.keys())
					for (const { url } of await (await caches.open(name)).keys())
						if (url.includes("/assets/private-ui-")) return true;
				return false;
			}),
		)
		.toBe(true);
	expect(await clients(page)).toEqual(["syncing"]);

	const waiting = `Waiting ${crypto.randomUUID()}`;
	const saved = page.getByTestId("private-offline");
	const shown = page.locator("body");
	const traffic: string[] = [];
	try {
		await context.setOffline(true);
		await expect(page.getByTestId("sync-indicator")).toHaveAttribute(
			"data-phase",
			"offline",
			{ timeout: 20_000 },
		);
		await addTask(waiting);
		await expect
			.poll(() => replicasContaining(page, waiting), { timeout: 20_000 })
			.toHaveLength(1);
		expect(await replicasContaining(page, "Canary")).toEqual([]);

		await page.reload();
		context.on("request", (request) => {
			const { pathname } = new URL(request.url());
			if (!/\.\w+$|^\/$/.test(pathname)) traffic.push(pathname);
		});
		page.on("websocket", (socket) => traffic.push(socket.url()));
		await expect(page.getByTestId("e2e-offline-unlock")).toBeVisible();
		await expect(saved).toHaveCount(0);
		await expect(shown).not.toContainText(/Canary|dtxt1/);
		expect(await clients(page)).toEqual([]);

		await unlock(page, "e2e-offline-unlock", false);
		await expect(saved).toContainText("Canary home");
		await expect(page.getByTestId("private-offline-note")).toContainText(
			"This is the copy saved on this device",
		);
		await saved.getByRole("button", { name: "Canary groceries" }).click();
		await expect(saved).toContainText("Canary milk");
		await expect(
			saved.locator("input, textarea, [contenteditable]"),
		).toHaveCount(0);
		expect(await clients(page)).toEqual(["offline"]);

		await page.getByRole("button", { name: "Lock now" }).click();
		await expect(shown).not.toContainText(/Canary|dtxt1/);
		await expect.poll(() => clients(page)).toEqual([]);

		await unlock(page, "e2e-offline-unlock", true);
		await expect(saved).toContainText("Canary milk");
		expect(await clients(page)).toEqual(["offline"]);

		// The next start opens with the key this browser remembers now.
		await page.reload();
		await expect(saved).toContainText("Canary groceries");
		expect(await clients(page)).toEqual(["offline"]);
		expect(await replicasContaining(page, waiting)).toHaveLength(1);
		expect(await serverHasTask(waiting)).toBe(false);
		// The page itself asks whether the session is reachable again.
		expect(traffic.filter((path) => path !== "/api/auth/get-session")).toEqual(
			[],
		);
	} finally {
		await context.setOffline(false);
	}

	await waitWorkspaceReady(page);
	await expect(saved).toHaveCount(0);
	expect(await clients(page)).toEqual(["syncing"]);
	await expect
		.poll(() => serverHasTask(waiting), { timeout: 30_000 })
		.toBe(true);
	await expect(nav).toContainText("Canary groceries");

	const other = await browser.newContext({ baseURL: webOrigin() });
	try {
		const fresh = await other.newPage();
		await fresh.goto("/");
		await fresh.getByTestId("email").fill(email);
		await fresh.getByTestId("password").fill("pw-123456");
		await fresh.getByTestId("signin").click();
		await waitWorkspaceReady(fresh);
		await openList(fresh);
		await expect(fresh.getByTestId("list")).toContainText(waiting);
	} finally {
		await other.close();
	}

	// The server goes away after it has confirmed the session.
	const unreachable = (url: URL) =>
		url.pathname.startsWith("/api/") &&
		url.pathname !== "/api/auth/get-session";
	await page.route(unreachable, (route) => route.abort("connectionrefused"));
	await page.reload();
	await expect(saved).toContainText("Canary groceries");
	expect(await clients(page)).toEqual(["offline"]);
	await page.unroute(unreachable);
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await waitWorkspaceReady(page);
	expect(await clients(page)).toEqual(["syncing"]);
});
