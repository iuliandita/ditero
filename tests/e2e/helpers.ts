import { randomUUID } from "node:crypto";
import {
	type APIRequestContext,
	expect,
	type Locator,
	type Page,
	type Request,
	type Route,
	test,
} from "@playwright/test";
import type { FactorAction } from "../../src/domain/factor-action.ts";

export function validateOrigin(value: unknown, label: string): string {
	if (typeof value !== "string" || !value)
		throw new Error(`${label} requires a configured HTTP origin`);
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${label} requires a valid HTTP origin`);
	}
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error(
			`${label} requires an HTTP origin without credentials, path, query, or fragment`,
		);
	return url.origin;
}

export function webOrigin(): string {
	return validateOrigin(test.info().project.use.baseURL, "project baseURL");
}

export function configuredOrigin(
	name:
		| "E2E_API_URL"
		| "E2E_MAIL_API_URL"
		| "E2E_SMTP_HTTP_URL"
		| "E2E_PUBLIC_ZERO_URL"
		| "E2E_NTFY_URL",
): string {
	return validateOrigin(process.env[name], name);
}

const surface = (page: Page) => page.getByTestId("settings-surface");

// Settings is a destination on both platforms (desktop sidebar footer; on
// phones, the workspace switcher atop the Lists tab), never inlined into the
// landing. One seam so a shell change costs one edit instead of thirty.
// Attribute selectors, not roles: role locators skip aria-hidden nodes whenever
// a Radix modal surface is open. Idempotent, so a caller that reached settings
// its own way can still route through it.
export async function goToSettings(page: Page): Promise<void> {
	if (!(await surface(page).count())) {
		// By viewport, not by probing: right after a reload the shell may not be
		// mounted yet, and an instant visibility check would pick the wrong path.
		if ((page.viewportSize()?.width ?? 1280) >= 768)
			await page.getByTestId("nav-settings").click();
		else {
			await openMobileLists(page);
			await openWorkspaceSwitcher(page);
			await page.getByTestId("switcher-settings").click();
		}
	}
	await expect(surface(page)).toBeVisible();
}

// Phones: the list index, create-list form, views and dashboards live on the
// Lists tab; Today is the landing.
export async function openMobileLists(page: Page): Promise<void> {
	await page.getByTestId("nav-tab-lists").click();
	await expect(page.getByTestId("nav-tab-lists")).toHaveAttribute(
		"aria-current",
		"page",
	);
	// Attached, not visible: with no lists yet the index has no height.
	await expect(page.getByTestId("list-index")).toHaveCount(1);
}

export async function openAdvancedSection(
	page: Page,
	section: "views" | "dashboards",
): Promise<void> {
	if ((page.viewportSize()?.width ?? 1280) >= 768) return;
	await openMobileLists(page);
	const toggle = page.locator(
		`section[data-nav-group="${section}"] > button[aria-expanded]`,
	);
	await expect(toggle).toBeVisible();
	if ((await toggle.getAttribute("aria-expanded")) === "false")
		await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

export async function openWorkspaceSwitcher(page: Page): Promise<void> {
	// On phones the switcher heads the Lists block, not Today.
	if (
		(page.viewportSize()?.width ?? 1280) < 768 &&
		(await page.getByTestId("workspace-switcher").count()) === 0
	)
		await openMobileLists(page);
	// A menu still animating closed would swallow the click and toggle back.
	await expect(page.getByTestId("switcher-settings")).toHaveCount(0);
	await page.getByTestId("workspace-switcher").click();
	await expect(page.getByTestId("switcher-settings")).toBeVisible();
}

// Members management sits inside the switcher, and only for a shared workspace.
export async function openMembers(page: Page): Promise<void> {
	await openWorkspaceSwitcher(page);
	await page.getByTestId("manage-members").click();
	await expect(page.getByTestId("members-panel")).toBeVisible();
}

export function workspaceOption(page: Page, name: string): Locator {
	return page
		.getByTestId("workspace-option")
		.filter({ has: page.getByText(name, { exact: true }) });
}

// Waits for the workspace to sync: its option only renders once the row has
// arrived, and an open menu re-renders when it does.
export async function switchWorkspace(page: Page, name: string): Promise<void> {
	await openWorkspaceSwitcher(page);
	await workspaceOption(page, name).click();
	await expect(page.getByTestId("switcher-settings")).toHaveCount(0);
	await expect(page.getByTestId("workspace-switcher")).toContainText(name);
}

// Desktop: switch to the seeded shared workspace and open its seeded list. By
// name, not position: other specs add lists to the same workspace, and sidebar
// order would open whichever of theirs sorts first. Waits for the membership to
// sync: the option only renders once the workspace row has arrived.
export async function openShared(page: Page): Promise<void> {
	await openWorkspaceSwitcher(page);
	await page
		.locator('[data-testid="workspace-option"][data-workspace-kind="shared"]')
		.first()
		.click();
	await expect(page.getByTestId("switcher-settings")).toHaveCount(0);
	await expect(page.getByTestId("workspace-switcher")).not.toContainText(
		"'s space",
	);
	await page
		.locator('nav[aria-label="Lists"] [data-list-id]')
		.filter({ hasText: /^Shared list$/ })
		.click();
}

// Leaves settings for where it was opened: the landing on desktop, the Lists tab
// on phones (goToSettings goes through it), which is where each keeps its
// create-list entry. The in-surface control exists on both platforms, so it
// needs no viewport branch. Idempotent for the same reason as above.
export async function leaveSettings(page: Page): Promise<void> {
	if (await surface(page).count()) {
		await page.getByTestId("settings-back").click();
	}
	await expect(surface(page)).toHaveCount(0);
}

const PASSWORD = "pw-123456";
const SIGNUP_TIMEOUT = 30_000;

// UUIDs keep accounts distinct across workers, shards, and repeated runs.
export function uniqueEmail(prefix: string): string {
	return `${prefix}-${randomUUID()}@example.test`;
}

// Context-bound requests share the browser's cookie jar, including for contexts
// created manually without a baseURL. Sign in explicitly after the neutral signup response.
export async function signUp(page: Page, email: string): Promise<string> {
	const origin = webOrigin();
	const correlation =
		process.env.NODE_ENV === "test" &&
		process.env.DITERO_E2E_SIGNUP_TRANSPORT === "1"
			? randomUUID()
			: undefined;
	const started = performance.now();
	let sequence = 0;
	const record = (event: "start" | "failure") => {
		if (!correlation) return;
		console.warn(
			"[e2e-signup-client]",
			JSON.stringify({
				correlation,
				sequence: ++sequence,
				event,
				pid: process.pid,
				role: "test-worker",
				wallTime: new Date().toISOString(),
				timeMs: performance.now() - started,
			}),
		);
	};
	record("start");
	const response = await page.request
		.post(`${origin}/api/auth/sign-up/email`, {
			headers: {
				Origin: origin,
				...(correlation ? { "X-Ditero-E2E-Transport-ID": correlation } : {}),
			},
			data: { email, password: PASSWORD, name: email.split("@")[0] },
		})
		.catch((error: unknown) => {
			record("failure");
			throw error;
		});
	expect(response.ok(), `signup failed with status ${response.status()}`).toBe(
		true,
	);
	const signedIn = await page.request.post(`${origin}/api/auth/sign-in/email`, {
		headers: { Origin: origin },
		data: { email, password: PASSWORD },
	});
	expect(signedIn.ok(), `sign-in failed with status ${signedIn.status()}`).toBe(
		true,
	);
	const body: { user?: { id?: unknown } } = await signedIn.json();
	const userId = body.user?.id;
	expect(typeof userId).toBe("string");
	if (typeof userId !== "string" || !userId)
		throw new Error("sign-in response is missing a user id");
	await page.goto(origin);
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
	await waitWorkspaceReady(page);
	return userId;
}

export function passwordConfirmation(page: Page): Locator {
	return page.getByRole("dialog", { name: "Confirm your password" });
}

export async function confirmPassword(page: Page): Promise<void> {
	const dialog = passwordConfirmation(page);
	await dialog.getByLabel("Current password").fill(PASSWORD);
	await dialog.getByRole("button", { name: "Continue", exact: true }).click();
}

// The proof cookie lands in the jar the page shares with this request.
export async function confirmByRequest(
	request: APIRequestContext,
	action: FactorAction,
	options: { password?: string; grantId?: string } = {},
): Promise<void> {
	const origin = webOrigin();
	const response = await request.post(
		`${origin}/api/auth/confirm-sign-in-factor`,
		{
			headers: { Origin: origin },
			data: { action, password: PASSWORD, ...options },
		},
	);
	expect(response.status(), await response.text()).toBe(200);
}

// The workspace switcher names the active workspace only once the workspace
// query has synced, so its id is the seam between "shell mounted" and "data
// usable". Any active workspace counts, personal or shared.
export async function waitWorkspaceReady(page: Page): Promise<void> {
	// Phones show no switcher on the tab roots; their header carries the id.
	const phone = (page.viewportSize?.()?.width ?? 1280) < 768;
	await expect(
		page.getByTestId(phone ? "phone-header" : "workspace-switcher"),
	).toHaveAttribute("data-workspace-id", /.+/, { timeout: SIGNUP_TIMEOUT });
}

// A task row's title lives on its checkbox; the open control is named "Open
// details", so the row is found through the checkbox that names it. Covers top
// rows and expanded subtasks alike.
export async function openDetails(page: Page, title: string): Promise<void> {
	await page
		.getByTestId("list")
		.locator("[data-kbd-row], li")
		.filter({ has: page.getByRole("checkbox", { name: title, exact: true }) })
		.last()
		.getByRole("button", { name: "Open details" })
		.first()
		.click();
}

// Desktop sidebar list/view nav: scopes clicks away from the mobile index and
// the create-list controls that share their labels with list titles.
export function sidebarLists(page: Page): Locator {
	return page.getByRole("navigation", { name: "Lists" });
}

// The detail's summary shows only the properties a task has; the rest appear
// once "Add details" is pressed, which is a no-op when they already are.
export async function revealDetails(scope: Page | Locator): Promise<void> {
	// Decide only once the detail has rendered; an early isVisible() is a no-op.
	await expect(scope.getByTestId("task-detail-title").first()).toBeVisible();
	const reveal = scope.getByTestId("task-add-details");
	if (await reveal.isVisible()) await reveal.click();
}

// The task detail's due date is a popover with a typed field; the typed field
// accepts an ISO day key, which keeps callers locale-independent. The popover
// is portaled, so it is found on the page, not inside the detail.
export async function setDueDate(
	page: Page,
	detail: Locator,
	date: string,
): Promise<void> {
	await revealDetails(detail);
	await detail.getByTestId("due-picker").click();
	const input = page.getByTestId("due-picker-input");
	await input.fill(date);
	await input.press("Enter");
	await expect(page.getByTestId("due-picker-content")).toHaveCount(0);
}

// Repeat, reminder, focus, files and move live behind "More options". Its open
// state is remembered per session, so this only clicks when it is closed.
export async function openMoreOptions(detail: Locator): Promise<void> {
	const toggle = detail.getByTestId("task-more-toggle");
	if ((await toggle.getAttribute("aria-expanded")) !== "true")
		await toggle.click();
	await expect(detail.getByTestId("task-more")).toBeVisible();
}

// Picks an option from a ui Select (Radix). The listbox is portaled, so the
// option is found on the page, and waiting for it to close keeps the next
// action from landing on the dismiss guard.
export async function chooseOption(
	page: Page,
	trigger: Locator,
	name: string,
): Promise<void> {
	await trigger.click();
	await page.getByRole("option", { name, exact: true }).click();
	await expect(page.getByRole("listbox")).toHaveCount(0);
}

// Use this instead of `page.route(..., { times: 1 })`. Playwright stops
// intercepting after the last one-time route, and a request the page sends at
// that moment can hang in Chromium 149 (#1503).
export async function routeOnce(
	page: Page,
	url: Parameters<Page["route"]>[0],
	handler: (route: Route, request: Request) => unknown,
): Promise<void> {
	let used = false;
	await page.route(url, async (route, request) => {
		if (used) return route.fallback();
		used = true;
		await handler(route, request);
	});
}

// The service worker serves the built app from here on, also without a network.
export async function cachePublicShell(page: Page) {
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

// Names of this origin's Zero databases whose stored chunks contain `text`.
export function replicasContaining(
	page: Page,
	text: string,
): Promise<string[]> {
	return page.evaluate(async (needle) => {
		const found: string[] = [];
		for (const { name } of await indexedDB.databases()) {
			if (!name?.startsWith("rep:zero-")) continue;
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const request = indexedDB.open(name);
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			const rows = await new Promise<unknown[]>((resolve, reject) => {
				const request = db.transaction("chunks").objectStore("chunks").getAll();
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			db.close();
			if (JSON.stringify(rows).includes(needle)) found.push(name);
		}
		return found;
	}, text);
}
