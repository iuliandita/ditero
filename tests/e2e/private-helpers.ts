import { expect, type Page } from "@playwright/test";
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
import { goToSettings, leaveSettings, webOrigin } from "./helpers.ts";

export const PASSPHRASE = "private workspace test passphrase";

export async function enroll(page: Page) {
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
export async function createWorkspace(page: Page, userId: string) {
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
