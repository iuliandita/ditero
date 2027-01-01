import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { Pool } from "pg";
import { m } from "../../src/paraglide/messages.js";
import {
	sidebarLists,
	signUp,
	switchWorkspace,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

test.describe.configure({ timeout: 120_000 });

let pool: Pool;
test.beforeAll(() => {
	pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
});
test.afterAll(() => pool.end());

async function expectNoSeriousA11y(page: Page, surface: string) {
	const { violations } = await new AxeBuilder({ page })
		.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
		.analyze();
	expect(
		violations.filter(
			({ impact }) => impact === "serious" || impact === "critical",
		),
		surface,
	).toEqual([]);
}

// A list in someone else's workspace, open on the page, and a way to take the
// author's access to it away.
async function openSharedList(page: Page, userId: string) {
	const [ownerId, workspaceId, listId] = Array.from({ length: 3 }, () =>
		crypto.randomUUID(),
	);
	await pool.query(
		'insert into "user" (id, name, email, email_verified) values ($1, $2, $3, true)',
		[ownerId, "Owner", uniqueEmail("refused-owner")],
	);
	await pool.query(
		"insert into workspace (id, name, owner_id, kind) values ($1, 'Household', $2, 'shared')",
		[workspaceId, ownerId],
	);
	await pool.query(
		"insert into list (id, workspace_id, owner_id, title, kind, sort_key) values ($1, $2, $3, 'Chores', 'tasks', 'a0')",
		[listId, workspaceId, ownerId],
	);
	await pool.query(
		"insert into membership (id, user_id, workspace_id, role) values (gen_random_uuid()::text, $1, $3, 'owner'), (gen_random_uuid()::text, $2, $3, 'member')",
		[ownerId, userId, workspaceId],
	);
	await switchWorkspace(page, "Household");
	await sidebarLists(page)
		.getByRole("button", { name: "Chores", exact: true })
		.click();
	await expect(page.getByTestId("list")).toBeVisible();
	return () =>
		pool.query(
			"delete from membership where user_id = $1 and workspace_id = $2",
			[userId, workspaceId],
		);
}

async function addTask(page: Page, title: string) {
	await page.getByTestId("new-task").fill(title);
	await page.getByTestId("new-task-submit").click();
	await expect(
		page.getByTestId("list").getByText(title, { exact: true }),
	).toBeVisible();
}

// Zero writes its queue to disk a moment after an edit; a reload before that
// loses the edit.
async function expectOnDisk(page: Page, text: string) {
	await expect
		.poll(() =>
			page.evaluate(async (wanted) => {
				const done = <T>(request: IDBRequest<T>) =>
					new Promise<T>((resolve, reject) => {
						request.onsuccess = () => resolve(request.result);
						request.onerror = () => reject(request.error);
					});
				for (const { name } of await indexedDB.databases()) {
					if (!name?.startsWith("rep:zero-")) continue;
					const db = await done(indexedDB.open(name));
					try {
						const rows = await done(
							db.transaction("chunks").objectStore("chunks").getAll(),
						);
						if (JSON.stringify(rows).includes(wanted)) return true;
					} finally {
						db.close();
					}
				}
				return false;
			}, text),
		)
		.toBe(true);
}

test("an edit refused after a reload can be read, copied and dismissed", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	let unreachable = false;
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		if (unreachable) void socket.close();
		else socket.connectToServer();
	});
	let listFails = false;
	await page.route("**/api/refused-edits", (route) =>
		listFails ? route.fulfill({ status: 503 }) : route.continue(),
	);
	const userId = await signUp(page, uniqueEmail("refused"));
	const removeAccess = await openSharedList(page, userId);
	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "synced");

	await context.setOffline(true);
	await expect(indicator).toHaveAttribute("data-phase", "offline", {
		timeout: 20_000,
	});
	await addTask(page, "Water the plants");
	await addTask(page, "Feed the cat");
	await expectOnDisk(page, "Feed the cat");
	unreachable = true;
	await context.setOffline(false);
	await page.reload();
	await waitWorkspaceReady(page);
	await expect(indicator).toContainText("2");
	await removeAccess();

	// The page that made the edits is gone, and the list does not load.
	listFails = true;
	unreachable = false;
	await expect(indicator).toHaveAttribute("data-phase", "unchecked", {
		timeout: 30_000,
	});
	await indicator.click();
	const popover = page.getByTestId("sync-popover");
	await expect(popover).toContainText("Could not check for refused edits");
	await expectNoSeriousA11y(page, "list not loaded");
	listFails = false;
	await popover.getByTestId("sync-refused-retry").click();
	await expect(indicator).toHaveAttribute("data-phase", "rejected");

	await popover.getByTestId("sync-refused-show").click();
	const dialog = page.getByRole("dialog", { name: "Refused edits" });
	const rows = page.getByTestId("refused-edit");
	await expect(rows).toHaveCount(2);
	await expect(rows.first()).toContainText("New task");
	await expect(rows.first()).toContainText("permission");
	await expect(rows.getByTestId("refused-edit-text")).toHaveText([
		"Feed the cat",
		"Water the plants",
	]);
	await expectNoSeriousA11y(page, "refused edits");
	await rows.first().getByRole("button", { name: "Copy: Title" }).click();
	await expect(dialog.getByRole("status")).not.toBeEmpty();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"Feed the cat",
	);

	const dismiss = dialog.getByRole("button", { name: "Dismiss: New task" });
	await dismiss.first().press("Enter");
	await expect(rows).toHaveCount(1);
	await expect(dismiss).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(indicator).toBeFocused();

	// A right-to-left phone shows what is left.
	await context.addCookies([
		{ name: "PARAGLIDE_LOCALE", value: "ar", url: page.url() },
	]);
	await page.setViewportSize({ width: 360, height: 740 });
	await page.reload();
	await waitWorkspaceReady(page);
	await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
	await expect(indicator).toHaveAttribute("data-phase", "rejected", {
		timeout: 20_000,
	});
	await indicator.click();
	await popover.getByTestId("sync-refused-show").click();
	const sheet = page.getByTestId("refused-edits");
	await expect(rows.getByTestId("refused-edit-text")).toHaveText(
		"Water the plants",
	);
	expect(
		await sheet.evaluate((node) => node.scrollWidth - node.clientWidth),
	).toBeLessThanOrEqual(0);
	await expectNoSeriousA11y(page, "refused edits (phone, rtl)");
	const last = rows.getByRole("button", {
		name: m.refused_edits_dismiss({}, { locale: "ar" }),
	});
	expect((await last.boundingBox())?.height).toBeGreaterThanOrEqual(44);
	await last.click();
	await expect(sheet).toContainText(
		m.refused_edits_empty({}, { locale: "ar" }),
	);
	await expect(sheet.getByRole("heading").first()).toBeFocused();
	await expect(indicator).toHaveAttribute("data-phase", "synced");
	const { rowCount } = await pool.query(
		"select 1 from refused_edit where user_id = $1",
		[userId],
	);
	expect(rowCount).toBe(0);
});

test("an edit refused while the page is open shows up without a reload", async ({
	page,
}) => {
	// Holds back what the server sends, so the page does not yet know that it
	// lost access when the edit is made.
	let held: (() => void)[] | null = null;
	await page.routeWebSocket(
		/\/sync\/v\d+\/connect/,
		(socket: WebSocketRoute) => {
			const server = socket.connectToServer();
			server.onMessage((message) => {
				if (held) held.push(() => socket.send(message));
				else socket.send(message);
			});
		},
	);
	const userId = await signUp(page, uniqueEmail("refused-live"));
	const removeAccess = await openSharedList(page, userId);
	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "synced");

	const waiting: (() => void)[] = [];
	held = waiting;
	await removeAccess();
	await addTask(page, "Take out the bins");
	await expect
		.poll(
			async () =>
				(
					await pool.query("select 1 from refused_edit where user_id = $1", [
						userId,
					])
				).rowCount,
		)
		.toBe(1);
	held = null;
	for (const send of waiting) send();

	await expect(indicator).toHaveAttribute("data-phase", "rejected");
	await indicator.click();
	await page.getByTestId("sync-refused-show").click();
	await expect(page.getByTestId("refused-edit-text")).toHaveText(
		"Take out the bins",
	);
});
