import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
	confirmPassword,
	goToSettings,
	passwordConfirmation,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

async function cachePublicShell(page: Page) {
	expect(process.env.E2E_BROWSER_MODE, "offline shell needs a built app").toBe(
		"compiled",
	);
	await page.evaluate(async () => {
		await navigator.serviceWorker.register("/sw.js", { type: "module" });
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller)
			await new Promise<void>((resolve) =>
				navigator.serviceWorker.addEventListener(
					"controllerchange",
					() => resolve(),
					{ once: true },
				),
			);
	});
}

for (const locale of ["en", "ar"] as const) {
	test(`offline reload explains the connection requirement and recovers automatically (${locale})`, async ({
		page,
		context,
	}) => {
		test.setTimeout(90_000);
		await signUp(page, uniqueEmail("needs-connection"));
		await waitWorkspaceReady(page);
		await cachePublicShell(page);
		await context.addCookies([
			{ name: "PARAGLIDE_LOCALE", value: locale, url: page.url() },
		]);
		try {
			await context.setOffline(true);
			await page.reload();
			const heading = page.getByRole("heading", {
				level: 1,
				name:
					locale === "en"
						? "Ditero needs a connection to open"
						: "يحتاج Ditero إلى اتصال ليفتح",
			});
			await expect(heading).toBeVisible();
			await expect(heading).toBeFocused();
			await expect(page.getByTestId("signin")).toHaveCount(0);
			await expect(page.getByTestId("workspace-switcher")).toHaveCount(0);
			await expect(page.locator("html")).toHaveAttribute(
				"dir",
				locale === "ar" ? "rtl" : "ltr",
			);
			const retry = page.getByRole("button", {
				name: locale === "en" ? "Retry" : "حاول مرة أخرى",
				exact: true,
			});
			await retry.click();
			await expect(heading).toBeVisible();
			const { violations } = await new AxeBuilder({ page }).analyze();
			expect(
				violations.filter(
					(v) => v.impact === "serious" || v.impact === "critical",
				),
			).toEqual([]);
			const cachedPaths = await page.evaluate(async () => {
				const paths: string[] = [];
				for (const name of await caches.keys())
					for (const request of await (await caches.open(name)).keys())
						paths.push(new URL(request.url).pathname);
				return paths;
			});
			expect(cachedPaths).toContain("/index.html");
			expect(cachedPaths.some((path) => path.startsWith("/assets/"))).toBe(
				true,
			);
			expect(cachedPaths.filter((path) => path.startsWith("/api/"))).toEqual(
				[],
			);
			await context.setOffline(false);
			await waitWorkspaceReady(page);
			await expect(heading).toHaveCount(0);
		} finally {
			await context.setOffline(false);
		}
	});
}

test("offline encryption opens workspace keys after a cold reload", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	const passphrase = "offline workspace test passphrase";
	const userId = await signUp(page, uniqueEmail("offline-encryption"));
	await goToSettings(page);
	await page.getByTestId("e2e-setup").click();
	await page.getByTestId("e2e-passphrase").fill(passphrase);
	await page.getByTestId("e2e-passphrase-confirm").fill(passphrase);
	await page.getByTestId("e2e-enroll-continue").click();
	const recovery = page.getByTestId("e2e-recovery-code");
	await expect(recovery).toBeVisible({ timeout: 30_000 });
	await page
		.getByTestId("e2e-recovery-confirm")
		.fill((await recovery.innerText()).replace(/\s+/g, "-"));
	await page.getByTestId("e2e-recovery-submit").click();
	await page.getByTestId("e2e-enroll-close").click({ timeout: 30_000 });
	const status = page.getByTestId("e2e-status");
	await expect(status).toHaveText("Unlocked on this device");

	// Enrollment remembers the browser. Turn that off so the reload has to
	// open the passphrase wrap instead of using the e2e device's IndexedDB key.
	await page.getByTestId("e2e-lock-now").click();
	await page.getByTestId("e2e-unlock").click();
	const remember = page.getByTestId("e2e-unlock-remember");
	await remember.click();
	await expect(remember).not.toBeChecked();
	await page.getByTestId("e2e-unlock-passphrase").fill(passphrase);
	await page.getByTestId("e2e-unlock-submit").click();
	await expect(status).toHaveText("Unlocked on this device");
	const response = await page.request.get("/api/e2e/keys/mine");
	expect(response.ok()).toBe(true);
	const { keys } = (await response.json()) as { keys: unknown[] };
	expect(keys.length).toBeGreaterThan(0);
	for (const path of ["/api/e2e/identity", "/api/e2e/keys/mine"]) {
		const staleAccount = await page.request.get(path, {
			headers: { "x-ditero-e2e-account": "previous-account" },
		});
		expect(staleAccount.status()).toBe(403);
	}
	await cachePublicShell(page);

	try {
		await context.setOffline(true);
		await page.reload();
		expect(await page.evaluate(() => navigator.onLine)).toBe(false);
		await expect(page.getByTestId("workspace-switcher")).toHaveCount(0);
		await expect(page.getByTestId("e2e-setup")).toHaveCount(0);
		const offlineUnlock = page.getByTestId("e2e-offline-unlock");
		await expect(offlineUnlock).toBeVisible();
		await offlineUnlock.click();
		const offlineRemember = page.getByTestId("e2e-unlock-remember");
		await offlineRemember.click();
		await expect(offlineRemember).not.toBeChecked();
		await page.getByTestId("e2e-unlock-passphrase").fill(passphrase);
		await page.getByTestId("e2e-unlock-submit").click();
		await expect(page.getByTestId("e2e-offline-status")).toHaveText(
			"Unlocked on this device",
		);
		await expect(page.locator("#offline-encryption-heading")).toBeFocused();
		// File ciphertext is served on demand, so the offline assertion is
		// the count of verified workspace keys opened into the keyring.
		await expect(page.getByTestId("e2e-offline-keys")).toHaveText(
			String(keys.length),
		);
	} finally {
		await context.setOffline(false);
	}

	await waitWorkspaceReady(page);
	await goToSettings(page);
	await expect(status).toHaveText("Unlocked on this device");

	try {
		await context.setOffline(true);
		await page.reload();
		const forget = page.getByTestId("e2e-offline-forget");
		await expect(forget).toHaveAccessibleDescription(
			/need to reconnect before you can unlock again/,
		);
		await forget.click();
		await expect(forget).toHaveCount(0);
		await expect(page.getByTestId("e2e-offline-unlock")).toHaveCount(0);
		await expect(page.locator("#offline-encryption-heading")).toBeFocused();
	} finally {
		await context.setOffline(false);
	}
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await page.getByTestId("e2e-unlock").click();
	await page.getByTestId("e2e-unlock-passphrase").fill(passphrase);
	await page.getByTestId("e2e-unlock-submit").click();
	await expect(status).toHaveText("Unlocked on this device");

	// Deletion clears the saved copy even after the endpoint revoked the
	// current session. Assert presence before deleting so absence is meaningful.
	const storageKey = `ditero:e2e:offline:keys:${encodeURIComponent(userId)}`;
	expect(
		await page.evaluate(
			(key) => JSON.parse(localStorage.getItem(key) ?? "null")?.version,
			storageKey,
		),
	).toBe(1);
	await page.getByTestId("delete-account-open").click();
	await page.route(
		"**/api/account/delete",
		(route) =>
			route.fulfill({ contentType: "text/html", body: "<html>Proxy</html>" }),
		{ times: 1 },
	);
	await page.getByTestId("delete-account-confirm").click();
	await expect(
		page.getByTestId("delete-account-dialog").getByRole("alert"),
	).toHaveText("The account could not be deleted.");
	expect(
		await page.evaluate(
			(key) => JSON.parse(localStorage.getItem(key) ?? "null")?.version,
			storageKey,
		),
	).toBe(1);
	await page.getByTestId("delete-account-confirm").click();
	await expect(passwordConfirmation(page)).toBeVisible();
	await Promise.all([
		page.waitForEvent("domcontentloaded"),
		confirmPassword(page),
	]);
	await expect(page.getByTestId("signup-mode")).toBeVisible();
	expect(
		await page.evaluate(
			(key) => JSON.parse(localStorage.getItem(key) ?? "null")?.version,
			storageKey,
		),
	).toBeUndefined();
});

for (const endpoint of ["bootstrap", "config", "auth/token"]) {
	test(`connection-level ${endpoint} failure keeps a retryable startup page`, async ({
		page,
	}) => {
		test.setTimeout(90_000);
		await signUp(page, uniqueEmail("bootstrap-connection"));
		await waitWorkspaceReady(page);
		let attempts = 0;
		await page.route(`**/api/${endpoint}`, (route) => {
			attempts++;
			return route.abort("connectionrefused");
		});
		await page.reload();
		const heading = page.getByRole("heading", {
			name: "Ditero needs a connection to open",
		});
		await expect(heading).toBeVisible();
		expect(await page.evaluate(() => navigator.onLine)).toBe(true);
		await expect(page.getByTestId("signin")).toHaveCount(0);
		await expect.poll(() => attempts).toBeGreaterThanOrEqual(2);
		await page.unroute(`**/api/${endpoint}`);
		await page.getByRole("button", { name: "Retry", exact: true }).click();
		await waitWorkspaceReady(page);
		await expect(heading).toHaveCount(0);
	});
}
