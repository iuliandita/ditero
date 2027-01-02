import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { Pool } from "pg";
import {
	chooseOption,
	confirmPassword,
	goToSettings,
	openMoreOptions,
	passwordConfirmation,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

const NTFY = process.env.E2E_NTFY_URL ?? "http://172.17.0.1:4599";

async function openSettings(page: Page, prefix: string) {
	await signUp(page, uniqueEmail(prefix));
	await waitWorkspaceReady(page);
	await goToSettings(page);
}

test("sections read in a fixed order with the danger zone last", async ({
	page,
}) => {
	await openSettings(page, "settings-order");
	const sections = page.getByTestId("settings-section");
	await expect(sections).toHaveCount(11);
	expect(
		await sections.evaluateAll((els) =>
			els.map((el) => (el as HTMLElement).dataset.section),
		),
	).toEqual([
		"account",
		"appearance",
		"notifications",
		"security",
		"access-tokens",
		"calendar-feeds",
		"lists",
		"focus",
		"keyboard",
		"data",
		"danger",
	]);

	// Delete account sits alone in the last section, after export and import.
	const danger = sections.last();
	await expect(danger.getByTestId("delete-account-open")).toBeVisible();
	const data = page.locator('[data-section="data"]');
	await expect(
		data.getByRole("button", { name: "Download JSON" }),
	).toBeVisible();
	await expect(data.locator("#import-plan")).toBeVisible();
	await expect(data.getByTestId("delete-account-open")).toHaveCount(0);

	// No empty band or divider above the first section.
	expect(
		await sections
			.first()
			.evaluate((el) => getComputedStyle(el).borderTopWidth),
	).toBe("0px");
	await expect(sections.nth(1)).toHaveCSS("border-top-width", "1px");

	// The desktop section nav lands focus on the heading it names.
	const nav = page.getByTestId("settings-nav");
	await expect(nav.locator("a")).toHaveCount(11);
	await nav.getByText("Danger zone", { exact: true }).click();
	await expect(page.locator("#settings-danger-heading")).toBeFocused();
	// The fragment carries invite secrets; section links must never write it.
	expect(new URL(page.url()).hash).toBe("");

	await page.addStyleTag({
		content:
			"*,*::before,*::after{animation:none!important;transition:none!important}",
	});
	const { violations } = await new AxeBuilder({ page })
		.include('[data-testid="settings-surface"]')
		.analyze();
	const serious = violations.filter(
		(v) => v.impact === "serious" || v.impact === "critical",
	);
	expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
});

for (const width of [390, 1024]) {
	test(`settings section selector jumps and keeps heading focus at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 844 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		await openSettings(page, `settings-nav-${width}`);
		const selector = page.getByTestId("settings-section-select");
		await expect(selector).toBeVisible();
		expect((await selector.boundingBox())?.height).toBeGreaterThanOrEqual(44);
		await expect(
			page.getByTestId("settings-nav").locator("a").first(),
		).toBeHidden();
		const originalHash = new URL(page.url()).hash;

		await selector.focus();
		await page.keyboard.press("Space");
		await expect(page.getByRole("listbox")).toBeVisible();
		await page.keyboard.press("End");
		await expect(
			page.getByRole("option", { name: "Danger zone", exact: true }),
		).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("listbox")).toHaveCount(0);
		await expect(page.locator("#settings-danger-heading")).toBeFocused();
		await expect(selector).toHaveText("Danger zone");
		expect(new URL(page.url()).hash).toBe(originalHash);
		expect((await selector.boundingBox())?.y).toBeGreaterThanOrEqual(0);
		expect(
			(await page.locator("#settings-danger-heading").boundingBox())?.y,
		).toBeGreaterThanOrEqual(44);

		// Dismissing the menu restores its trigger, without jumping again.
		await selector.click();
		await page.keyboard.press("Escape");
		await expect(selector).toBeFocused();
		await chooseOption(page, selector, "Notifications");
		await expect(page.locator("#settings-notifications-heading")).toBeFocused();
		await expect(selector).toHaveText("Notifications");
		expect(new URL(page.url()).hash).toBe(originalHash);
		const { violations } = await new AxeBuilder({ page })
			.include('[data-testid="settings-nav"]')
			.analyze();
		expect(
			violations.filter(
				(v) => v.impact === "serious" || v.impact === "critical",
			),
		).toEqual([]);
	});
}

test("changing the window width keeps focus and place in settings", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1280, height: 844 });
	await openSettings(page, "settings-resize");
	const field = page.getByTestId("quiet-tz-change");
	const keyboardSection = page.locator("#settings-keyboard");
	await field.focus();
	// The keyboard section exists only in the wide layout, so its count shows
	// that the new layout is in place.
	for (const [width, sections] of [
		[390, 0],
		[1280, 1],
		[390, 0],
	] as const) {
		await page.setViewportSize({ width, height: 844 });
		await expect(keyboardSection).toHaveCount(sections);
		await expect(field).toBeFocused();
		await expect(field).toBeInViewport();
	}
});

for (const width of [1440, 390]) {
	test(`explicit settings selection survives a clamped jump and resumes on manual scroll at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 800 });
		await page.emulateMedia({
			reducedMotion: width === 1440 ? "no-preference" : "reduce",
		});
		await openSettings(page, `settings-clamped-${width}`);
		// Reproduce the short native data panel with the same real section/nav.
		await page.addStyleTag({
			content: "#settings-data{height:160px;overflow:hidden}",
		});
		const nav = page.getByTestId("settings-nav");
		const selector = page.getByTestId("settings-section-select");
		const data = page.locator("#settings-data");
		const danger = page.locator("#settings-danger");
		const originalHash = new URL(page.url()).hash;
		const chooseSection = async (label: string) => {
			if (width === 1440) {
				await nav.getByRole("link", { name: label, exact: true }).click();
			} else {
				await chooseOption(page, selector, label);
			}
		};
		const selected =
			width === 1440 ? nav.locator('[aria-current="location"]') : selector;

		await chooseSection("Notifications");
		await expect(selected).toHaveText("Notifications");
		await page.getByTestId("quiet-tz-change").focus();
		await page.keyboard.press("Space");
		await expect(page.getByTestId("timezone-select")).toBeFocused();
		await expect(selected).toHaveText("Appearance and language");

		// The passkey empty state adds height above the clamped destination.
		await expect(page.getByTestId("passkeys-empty")).toBeVisible();
		await chooseSection("Your data");
		await expect(page.locator("#settings-data-heading")).toBeFocused();
		await expect
			.poll(async () => {
				return data.evaluate((element) => {
					const final = document.getElementById("settings-danger");
					const root = document.scrollingElement;
					return (
						root !== null &&
						Math.abs(root.scrollHeight - root.clientHeight - root.scrollTop) <=
							1 &&
						element.getBoundingClientRect().top >
							Number.parseFloat(getComputedStyle(element).scrollMarginTop) &&
						(final?.getBoundingClientRect().bottom ?? Infinity) <= innerHeight
					);
				});
			})
			.toBe(true);
		// Allow the observer to process the actual clamped landing, not just the click.
		await page.evaluate(
			() =>
				new Promise<void>((resolve) => {
					requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
				}),
		);
		await expect(selected).toHaveText("Your data");
		expect(new URL(page.url()).hash).toBe(originalHash);

		const beforeScroll = (await danger.boundingBox())?.y;
		expect(beforeScroll).toBeDefined();
		const bounds = await data.boundingBox();
		const viewport = page.viewportSize();
		if (!bounds || !viewport)
			throw new Error("Missing settings scroll geometry");
		const left = Math.max(0, bounds.x);
		const right = Math.min(viewport.width, bounds.x + bounds.width);
		const top = Math.max(0, bounds.y);
		const bottom = Math.min(viewport.height, bounds.y + bounds.height);
		expect(right).toBeGreaterThan(left);
		expect(bottom).toBeGreaterThan(top);
		// Locator hover can center the clipped panel and change the wheel baseline.
		await page.mouse.move((left + right) / 2, (top + bottom) / 2);
		expect((await danger.boundingBox())?.y).toBeCloseTo(beforeScroll ?? 0, 0);
		await page.mouse.wheel(0, -600);
		await expect
			.poll(async () => (await danger.boundingBox())?.y ?? 0)
			.toBeGreaterThan((beforeScroll ?? 0) + 100);
		await expect(selected).toHaveText(
			width === 1440 ? "Keyboard shortcuts" : "Focus and Karma",
		);

		await chooseSection("Your data");
		await expect(page.locator("#settings-data-heading")).toBeFocused();
		await expect
			.poll(async () => (await danger.boundingBox())?.y ?? Infinity)
			.toBeLessThanOrEqual((beforeScroll ?? 0) + 1);
		await expect(selected).toHaveText("Your data");

		// The short final section still has an explicit destination of its own.
		await chooseSection("Danger zone");
		await expect(page.locator("#settings-danger-heading")).toBeFocused();
		await expect(selected).toHaveText("Danger zone");
		expect(new URL(page.url()).hash).toBe(originalHash);
	});
}

test("unconfigured channels start collapsed with one Set up action", async ({
	page,
}) => {
	await openSettings(page, "settings-channels");
	for (const kind of ["ntfy", "discord", "slack"]) {
		const row = page.getByTestId(`channel-${kind}`);
		await expect(row).toBeVisible();
		await expect(row.getByTestId(`channel-${kind}-form`)).toHaveCount(0);
		await expect(row.getByTestId(`channel-${kind}-disclosure`)).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		// One action: no separate switch until something is stored.
		await expect(row.getByTestId(`channel-${kind}-toggle`)).toHaveCount(0);
		await expect(row.getByTestId(`channel-${kind}-action`)).toHaveText(
			"Set up",
		);
	}

	await page.getByTestId("channel-ntfy-disclosure").click();
	await expect(page.getByTestId("channel-ntfy-form")).toBeVisible();
	await expect(page.getByTestId("channel-ntfy-action")).toHaveCount(0);
	await page.getByTestId("channel-ntfy-serverUrl").fill(NTFY);
	await page.getByTestId("channel-ntfy-topic").fill("settings-e2e");
	await page.getByTestId("channel-ntfy-save").click();
	await confirmPassword(page);
	await expect(page.getByTestId("channel-ntfy-toggle")).toHaveAttribute(
		"aria-checked",
		"true",
		{ timeout: 15_000 },
	);

	// Configured: collapsed again, it offers Edit beside its switch.
	await page.getByTestId("channel-ntfy-disclosure").click();
	await expect(page.getByTestId("channel-ntfy-form")).toHaveCount(0);
	await expect(page.getByTestId("channel-ntfy-action")).toHaveText("Edit");
	await expect(page.getByTestId("channel-telegram-action")).toHaveCount(0);
	await expect(page.getByTestId("channel-telegram-disclosure")).toBeDisabled();
	await expect(page.getByTestId("channel-telegram-unavailable")).toHaveText(
		"That channel is not available yet.",
	);
});

test("quiet hours keep their wall-clock times in a non-UTC zone", async ({
	page,
}) => {
	await openSettings(page, "settings-quiet-zone");
	const session = await page.evaluate(async () => {
		const response = await fetch("/api/auth/get-session");
		return (await response.json()) as { user: { id: string } };
	});

	// The zone link lands on the zone control.
	await page.getByTestId("quiet-tz-change").click();
	await expect(page.getByTestId("timezone-select")).toBeFocused();

	await chooseOption(
		page,
		page.getByTestId("timezone-select"),
		"Europe/Berlin",
	);
	await expect(page.getByTestId("timezone-save-status")).toHaveText("Saved", {
		timeout: 15_000,
	});
	await expect(page.getByTestId("quiet-zone")).toHaveText("Europe/Berlin", {
		timeout: 15_000,
	});
	await expect(page.locator("#quiet-hours-note")).toHaveCount(1);
	for (const id of ["quiet-start", "quiet-end"])
		await expect(page.getByTestId(id)).toHaveAttribute(
			"aria-describedby",
			/(^|\s)quiet-hours-note(\s|$)/,
		);

	await page.getByTestId("quiet-start").fill("22:00");
	await page.getByTestId("quiet-start").press("Enter");
	await page.getByTestId("quiet-end").fill("7am");
	await page.getByTestId("quiet-end").press("Enter");
	await expect(page.getByTestId("quiet-save-status")).toHaveText("Saved", {
		timeout: 15_000,
	});

	await page.reload();
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await expect(page.getByTestId("quiet-start")).toHaveValue(/^10:00\sPM$/, {
		timeout: 15_000,
	});
	await expect(page.getByTestId("quiet-end")).toHaveValue(/^7:00\sAM$/);
	await expect(page.getByTestId("quiet-zone")).toHaveText("Europe/Berlin");
	await expect(page.getByTestId("quiet-tz")).toContainText("Europe/Berlin");

	// Stored exactly as typed, beside the zone the server reads them in
	// (tests/integration/scheduler.test.ts pins that reading).
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const { rows } = await pool.query<{
			timezone: string;
			quiet_hours: unknown;
		}>("select timezone, quiet_hours from user_pref where id = $1", [
			session.user.id,
		]);
		expect(rows[0]).toEqual({
			timezone: "Europe/Berlin",
			quiet_hours: { start: "22:00", end: "07:00" },
		});
	} finally {
		await pool.end();
	}
});

test("a deliberately chosen UTC survives browser zone detection", async ({
	page,
}) => {
	// The suite's browser runs in America/New_York, so detection has a real,
	// non-UTC zone to write on every load.
	await openSettings(page, "settings-utc");
	const session = await page.evaluate(async () => {
		const response = await fetch("/api/auth/get-session");
		return (await response.json()) as { user: { id: string } };
	});
	const zone = page.getByTestId("quiet-zone");
	await expect(zone).toHaveText("America/New York", { timeout: 15_000 });

	await chooseOption(page, page.getByTestId("timezone-select"), "UTC");
	await expect(zone).toHaveText("UTC", { timeout: 15_000 });

	await page.reload();
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await expect(page.getByTestId("timezone-select")).toHaveText("UTC");
	// Give detection its chance to (wrongly) write before reading the row.
	await page.waitForTimeout(1_500);
	await expect(zone).toHaveText("UTC");

	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const { rows } = await pool.query<{
			timezone: string;
			timezone_chosen: boolean;
		}>("select timezone, timezone_chosen from user_pref where id = $1", [
			session.user.id,
		]);
		expect(rows[0]).toEqual({ timezone: "UTC", timezone_chosen: true });
	} finally {
		await pool.end();
	}
});

test("the vacation end date uses the app's own date field", async ({
	page,
}) => {
	await openSettings(page, "settings-vacation");
	const session = await page.evaluate(async () => {
		const response = await fetch("/api/auth/get-session");
		return (await response.json()) as { user: { id: string } };
	});
	await page.getByTestId("karma-vacation-toggle").click();
	const until = page.getByTestId("karma-vacation-until");
	await expect(until).toHaveText("No date", { timeout: 15_000 });

	// Scope date/time controls to their sections; appearance has a theme select.
	const surface = page.getByTestId("settings-surface");
	const dateSections = surface.locator(
		'[data-section="notifications"], [data-section="focus"]',
	);
	await expect(dateSections.getByTestId("quiet-start")).toHaveCount(1);
	await expect(dateSections.getByTestId("karma-vacation-until")).toHaveCount(1);
	await expect(
		dateSections.locator('input[type="date"], input[type="time"], select'),
	).toHaveCount(0);

	await until.click();
	const content = page.getByTestId("karma-vacation-until-content");
	const typed = content.getByRole("textbox", { name: "Until (optional)" });
	await typed.fill("2030-01-15");
	await typed.press("Enter");
	await expect(content).toHaveCount(0);
	await expect(until).toHaveAttribute("data-value", "2030-01-15", {
		timeout: 15_000,
	});
	await expect(until).toHaveText("Jan 15, 2030");

	await page.reload();
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await expect(until).toHaveAttribute("data-value", "2030-01-15", {
		timeout: 15_000,
	});
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const { rows } = await pool.query<{ vacation: unknown }>(
			"select vacation from user_pref where id = $1",
			[session.user.id],
		);
		expect(rows[0]?.vacation).toEqual({ active: true, until: "2030-01-15" });
	} finally {
		await pool.end();
	}

	// "No date" clears the end date but keeps vacation on.
	await until.click();
	await page.getByTestId("due-pick-none").click();
	await expect(until).not.toHaveAttribute("data-value", /./, {
		timeout: 15_000,
	});
	await expect(until).toHaveText("No date");
	await expect(page.getByTestId("karma-vacation-toggle")).toHaveAttribute(
		"aria-checked",
		"true",
	);
});

test("the import file picker is on-system and keyboard reachable", async ({
	page,
}) => {
	await openSettings(page, "settings-file");
	const panel = page.getByRole("region", { name: "Plan an import" });
	await expect(panel.getByTestId("import-file-name")).toHaveText(
		"No file chosen",
	);
	await expect(
		panel.getByRole("heading", { level: 3, name: "Plan an import" }),
	).toBeVisible();
	await expect(
		panel.getByRole("heading", {
			level: 4,
			name: "Saved sources and dry runs",
		}),
	).toBeVisible();
	const input = panel.getByLabel("Native JSON export");
	await expect(input).toHaveAttribute("type", "file");
	// The native control is visually hidden, not removed.
	await expect(input).toHaveClass(/sr-only/);

	// A fresh account has no completed plan, so its import archive action is absent.
	await expect(
		page.getByRole("button", { name: "Import selected files", exact: true }),
	).toHaveCount(0);
	// Keyboard reaches export, format, and the native file control in order.
	await page.getByRole("button", { name: "Download JSON" }).focus();
	await page.keyboard.press("Tab");
	await expect(
		page.getByRole("button", {
			name: "Export data and attachments",
			exact: true,
		}),
	).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(panel.getByTestId("import-format")).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(input).toBeFocused();
	const chooser = page.waitForEvent("filechooser");
	await page.keyboard.press("Space");
	await (await chooser).setFiles({
		name: "family-export.json",
		mimeType: "application/json",
		buffer: Buffer.from("{}"),
	});
	await expect(panel.getByTestId("import-file-name")).toHaveText(
		"family-export.json",
	);
	// Not a native export, so it is refused with a reason, not silently.
	await expect(panel.getByRole("alert")).toBeVisible({ timeout: 15_000 });
});

test("send cap and fallback wait for a repeat interval", async ({ page }) => {
	await openSettings(page, "settings-escalation");
	const defaults = page.getByTestId("escalation-defaults");
	await expect(
		defaults.getByText("Send at most", { exact: true }),
	).toBeVisible();
	await expect(defaults.getByText("times", { exact: true })).toBeVisible();

	// No repeat: the domain sends once and never escalates, so neither field
	// can do anything and the page says why.
	const max = page.getByTestId("escalation-max");
	const fallback = page.getByTestId("escalation-fallback");
	await expect(max).toBeDisabled();
	await expect(fallback).toBeDisabled();
	await expect(
		page.getByTestId("escalation-fallback-needs-repeat"),
	).toBeVisible();

	await page.getByTestId("escalation-repeat").fill("15");
	await expect(max).toBeEnabled({ timeout: 15_000 });
	await expect(fallback).toBeEnabled();
	await expect(
		page.getByTestId("escalation-fallback-needs-repeat"),
	).toHaveCount(0);

	// A task with no repeat of its own inherits the default, so its fields are
	// live too.
	await page.getByTestId("settings-back").click();
	await page.getByTestId("create-list-open").click();
	await page.getByTestId("new-list").fill("Chores");
	await page.getByTestId("new-list-submit").click();
	await page
		.getByRole("navigation", { name: "Lists" })
		.getByRole("button", { name: "Chores", exact: true })
		.last()
		.click();
	await page.getByTestId("new-task").fill("Walk the dog");
	await page.getByTestId("new-task-submit").click();
	await page
		.locator("[data-kbd-nav]")
		.filter({ hasText: "Walk the dog" })
		.first()
		.click();
	const detail = page.getByRole("dialog");
	await expect(detail.getByLabel("Task title")).toBeVisible();
	await openMoreOptions(detail);
	await detail.getByTestId("reminder-overrides-toggle").click();
	await expect(detail.getByTestId("reminder-repeat")).toHaveValue("");
	await expect(detail.getByTestId("reminder-max")).toBeEnabled();
	await expect(detail.getByTestId("reminder-fallback")).toBeEnabled();
});

test("passkeys do not claim none before the list answers", async ({ page }) => {
	await signUp(page, uniqueEmail("settings-passkeys"));
	await waitWorkspaceReady(page);
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/passkey/list-user-passkeys", async (route) => {
		await held;
		await route.continue();
	});
	await goToSettings(page);
	await expect(page.getByTestId("add-passkey")).toBeVisible();
	await expect(page.getByTestId("passkeys-empty")).toHaveCount(0);
	release();
	await expect(page.getByTestId("passkeys-empty")).toBeVisible({
		timeout: 15_000,
	});
});

test("creating an access token confirms the password and keeps the form", async ({
	page,
}) => {
	await openSettings(page, "access-token");
	const panel = page.getByTestId("personal-access-tokens");
	await panel
		.getByRole("button", { name: "Create token", exact: true })
		.click();
	const dialog = page.getByTestId("pat-dialog");
	const name = dialog.getByLabel("Token name", { exact: true });
	await name.fill("Laptop");
	const create = dialog.getByRole("button", {
		name: "Create token",
		exact: true,
	});
	await create.click();
	const confirmation = passwordConfirmation(page);
	await expect(confirmation.getByLabel("Current password")).toBeFocused();
	await confirmation
		.getByRole("button", { name: "Close", exact: true })
		.click();
	await expect(confirmation).toHaveCount(0);
	await expect(create).toBeFocused();
	await expect(name).toHaveValue("Laptop");
	const listed = async () =>
		(await (await page.request.get("/api/personal-access-tokens")).json()).data;
	expect(await listed()).toEqual([]);

	await create.click();
	await confirmPassword(page);
	await expect(dialog.getByRole("textbox")).toHaveValue(/^ditero_pat_/);
	expect(await listed()).toHaveLength(1);
});
