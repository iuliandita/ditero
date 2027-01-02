import { expect, type Page, test } from "@playwright/test";
import { Pool } from "pg";
import {
	importRecipientPublicKey,
	publicKeyFingerprint,
	sealWdk,
} from "../../src/domain/e2e/hpke.ts";
import {
	deriveTextKey,
	type SealedTextField,
	sealText,
} from "../../src/domain/e2e/text.ts";
import { commitWdk } from "../../src/domain/e2e/wdk-commitment.ts";
import {
	decodeBytes,
	E2E_ACCOUNT_HEADER,
	encodeBytes,
} from "../../src/domain/e2e/wire.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import {
	goToSettings,
	leaveSettings,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
	webOrigin,
} from "./helpers.ts";

// Runs alone, against an API server that has the feature open:
// E2E_PRIVATE_WORKSPACES=1 bun run test:e2e private-workspace

const PASSPHRASE = "private workspace test passphrase";

async function enroll(page: Page) {
	await goToSettings(page);
	await page.getByTestId("e2e-setup").click();
	await page.getByTestId("e2e-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-passphrase-confirm").fill(PASSPHRASE);
	await page.getByTestId("e2e-enroll-continue").click();
	const recovery = page.getByTestId("e2e-recovery-code");
	await expect(recovery).toBeVisible({ timeout: 30_000 });
	await page
		.getByTestId("e2e-recovery-confirm")
		.fill((await recovery.innerText()).replace(/\s+/g, "-"));
	await page.getByTestId("e2e-recovery-submit").click();
	await page.getByTestId("e2e-enroll-close").click({ timeout: 30_000 });
	await leaveSettings(page);
}

// What another device of this account would do: the app cannot do it yet.
async function createWorkspace(page: Page, userId: string) {
	const headers = { [E2E_ACCOUNT_HEADER]: userId, Origin: webOrigin() };
	const identity = await page.request.get("/api/e2e/identity", { headers });
	const { publicKey } = (await identity.json()) as { publicKey: string };
	const workspaceId = newPrivateId();
	const wdk = crypto.getRandomValues(new Uint8Array(32));
	const key = await deriveTextKey(wdk, workspaceId, 1);
	const seal = (text: string, field: SealedTextField, rowId: string) =>
		sealText(text, key, field, rowId);
	const recipient = decodeBytes(publicKey);
	const wrap = await sealWdk(wdk, await importRecipientPublicKey(recipient), {
		workspaceId,
		keyVersion: 1,
		recipientUserId: userId,
		recipientFingerprint: await publicKeyFingerprint(recipient),
	});
	const created = await page.request.post("/api/e2e/private-workspaces", {
		headers,
		data: {
			workspaceId,
			name: await seal("Canary home", "workspace.name", workspaceId),
			keyVersion: 1,
			recipientPublicKey: publicKey,
			commitment: await commitWdk(wdk, workspaceId, 1),
			enc: encodeBytes(wrap.enc),
			ciphertext: encodeBytes(wrap.ciphertext),
		},
	});
	expect(created.status(), await created.text()).toBe(201);

	const [listId, taskId] = [newPrivateId(), newPrivateId()];
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			"insert into list (id, workspace_id, owner_id, title, sort_key) values ($1, $2, $3, $4, 'a0')",
			[
				listId,
				workspaceId,
				userId,
				await seal("Canary groceries", "list.title", listId),
			],
		);
		await pool.query(
			"insert into task (id, list_id, title, sort_key) values ($1, $2, $3, 'a0')",
			[taskId, listId, await seal("Canary milk", "task.title", taskId)],
		);
	} finally {
		await pool.end();
	}
	return { workspaceId, listId, wdk };
}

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
