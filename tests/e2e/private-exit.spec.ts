import { expect, type Page, test } from "@playwright/test";
import {
	confirmPassword,
	goToSettings,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

// Nothing in the app queues a private edit yet, so the queue is reached through the
// test build's hook, or through the dev server's module. The dev server also runs effects
// twice, as Strict Mode does. The account owns no private workspace: its edits
// are refused for real.
type Lifecycle = typeof import("../../src/web/lib/zero-lifecycle.ts");

const MODULE = "/src/web/lib/zero-lifecycle.ts";
const CANARY = "Private canary title";

const userID = (page: Page) =>
	page.evaluate(async () => {
		const response = await fetch("/api/auth/get-session");
		return ((await response.json()) as { user: { id: string } }).user.id;
	});

async function enqueue(page: Page, owner: string, title = CANARY) {
	await expect.poll(() => queueCount(page, owner), { timeout: 20_000 }).toBe(1);
	await page.evaluate(
		async ({ owner, title, path }) => {
			const lifecycle: Pick<Lifecycle, "openPrivateQueues"> =
				window.__diteroZeroLifecycle ?? (await import(path));
			const [queue] = lifecycle.openPrivateQueues(owner);
			if (!queue) throw new Error("no private queue");
			const id = () => `dpriv1-${crypto.randomUUID()}`;
			queue.enqueue(
				{
					name: "privateList.create",
					args: { workspaceId: id(), id: id(), kind: "tasks", sortKey: "a0" },
					text: { title },
				},
				{
					userId: owner,
					activeKey: () => ({ keyVersion: 1, wdk: new Uint8Array(32) }),
				},
			);
		},
		{ owner, title, path: MODULE },
	);
}

const queueCount = (page: Page, owner: string) =>
	page.evaluate(
		async ({ owner, path }) => {
			const lifecycle: Pick<Lifecycle, "openPrivateQueues"> =
				window.__diteroZeroLifecycle ?? (await import(path));
			return lifecycle.openPrivateQueues(owner).length;
		},
		{ owner, path: MODULE },
	);

const notice = (page: Page) => page.getByTestId("held-edits-notice");

async function asksBeforeReload(page: Page): Promise<boolean> {
	const asked = page
		.waitForEvent("dialog", { timeout: 2_000 })
		.then(async (dialog) => {
			expect(dialog.type()).toBe("beforeunload");
			await dialog.dismiss();
			return true;
		})
		.catch(() => false);
	await page.evaluate(() => setTimeout(() => location.reload()));
	return asked;
}

function watchConsole(page: Page): string[] {
	const lines: string[] = [];
	page.on("console", (message) => lines.push(message.text()));
	return lines;
}

test("desktop: a private edit that cannot be saved stops every exit until it is discarded", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const lines = watchConsole(page);
	await signUp(page, uniqueEmail("private-exit"));
	await waitWorkspaceReady(page);
	const owner = await userID(page);
	await enqueue(page, owner);

	await expect(notice(page)).toHaveAttribute("data-reason", "refused");
	// Only the message is announced, not the buttons below it.
	await expect(notice(page).getByRole("alert")).toHaveCount(1);
	await expect(notice(page).getByRole("alert").getByRole("button")).toHaveCount(
		0,
	);
	// This account has no key for it.
	await expect(notice(page)).toContainText("Unlock the workspace");
	await expect(notice(page)).not.toContainText(CANARY);
	await expect(page.getByTestId("sync-indicator")).not.toHaveAttribute(
		"data-phase",
		"synced",
	);
	expect(await asksBeforeReload(page)).toBe(true);

	await goToSettings(page);
	await expect(notice(page)).toBeVisible();
	await page.getByTestId("sign-out").click();
	await page.getByTestId("sign-out-keep-changes").click();
	await expect(
		page.getByRole("alert").filter({
			hasText: "Unsaved changes in private workspaces: 1.",
		}),
	).toBeVisible();
	await expect(page.getByTestId("settings-account-email")).toBeVisible();

	await notice(page)
		.getByRole("button", { name: "Discard this change" })
		.click();
	await page.getByRole("button", { name: "Cancel" }).click();
	await expect(notice(page)).toBeVisible();
	await notice(page)
		.getByRole("button", { name: "Discard this change" })
		.click();
	await page.getByRole("button", { name: "Discard", exact: true }).click();
	await expect(notice(page)).toHaveCount(0);
	await expect(page.getByRole("main")).toBeFocused();
	expect(await asksBeforeReload(page)).toBe(false);
	await waitWorkspaceReady(page);
	expect(lines.join("\n")).not.toContain(CANARY);
});

test("desktop: signing out with the changes deleted hands nothing to the next account", async ({
	page,
}) => {
	test.setTimeout(90_000);
	await signUp(page, uniqueEmail("private-first"));
	await waitWorkspaceReady(page);
	const first = await userID(page);
	await enqueue(page, first);
	await expect(notice(page)).toBeVisible();
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await page.getByTestId("sign-out-delete-changes").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect(notice(page)).toHaveCount(0);
	expect(await queueCount(page, first)).toBe(0);

	await signUp(page, uniqueEmail("private-second"));
	await waitWorkspaceReady(page);
	const second = await userID(page);
	expect(second).not.toBe(first);
	await expect.poll(() => queueCount(page, second)).toBe(1);
	expect(await queueCount(page, first)).toBe(0);
	await expect(notice(page)).toHaveCount(0);
});

test("desktop: an account is deleted only after its private edits are saved or discarded", async ({
	page,
}) => {
	test.setTimeout(90_000);
	let deletions = 0;
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/account/delete") deletions++;
	});
	await signUp(page, uniqueEmail("private-delete"));
	await waitWorkspaceReady(page);
	await enqueue(page, await userID(page));
	await expect(notice(page)).toBeVisible();
	await goToSettings(page);
	await page.getByTestId("delete-account-open").click();
	const dialog = page.getByTestId("delete-account-dialog");
	await page.getByTestId("delete-account-confirm").click();
	await expect(dialog.getByRole("alert")).toContainText(
		"Unsaved changes in private workspaces: 1.",
	);
	expect(deletions).toBe(0);

	await dialog.getByRole("button", { name: "Cancel" }).click();
	await notice(page)
		.getByRole("button", { name: "Discard this change" })
		.click();
	await page.getByRole("button", { name: "Discard", exact: true }).click();
	await expect(notice(page)).toHaveCount(0);
	await page.getByTestId("delete-account-open").click();
	await page.getByTestId("delete-account-confirm").click();
	await confirmPassword(page);
	await expect(page.getByTestId("signin")).toBeVisible();
	expect(deletions).toBeGreaterThan(0);
});

// From the reload on, the browser neither opens Zero's database nor says why.
async function neverOpenStore(page: Page) {
	await page.addInitScript(() => {
		const open = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (name, version) {
			return name.startsWith("rep:zero-") &&
				sessionStorage.getItem("stuck") === "1"
				? ({} as IDBOpenDBRequest)
				: open.call(this, name, version);
		};
	});
	await page.evaluate(() => sessionStorage.setItem("stuck", "1"));
	await page.reload();
}

for (const choice of ["keep", "delete"] as const) {
	test(`desktop: signing out works when the local store never opens (${choice})`, async ({
		page,
	}) => {
		test.setTimeout(90_000);
		await signUp(page, uniqueEmail(`stuck-${choice}`));
		await waitWorkspaceReady(page);
		const owner = await userID(page);
		await neverOpenStore(page);
		if (choice === "delete") await enqueue(page, owner);
		await goToSettings(page);
		await page.getByTestId("sign-out").click();
		// What the store holds cannot be counted, so the user is asked.
		await page.getByTestId(`sign-out-${choice}-changes`).click();
		await expect(page.getByTestId("signin")).toBeVisible({ timeout: 30_000 });
		await expect(notice(page)).toHaveCount(0);
		await expect.poll(() => queueCount(page, owner)).toBe(0);
	});
}

test("desktop: deleting the account works when the local store never opens", async ({
	page,
}) => {
	test.setTimeout(90_000);
	await signUp(page, uniqueEmail("stuck-deleted"));
	await waitWorkspaceReady(page);
	await neverOpenStore(page);
	await goToSettings(page);
	await page.getByTestId("delete-account-open").click();
	await page.getByTestId("delete-account-confirm").click();
	// The sign-in page shows before the cleanup, which ends with a reload.
	const left = page.waitForEvent("load", { timeout: 30_000 });
	await confirmPassword(page);
	await left;
	await expect(page.getByTestId("signin")).toBeVisible({ timeout: 30_000 });
});

test("desktop: a local store that never opens leaves a way out", async ({
	page,
}) => {
	test.setTimeout(90_000);
	await signUp(page, uniqueEmail("private-stuck"));
	await waitWorkspaceReady(page);
	const owner = await userID(page);
	await neverOpenStore(page);
	await enqueue(page, owner);
	const message = await page.evaluate(async (path) => {
		const lifecycle: Pick<
			Lifecycle,
			"retireZeroClients" | "retirementErrorMessage"
		> = window.__diteroZeroLifecycle ?? (await import(path));
		try {
			await lifecycle.retireZeroClients();
			return "left";
		} catch (error) {
			return lifecycle.retirementErrorMessage(error);
		}
	}, MODULE);
	expect(message).toContain("Storage in this browser isn't responding");
	await expect(notice(page)).toHaveAttribute("data-reason", "stuck");
	await expect(notice(page)).toContainText("Unsaved changes: 1.");

	// The answer to a question about one edit must not drop a second one.
	await notice(page)
		.getByRole("button", { name: "Discard and reload" })
		.click();
	const confirm = page.getByRole("button", { name: "Discard", exact: true });
	await expect(confirm).toBeVisible();
	await page.evaluate(() => Object.assign(window, { stillHere: true }));
	await enqueue(page, owner, "Second edit");
	await confirm.click();
	await expect(notice(page)).toContainText("Unsaved changes: 2.");
	await expect(
		notice(page).getByRole("button", { name: "Discard and reload" }),
	).toBeFocused();
	expect(await page.evaluate(() => "stillHere" in window)).toBe(true);

	await page.evaluate(() => sessionStorage.removeItem("stuck"));
	let asked = false;
	page.on("dialog", (dialog) => {
		asked = true;
		void dialog.accept();
	});
	const loaded = page.waitForEvent("load");
	await notice(page)
		.getByRole("button", { name: "Discard and reload" })
		.click();
	await page.getByRole("button", { name: "Discard", exact: true }).click();
	await loaded;
	expect(asked).toBe(false);
	await waitWorkspaceReady(page);
	await expect(notice(page)).toHaveCount(0);
});
