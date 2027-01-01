import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { m } from "../../src/paraglide/messages.js";
import {
	confirmPassword,
	goToSettings,
	passwordConfirmation,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

test("account deletion clears the session and releases the email address", async ({
	page,
}) => {
	const email = uniqueEmail("account-delete");
	await signUp(page, email);
	await waitWorkspaceReady(page);
	await goToSettings(page);

	await page.getByTestId("delete-account-open").click();
	const dialog = page.getByTestId("delete-account-dialog");
	await expect(dialog).toBeVisible();
	await expect(page.getByTestId("delete-account-confirm")).toBeEnabled();
	const { violations } = await new AxeBuilder({ page }).analyze();
	expect(
		violations.filter(
			({ impact }) => impact === "serious" || impact === "critical",
		),
	).toEqual([]);

	const remove = page.getByTestId("delete-account-confirm");
	await remove.click();
	const confirmation = passwordConfirmation(page);
	await expect(confirmation).toContainText("delete your account permanently");
	const password = confirmation.getByLabel("Current password");
	await expect(password).toBeFocused();
	const nested = await new AxeBuilder({ page }).analyze();
	expect(
		nested.violations.filter(
			({ impact }) => impact === "serious" || impact === "critical",
		),
	).toEqual([]);
	await password.fill("wrong-password");
	await password.press("Enter");
	await expect(confirmation.getByRole("alert")).toHaveText(
		"Incorrect password.",
	);
	await confirmation
		.getByRole("button", { name: "Close", exact: true })
		.click();
	await expect(confirmation).toHaveCount(0);
	await expect(dialog).toBeVisible();
	await expect(remove).toBeFocused();

	await remove.click();
	await Promise.all([
		page.waitForEvent("domcontentloaded"),
		confirmPassword(page),
	]);
	await expect(page.getByTestId("signup-mode")).toBeVisible();

	await signUp(page, email);
	await expect(page.getByTestId("workspace")).toBeVisible();
});

test("account deletion requires the last-key-holder acknowledgement", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("account-delete-warning"));
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await page.route("**/api/account/deletion-preview", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				lastHolderWorkspaces: [{ id: "shared", name: "Family" }],
				soleOwnerWorkspaces: [],
			}),
		}),
	);

	await page.getByTestId("delete-account-open").click();
	await expect(page.getByText(m.e2e_last_holder_title())).toBeVisible();
	const confirm = page.getByTestId("delete-account-confirm");
	await expect(confirm).toBeDisabled();
	// The app's own square checkbox, named by its visible label; clicking the
	// label text toggles it like a native one would.
	const ack = page.getByRole("checkbox", { name: m.e2e_last_holder_ack() });
	await expect(ack).toHaveAttribute("data-slot", "checkbox");
	await expect(ack).toHaveAttribute("data-shape", "square");
	await page.getByText(m.e2e_last_holder_ack(), { exact: true }).click();
	await expect(ack).toBeChecked();
	await expect(confirm).toBeEnabled();

	const { violations } = await new AxeBuilder({ page }).analyze();
	expect(
		violations.filter(
			({ impact }) => impact === "serious" || impact === "critical",
		),
	).toEqual([]);
});

for (const privateWorkspacePresent of [true, false]) {
	test(`account deletion shows the update required by private workspaces ${privateWorkspacePresent ? "in the preview" : "at confirmation"}`, async ({
		page,
	}) => {
		await signUp(page, uniqueEmail("account-delete-private-workspace"));
		await waitWorkspaceReady(page);
		await goToSettings(page);
		await page.route("**/api/account/deletion-preview", (route) =>
			route.fulfill({
				json: {
					lastHolderWorkspaces: [],
					soleOwnerWorkspaces: [],
					...(privateWorkspacePresent ? { privateWorkspacePresent } : {}),
				},
			}),
		);
		await page.route("**/api/account/delete", (route) =>
			route.fulfill({
				status: 409,
				json: { code: "private-workspace-present" },
			}),
		);

		await page.getByTestId("delete-account-open").click();
		const dialog = page.getByTestId("delete-account-dialog");
		const confirm = page.getByTestId("delete-account-confirm");
		if (!privateWorkspacePresent) await confirm.click();
		await expect(dialog.getByRole("alert")).toHaveText(
			"Your account has a private workspace created by a newer version. Update Ditero to delete your account.",
		);
		await expect(confirm).toBeDisabled();
	});
}
