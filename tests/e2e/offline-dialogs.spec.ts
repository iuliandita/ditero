import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
	goToSettings,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

const PASSPHRASE = "first offline dialog passphrase";
const NEW_PASSPHRASE = "replacement offline dialog passphrase";
const DERIVE_TIMEOUT = 30_000;

async function beginEnrollment(page: Page) {
	await signUp(page, uniqueEmail("offline-dialog"));
	await goToSettings(page);
	await page.getByTestId("e2e-setup").click();
	await page.getByTestId("e2e-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-passphrase-confirm").fill(PASSPHRASE);
	await page.getByTestId("e2e-enroll-continue").click();
	return readCode(page);
}

async function readCode(page: Page) {
	const code = page.getByTestId("e2e-recovery-code");
	await expect(code).toBeVisible({ timeout: DERIVE_TIMEOUT });
	return (await code.innerText()).replace(/\s+/g, "-");
}

async function finishEnrollment(page: Page, code: string) {
	await page.getByTestId("e2e-recovery-confirm").fill(code);
	await page.getByTestId("e2e-recovery-submit").click();
	await page.getByTestId("e2e-enroll-close").click({ timeout: DERIVE_TIMEOUT });
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Unlocked on this device",
	);
}

async function disconnect(page: Page, context: BrowserContext) {
	const failedIdentity = page.waitForEvent("requestfailed", {
		predicate: (request) =>
			new URL(request.url()).pathname === "/api/e2e/identity",
	});
	await context.setOffline(true);
	await page.evaluate(() => window.dispatchEvent(new Event("offline")));
	await failedIdentity;
}

test("an open enrollment keeps its recovery code when the connection drops", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	const code = await beginEnrollment(page);
	try {
		await disconnect(page, context);
		await expect(page.getByTestId("e2e-status")).toContainText(
			"No usable copy",
		);
		expect(await readCode(page)).toBe(code);
		await page.getByTestId("e2e-recovery-confirm").fill(code);
		await page.getByTestId("e2e-recovery-submit").click();
		await expect(page.getByTestId("e2e-recovery-error")).toBeVisible();
		expect(await readCode(page)).toBe(code);
	} finally {
		await context.setOffline(false);
	}
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Encryption is not set up on this account yet.",
	);
	await page.route(
		"**/api/e2e/enroll",
		async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.abort();
		},
		{ times: 1 },
	);
	await page.getByTestId("e2e-recovery-confirm").fill(code);
	await page.getByTestId("e2e-recovery-submit").click();
	await expect(page.getByTestId("e2e-recovery-error")).toBeVisible();
	expect(await readCode(page)).toBe(code);
	await finishEnrollment(page, code);
});

test("a newly issued recovery code stays visible and confirmation can retry", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	await page.getByTestId("e2e-lock-now").click();
	await page.getByTestId("e2e-unlock").click();
	await page.getByTestId("e2e-use-recovery").click();
	await page.getByTestId("e2e-recover-code").fill(code);
	await page.getByTestId("e2e-recover-submit").click();
	await page.getByTestId("e2e-recover-passphrase").fill(NEW_PASSPHRASE);
	await page.getByTestId("e2e-recover-passphrase-confirm").fill(NEW_PASSPHRASE);
	await Promise.all([
		page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/e2e/rewrap" && response.ok(),
		),
		page.getByTestId("e2e-recover-reset-submit").click(),
	]);
	const issued = await readCode(page);
	try {
		await disconnect(page, context);
		expect(await readCode(page)).toBe(issued);
		await page.getByTestId("e2e-recover-confirm").fill(issued);
		await page.getByTestId("e2e-recover-confirm-submit").click();
		await expect(page.getByTestId("e2e-recover-confirm-error")).toBeVisible();
		expect(await readCode(page)).toBe(issued);
		await expect(page.getByTestId("e2e-recover-confirm-submit")).toBeEnabled();
	} finally {
		await context.setOffline(false);
	}
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-unlock-dialog")).toHaveCount(0, {
		timeout: DERIVE_TIMEOUT,
	});
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Unlocked on this device",
	);
});

async function beginRecoveryReset(page: Page) {
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	await page.getByTestId("e2e-lock-now").click();
	await page.getByTestId("e2e-unlock").click();
	await page.getByTestId("e2e-use-recovery").click();
	await page.getByTestId("e2e-recover-code").fill(code);
	await page.getByTestId("e2e-recover-submit").click();
	await page.getByTestId("e2e-recover-passphrase").fill(NEW_PASSPHRASE);
	await page.getByTestId("e2e-recover-passphrase-confirm").fill(NEW_PASSPHRASE);
	return code;
}

test("recovery keeps the replacement code when the save reply is lost", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const code = await beginRecoveryReset(page);
	const releaseReply = Promise.withResolvers<void>();
	await page.route("**/api/e2e/identity", async (route) =>
		route.fulfill({ response: await route.fetch() }),
	);
	await page.route(
		"**/api/e2e/rewrap",
		async (route) => {
			expect((await route.fetch()).ok()).toBe(true);
			await releaseReply.promise;
			await route.abort();
		},
		{ times: 1 },
	);
	let issued: string;
	try {
		await page.getByTestId("e2e-recover-reset-submit").click();
		issued = await readCode(page);
		expect(issued === code).toBe(false);
	} finally {
		releaseReply.resolve();
	}
	await expect(
		page.getByTestId("e2e-unlock-dialog").getByRole("status").filter({
			hasText: "Your new passphrase and recovery code may have been saved",
		}),
	).toBeVisible();
	const latest = await (await page.request.get("/api/e2e/identity")).json();
	await expect
		.poll(() =>
			page.evaluate((expected) => {
				const key = Object.keys(localStorage).find((key) =>
					key.startsWith("ditero:e2e:offline:keys:"),
				);
				return (
					!!key &&
					JSON.parse(localStorage.getItem(key) ?? "null")?.identity
						?.passphraseWrapped === expected
				);
			}, latest.passphraseWrapped),
		)
		.toBe(true);

	// An inaccessible identity cannot establish which code is current yet.
	await page.route("**/api/e2e/identity", (route) => route.abort(), {
		times: 1,
	});
	await page.getByTestId("e2e-recover-confirm").fill(issued);
	await Promise.all([
		page.waitForEvent("requestfailed", {
			predicate: (request) =>
				new URL(request.url()).pathname === "/api/e2e/identity",
		}),
		page.getByTestId("e2e-recover-confirm-submit").click(),
	]);
	await expect(page.getByTestId("e2e-recover-save-status")).toContainText(
		"Keep both recovery codes until you know which one works.",
	);
	expect(await readCode(page)).toBe(issued);
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-unlock-dialog")).toHaveCount(0, {
		timeout: DERIVE_TIMEOUT,
	});
});

test("recovery can close after an unverified save without unlocking", async ({
	page,
}) => {
	test.setTimeout(90_000);
	await beginRecoveryReset(page);
	await page.route("**/api/e2e/rewrap", (route) =>
		route.fulfill({ status: 503 }),
	);
	await page.getByTestId("e2e-recover-reset-submit").click();
	const issued = await readCode(page);
	await page.route(
		"**/api/e2e/identity/recovery",
		(route) => route.fulfill({ status: 401 }),
		{ times: 1 },
	);
	await page.getByTestId("e2e-recover-confirm").fill(issued);
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-recover-save-status")).toContainText(
		"Keep both recovery codes until you know which one works.",
	);
	await page.getByTestId("e2e-recover-confirm").fill("invalid");
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-recover-confirm-error")).toBeVisible();
	await expect(page.getByTestId("e2e-recover-save-status")).toBeVisible();
	expect(await readCode(page)).toBe(issued);
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("e2e-unlock-dialog")).toHaveCount(0);
	await expect(page.getByTestId("e2e-unlock")).toBeVisible();
});

for (const status of [503, 400, 409]) {
	test(`recovery explains which code works when the server does not save it (${status})`, async ({
		page,
	}) => {
		test.setTimeout(90_000);
		const previous = await beginRecoveryReset(page);
		const releaseReply = Promise.withResolvers<void>();
		await page.route(
			"**/api/e2e/rewrap",
			async (route) => {
				await releaseReply.promise;
				await route.fulfill({ status });
			},
			{ times: 1 },
		);
		let issued: string;
		try {
			await page.getByTestId("e2e-recover-reset-submit").click();
			issued = await readCode(page);
			expect(issued === previous).toBe(false);
		} finally {
			releaseReply.resolve();
		}
		if (status === 503) {
			await page.getByTestId("e2e-recover-confirm").fill(issued);
			await page.getByTestId("e2e-recover-confirm-submit").click();
		}
		await expect(page.getByTestId("e2e-recover-reset-error")).toHaveText(
			"The new recovery code does not work. Your previous code still works.",
		);
		await expect(page.getByTestId("e2e-recover-reset-submit")).toBeEnabled();
	});
}

test("recovery keeps a saved code when a repeated save returns 409", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const previous = await beginRecoveryReset(page);
	await page.route(
		"**/api/e2e/rewrap",
		async (route) => {
			expect((await route.fetch()).ok()).toBe(true);
			const repeated = await route.fetch();
			expect(repeated.status()).toBe(409);
			await route.fulfill({ response: repeated });
		},
		{ times: 1 },
	);
	await page.getByTestId("e2e-recover-reset-submit").click();
	const issued = await readCode(page);
	expect(issued === previous).toBe(false);
	await page.getByTestId("e2e-recover-confirm").fill(issued);
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-unlock-dialog")).toHaveCount(0, {
		timeout: DERIVE_TIMEOUT,
	});
});

test("a regenerated recovery code stays visible when the identity route returns 404", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	await page.getByTestId("e2e-regenerate-recovery").click();
	await page.getByTestId("e2e-current-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-passphrase-dialog-submit").click();
	const issued = await readCode(page);
	const identity = "**/api/e2e/identity";
	await page.route(identity, (route) => route.fulfill({ status: 404 }));
	try {
		const refused = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/e2e/identity" &&
				response.status() === 404,
		);
		await page.evaluate(() => window.dispatchEvent(new Event("online")));
		await refused;
		await expect(page.getByTestId("e2e-status")).toContainText(
			"No usable copy",
		);
		expect(await readCode(page)).toBe(issued);
	} finally {
		await page.unroute(identity);
	}
	await page.getByTestId("e2e-regenerate-confirm").fill(issued);
	await page.getByTestId("e2e-regenerate-confirm-submit").click();
	await expect(page.getByTestId("e2e-passphrase-dialog-done")).toBeVisible();
});

test("recovery from the reconnect screen survives unavailable keys and completed startup", async ({
	page,
}) => {
	test.setTimeout(120_000);
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	await page.getByTestId("e2e-lock-now").click();
	await page.getByTestId("e2e-unlock").click();
	await page.getByTestId("e2e-unlock-remember").click();
	await page.getByTestId("e2e-unlock-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-unlock-submit").click();
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Unlocked on this device",
	);
	await page.route("**/api/bootstrap", (route) =>
		route.abort("connectionrefused"),
	);
	await page.reload();
	await page.getByTestId("e2e-offline-unlock").click();
	await page.getByTestId("e2e-use-recovery").click();
	await page.getByTestId("e2e-recover-code").fill(code);
	await page.getByTestId("e2e-recover-submit").click();
	await page.getByTestId("e2e-recover-passphrase").fill(NEW_PASSPHRASE);
	await page.getByTestId("e2e-recover-passphrase-confirm").fill(NEW_PASSPHRASE);
	await page.getByTestId("e2e-recover-reset-submit").click();
	const issued = await readCode(page);

	await page.route("**/api/e2e/identity", (route) =>
		route.fulfill({ status: 503 }),
	);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(page.getByTestId("e2e-offline-unlock")).toHaveCount(0);
	expect(await readCode(page)).toBe(issued);
	await page.unroute("**/api/bootstrap");
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await waitWorkspaceReady(page);
	await page.keyboard.press("Escape");
	expect(await readCode(page)).toBe(issued);
	await page.getByTestId("e2e-recover-confirm").fill(issued);
	await page.getByTestId("e2e-recover-confirm-submit").click();
	await expect(page.getByTestId("e2e-recover-confirm-error")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("e2e-unlock-dialog")).toHaveCount(0);
});

for (const kind of ["lost response", "conflict"] as const) {
	test(`passphrase change refreshes the saved wrap after a ${kind}`, async ({
		page,
	}) => {
		test.setTimeout(90_000);
		const code = await beginEnrollment(page);
		await finishEnrollment(page, code);
		const storedWrap = () =>
			page.evaluate(() => {
				const key = Object.keys(localStorage).find((key) =>
					key.startsWith("ditero:e2e:offline:keys:"),
				);
				return key
					? JSON.parse(localStorage.getItem(key) ?? "null")?.identity
							?.passphraseWrapped
					: null;
			});
		const previous = await storedWrap();
		expect(previous).toBeTruthy();
		// Forward the immediate refresh through the same test transport as
		// the rewrap. Both responses still come from the server.
		await page.route("**/api/e2e/identity", async (route) =>
			route.fulfill({ response: await route.fetch() }),
		);
		await page.route(
			"**/api/e2e/rewrap",
			async (route) => {
				const committed = await route.fetch();
				expect(committed.status()).toBe(200);
				if (kind === "lost response") await route.abort();
				else {
					const conflict = await route.fetch();
					expect(conflict.status()).toBe(409);
					await route.fulfill({ status: conflict.status() });
				}
			},
			{ times: 1 },
		);
		await page.getByTestId("e2e-change-passphrase").click();
		await page.getByTestId("e2e-current-passphrase").fill(PASSPHRASE);
		await page.getByTestId("e2e-new-passphrase").fill(NEW_PASSPHRASE);
		await page.getByTestId("e2e-new-passphrase-confirm").fill(NEW_PASSPHRASE);
		await page.getByTestId("e2e-passphrase-dialog-submit").click();
		const message = page.getByTestId("e2e-passphrase-dialog-error");
		if (kind === "lost response")
			await expect(message).toContainText(
				"Your new passphrase may have been saved",
			);
		else await expect(message).toContainText("changed somewhere else");
		const latest = await (await page.request.get("/api/e2e/identity")).json();
		expect(latest.passphraseWrapped !== previous).toBe(true);
		await expect
			.poll(async () => (await storedWrap()) === latest.passphraseWrapped)
			.toBe(true);
		await page.keyboard.press("Escape");
		await page.getByTestId("e2e-unlock").click();
		await page.getByTestId("e2e-unlock-passphrase").fill(NEW_PASSPHRASE);
		await page.getByTestId("e2e-unlock-submit").click();
		await expect(page.getByTestId("e2e-status")).toHaveText(
			"Unlocked on this device",
		);
	});
}

test("settings hides disabled encryption with no saved keys", async ({
	page,
}) => {
	const featureDisabled = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/api/e2e/identity" &&
			response.status() === 404,
	);
	await page.route("**/api/e2e/identity", (route) =>
		route.fulfill({ status: 404 }),
	);
	await signUp(page, uniqueEmail("off-by-default"));
	await featureDisabled;
	await goToSettings(page);
	await expect(page.getByTestId("settings-account-email")).toBeVisible();
	await expect(page.locator("#e2e-heading")).toHaveCount(0);
});

test("settings explains Forget and focuses Security when the panel disappears", async ({
	page,
}) => {
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	const forget = page.getByTestId("e2e-forget-device");
	await expect(forget).toHaveAccessibleDescription(
		/need a connection to unlock again/,
	);
	await page.route("**/api/e2e/identity", (route) =>
		route.fulfill({ status: 404 }),
	);
	await forget.click();
	await expect(page.locator("#e2e-heading")).toHaveCount(0);
	await expect(page.locator("#settings-security-heading")).toBeFocused();
});

for (const movedFocus of [false, true]) {
	test(`settings ${movedFocus ? "keeps user focus" : "restores Security focus"} when a late 404 hides the panel after Forget`, async ({
		page,
	}) => {
		const code = await beginEnrollment(page);
		await finishEnrollment(page, code);
		const panelHeading = page.locator("#e2e-heading");
		await page.getByTestId("e2e-forget-device").click();
		await expect(panelHeading).toBeFocused();

		const password = page.getByTestId("security-password");
		if (movedFocus) {
			await password.focus();
			await expect(password).toBeFocused();
		}

		await page.route("**/api/e2e/identity", (route) =>
			route.fulfill({ status: 404 }),
		);
		await page.evaluate(() => window.dispatchEvent(new Event("online")));
		await expect(panelHeading).toHaveCount(0);
		await expect(
			movedFocus ? password : page.locator("#settings-security-heading"),
		).toBeFocused();
	});
}

test("settings reports a workspace-key error without locking a verified identity", async ({
	page,
}) => {
	const code = await beginEnrollment(page);
	await finishEnrollment(page, code);
	await page.route("**/api/e2e/keys/mine", (route) =>
		route.fulfill({ status: 503 }),
	);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(
		page.getByText("Workspace keys are unavailable. Ditero will try again."),
	).toBeVisible();
	await expect(page.getByTestId("e2e-status")).toHaveText(
		"Unlocked on this device",
	);
	await page.unroute("**/api/e2e/keys/mine");
	await expect(
		page.getByText("Workspace keys are unavailable. Ditero will try again."),
	).toHaveCount(0);
});
