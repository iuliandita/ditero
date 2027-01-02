import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { Pool } from "pg";
import {
	sidebarLists,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";
import { installPersistenceControls } from "./zero-persistence-controls.ts";

const SYNC = /\/sync\/v\d+\/connect/;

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

const LIST = "Leaving";

async function openList(page: Page, create = false) {
	await waitWorkspaceReady(page);
	if (create) {
		await page.getByTestId("sidebar-create").click();
		await page.getByTestId("sidebar-new-list").click();
		await page.getByTestId("new-list").fill(LIST);
		await page.getByTestId("new-list-submit").click();
	}
	if (!(await page.getByTestId("list").isVisible()))
		await sidebarLists(page)
			.getByRole("button", { name: LIST, exact: true })
			.last()
			.click();
	await expect(page.getByTestId("list")).toBeVisible();
}

const task = (page: Page, title: string) =>
	page.getByTestId("list").getByText(title, { exact: true });

async function addTask(page: Page, title: string) {
	await page.getByTestId("new-task").fill(title);
	await page.getByTestId("new-task-submit").click();
	await expect(task(page, title)).toBeVisible();
}

// Whether the browser asks before reloading. Declines, so the page stays.
async function asksBeforeReload(page: Page): Promise<boolean> {
	const asked = page
		.waitForEvent("dialog", { timeout: 2_000 })
		.then(async (dialog) => {
			expect(dialog.type()).toBe("beforeunload");
			await dialog.dismiss();
			return true;
		})
		.catch(() => false);
	// From the page, as a user's reload is; page.reload would wait for a load.
	await page.evaluate(() => setTimeout(() => location.reload()));
	return asked;
}

test("desktop: an offline edit survives a reload right after it", async ({
	page,
}) => {
	test.setTimeout(90_000);
	let cut = false;
	const sockets = new Set<WebSocketRoute>();
	await page.routeWebSocket(SYNC, (socket) => {
		if (cut) return void socket.close({ code: 4000 });
		socket.connectToServer();
		sockets.add(socket);
	});
	await page.addInitScript(installPersistenceControls);
	await signUp(page, uniqueEmail("leave-fast"));
	await openList(page, true);
	const first = `First ${crypto.randomUUID()}`;
	await addTask(page, first);
	await expect.poll(() => serverHasTask(first)).toBe(true);

	cut = true;
	for (const socket of sockets) await socket.close({ code: 4000 });
	// A page that is never idle, which is when Zero would store the edit.
	await page.evaluate(() => {
		window.__zeroCloseControls.idleHeld = true;
	});
	const edits = [1, 2, 3].map((n) => `Fast ${n} ${crypto.randomUUID()}`);
	for (const title of edits) await addTask(page, title);
	let asked = false;
	page.on("dialog", (dialog) => {
		asked = true;
		void dialog.accept();
	});
	await page.waitForTimeout(100);
	await page.reload();
	// Stored edits are safe offline, so nothing asks.
	expect(asked).toBe(false);
	await openList(page);
	for (const title of edits) await expect(task(page, title)).toBeVisible();
	expect(await serverHasTask(edits[2] as string)).toBe(false);

	cut = false;
	await expect
		.poll(() => serverHasTask(edits[2] as string), { timeout: 30_000 })
		.toBe(true);
});

test("desktop: leaving asks only while an edit is neither stored nor synced", async ({
	page,
}) => {
	test.setTimeout(90_000);
	let holding = false;
	const held: { server: WebSocketRoute; message: string | Buffer }[] = [];
	await page.routeWebSocket(SYNC, (socket) => {
		const server = socket.connectToServer();
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push")
				held.push({ server, message });
			else server.send(message);
		});
	});
	// Zero keeps its data in memory when its database cannot open.
	await page.addInitScript(() => {
		const open = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (name, version) {
			if (!name.startsWith("rep:zero-")) return open.call(this, name, version);
			const request = {} as IDBOpenDBRequest;
			setTimeout(() => {
				Object.defineProperty(request, "error", {
					value: new DOMException("Injected open failure", "UnknownError"),
				});
				request.onerror?.(new Event("error"));
			});
			return request;
		};
	});
	await signUp(page, uniqueEmail("leave-asks"));
	await openList(page, true);
	await expect(page.getByTestId("sync-indicator")).toHaveAttribute(
		"data-phase",
		"storage-failed",
	);

	holding = true;
	const title = `Unsafe ${crypto.randomUUID()}`;
	await addTask(page, title);
	await expect.poll(() => held.length).toBeGreaterThan(0);
	expect(await asksBeforeReload(page)).toBe(true);
	await expect(task(page, title)).toBeVisible();

	holding = false;
	for (const { server, message } of held.splice(0)) server.send(message);
	await expect.poll(() => serverHasTask(title)).toBe(true);
	// The acknowledgement follows the row.
	await page.waitForTimeout(1_000);
	expect(await asksBeforeReload(page)).toBe(false);
	await openList(page);
	await expect(task(page, title)).toBeVisible();
});
