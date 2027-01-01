import { expect, test } from "@playwright/test";
import { signUp, uniqueEmail } from "./helpers.ts";

test("wrong-account invite explains the mismatch and preserves the invite through sign-out", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("invite-account"));
	await page.route("**/api/invite/preview", (route) => {
		expect(route.request().method()).toBe("POST");
		expect(route.request().postDataJSON()).toEqual({ token: "account-test" });
		return route.fulfill({
			json: { valid: true, workspaceName: "Invite account", email: null },
		});
	});
	let submissions = 0;
	await page.route("**/api/invite/accept", (route) => {
		submissions++;
		return route.fulfill({ status: 403, body: "email_mismatch" });
	});
	await page.goto("/accept?token=account-test");
	const join = page.getByTestId("accept-join");
	await expect(join).toBeEnabled();
	const sessionPath = "**/api/auth/get-session*";
	const releaseRetry = Promise.withResolvers<void>();
	let checks = 0;
	await page.route(sessionPath, async (route) => {
		if (++checks === 1) {
			await route.fulfill({ status: 503 });
			return;
		}
		await releaseRetry.promise;
		await route.fulfill({ response: await route.fetch() });
	});
	try {
		await Promise.all([
			page.waitForResponse(
				(response) =>
					response.url().includes("/api/auth/get-session") &&
					response.status() === 503,
			),
			page.evaluate(() => {
				window.dispatchEvent(
					new StorageEvent("storage", {
						key: "better-auth.message",
						newValue: JSON.stringify({
							event: "session",
							data: { trigger: "updateUser" },
						}),
					}),
				);
			}),
		]);
		await expect(join).toBeDisabled();
		await expect(
			page
				.getByRole("status")
				.filter({ hasText: "Checking which account is signed in…" }),
		).toBeVisible();
		expect(submissions).toBe(0);
	} finally {
		releaseRetry.resolve();
	}
	await expect(join).toBeEnabled();
	await page.unroute(sessionPath);
	await join.click();
	await expect(page.getByRole("alert")).toHaveText(
		"This invite is for another email address. Sign out, then sign in with the account it was sent to.",
	);
	await expect(page.getByTestId("accept-join")).toHaveCount(0);
	await page.getByTestId("accept-switch-account").click();
	await expect(page.getByTestId("accept-email")).toBeVisible();
	await expect(page.getByTestId("accept-submit")).toBeVisible();
	await expect(page).toHaveURL(/account-test/);
});
