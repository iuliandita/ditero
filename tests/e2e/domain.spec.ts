import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { Pool } from "pg";
import { CONTENT_LIMITS } from "../../src/domain/content-limits.ts";
import {
	goToSettings,
	openDetails,
	openMobileLists,
	openMoreOptions,
	openShared,
	revealDetails,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

// Task 10 cluster: NLP quick-add and drag reorder. Task 11 extends this file
// with the rest of the domain matrix (kinds, templates, a11y, isolation).
//
// Live cross-client sync is exercised with two browser contexts, sometimes the
// same user (personal/shared workspace) and sometimes two distinct users (the
// isolation scenario). The signup rate limit is relaxed under the e2e harness
// (DITERO_E2E, see src/auth/security.ts), so per-test signups are unconstrained.

const SHARED_WORKSPACE_ID = "w_shared_e2e";
const PASSWORD = "pw-123456";

async function signIn(page: Page, email: string): Promise<void> {
	await page.goto("/");
	await page.getByTestId("email").fill(email);
	await page.getByTestId("password").fill(PASSWORD);
	await page.getByTestId("signin").click();
	await expect(page.getByTestId("workspace")).toBeVisible({ timeout: 15000 });
}

async function joinShared(userId: string): Promise<void> {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			`insert into membership (id, user_id, workspace_id, role)
			 values ($1, $2, $3, 'member')`,
			[crypto.randomUUID(), userId, SHARED_WORKSPACE_ID],
		);
	} finally {
		await pool.end();
	}
}

// Vertical order of two task rows in the open list: true when Beta sits above
// Alpha. Scoped to the list surface -- a bare page-wide name locator is a
// strict-mode violation waiting for a second element carrying the same text.
async function betaAboveAlpha(page: Page): Promise<boolean> {
	return isAbove(page.getByTestId("list"), "Beta", "Alpha");
}

// Vertical order of two list-index rows: true when Zeta sits above Shared list.
async function zetaAboveShared(page: Page): Promise<boolean> {
	return isAbove(page.getByTestId("list-index"), "Zeta", "Shared list");
}

// Desktop sidebar list nav (aria-label "Lists") — scopes list-open clicks away
// from the create-list kind pills, which share their labels with list titles.
function sidebarLists(page: Page): Locator {
	return page.getByRole("navigation", { name: "Lists" });
}

// The personal workspace is provisioned in a post-signup hook and reaches the
// client via sync, so its name button appears a beat after the app shell. Wait
// for it before writing: an empty active workspace id makes list.create reject.
async function createListDesktop(
	page: Page,
	name: string,
	kindLabel?: string,
): Promise<void> {
	await waitWorkspaceReady(page);
	await page.getByTestId("create-list-open").click();
	await page.getByTestId("new-list").fill(name);
	if (kindLabel)
		await page.getByRole("button", { name: kindLabel, exact: true }).click();
	await page.getByTestId("new-list-submit").click();
	await expect(
		sidebarLists(page).getByRole("button", { name, exact: true }).first(),
	).toBeVisible({ timeout: 15000 });
}

async function openListDesktop(page: Page, name: string): Promise<void> {
	await sidebarLists(page)
		.getByRole("button", { name, exact: true })
		.last()
		.click();
	await expect(page.getByTestId("list")).toBeVisible();
}

async function backToIndexDesktop(page: Page): Promise<void> {
	// The home view's sidebar row lands on the home surface.
	await sidebarLists(page)
		.getByRole("button", { name: "Today", exact: true })
		.click();
	await expect(page.getByTestId("create-list-open")).toBeVisible();
}

async function addTask(page: Page, title: string): Promise<void> {
	await page.getByTestId("new-task").fill(title);
	await page.getByTestId("new-task-submit").click();
	await expect(
		page.getByTestId("list").getByText(title, { exact: true }),
	).toBeVisible({ timeout: 15000 });
}

// True when `above` sits higher on the page than `below` (smaller y).
async function isAbove(
	scope: Locator,
	above: string,
	below: string,
): Promise<boolean> {
	const a = await scope.getByText(above, { exact: true }).boundingBox();
	const b = await scope.getByText(below, { exact: true }).boundingBox();
	return a != null && b != null ? a.y < b.y : false;
}

// Gate per design 2.14: zero serious/critical violations. Moderate/minor are
// logged for visibility but do not fail the merge.
async function expectNoSeriousA11y(page: Page, surface: string): Promise<void> {
	// Freeze animations so axe samples the settled frame, not a mid-fade opacity
	// (a half-faded sheet reads secondary text as lighter than its real token).
	await page.addStyleTag({
		content:
			"*,*::before,*::after{animation:none!important;transition:none!important}",
	});
	const { violations } = await new AxeBuilder({ page }).analyze();
	const serious = violations.filter(
		(v) => v.impact === "serious" || v.impact === "critical",
	);
	const minor = violations.filter(
		(v) => v.impact !== "serious" && v.impact !== "critical",
	);
	if (minor.length > 0)
		console.log(
			`a11y[${surface}] moderate/minor:`,
			minor.map((v) => v.id).join(", "),
		);
	if (serious.length > 0)
		console.error(
			`a11y[${surface}] serious/critical:`,
			JSON.stringify(
				serious.map((v) => ({ id: v.id, nodes: v.nodes.length })),
				null,
				2,
			),
		);
	expect(serious, `serious/critical a11y violations on ${surface}`).toEqual([]);
}

test("quick-add chips + drag reorder sync across clients", async ({
	browser,
}) => {
	const a = await browser.newContext();
	const b = await browser.newContext();
	const pa = await a.newPage();
	const pb = await b.newPage();

	const email = uniqueEmail("cara");
	const userId = await signUp(pa, email);
	await joinShared(userId);
	await signIn(pb, email);

	await openShared(pa);
	await openShared(pb);
	await expect(pa.getByTestId("new-task")).toBeVisible({ timeout: 15000 });
	await expect(pb.getByTestId("new-task")).toBeVisible({ timeout: 15000 });

	// --- Drag reorder ---
	for (const titleText of ["Alpha", "Beta"]) {
		await pa.getByTestId("new-task").fill(titleText);
		await pa.getByTestId("new-task-submit").click();
	}
	await expect(
		pb.getByTestId("list").getByText("Beta", { exact: true }),
	).toBeVisible({ timeout: 15000 });
	expect(await betaAboveAlpha(pa)).toBe(false);

	// Drag Alpha's grip handle down onto Beta. Intermediate pointer steps clear
	// the sensor's activation distance; only the dragged row's sortKey is written
	// and the synced-query re-sort drives the new order (design 2.8).
	const grip = await pa.getByTestId("task-drag").first().boundingBox();
	const beta = await pa
		.getByTestId("list")
		.getByText("Beta", { exact: true })
		.boundingBox();
	if (!grip || !beta) throw new Error("missing drag targets");
	await pa.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
	await pa.mouse.down();
	await pa.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 12, {
		steps: 6,
	});
	await pa.mouse.move(beta.x + beta.width / 2, beta.y + beta.height * 0.75, {
		steps: 15,
	});
	await pa.mouse.move(beta.x + beta.width / 2, beta.y + beta.height * 0.95, {
		steps: 5,
	});
	await pa.mouse.up();

	await expect.poll(() => betaAboveAlpha(pa), { timeout: 15000 }).toBe(true);
	await expect.poll(() => betaAboveAlpha(pb), { timeout: 15000 }).toBe(true);

	// --- NLP quick-add through the visible mobile capture entry ---
	await pa.setViewportSize({ width: 375, height: 812 });
	await pa.getByRole("button", { name: "Quick add", exact: true }).click();
	const quickInput = pa.getByTestId("quickadd-input");
	await expect(pa.getByTestId("quickadd-sheet")).toHaveCSS("opacity", "1");
	const emptyBounds = await quickInput.boundingBox();
	await quickInput.fill("milk ~Missing list");
	await expect(pa.locator("#quickadd-list-reason")).toHaveText(
		"No list named Missing",
	);
	await expect(pa.getByTestId("quickadd-submit")).toBeDisabled();
	await quickInput.fill("milk ~Shared list");
	await expect(pa.getByTestId("chip-list")).toContainText("~Shared list");
	await quickInput.fill("milk tomorrow p2 #store");
	const parsedBounds = await quickInput.boundingBox();
	expect(parsedBounds?.y).toBe(emptyBounds?.y);
	await expect(pa.getByTestId("chip-date")).toBeVisible();
	await expect(pa.getByTestId("chip-priority")).toHaveText("P2 Medium");
	await expect(pa.getByTestId("chip-label")).toBeVisible();
	const metadata = await pa.getByTestId("quickadd-metadata").boundingBox();
	for (const chip of await pa.locator('[data-testid^="chip-"]').all()) {
		const bounds = await chip.boundingBox();
		expect(
			bounds &&
				metadata &&
				bounds.y >= metadata.y &&
				bounds.y + bounds.height <= metadata.y + metadata.height,
		).toBeTruthy();
	}

	await pa.getByTestId("quickadd-submit").click();
	await expect(
		pa
			.getByRole("button", { name: "Choose a list" })
			.getByText("Added to Shared list"),
	).toBeVisible();
	await pa.keyboard.press("Escape"); // sheet stays open for serial entry

	await expect(pa.getByText("milk", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	await expect(pa.getByText("store", { exact: true })).toBeVisible();
	await expect(pa.getByLabel("Priority: P2 Medium")).toBeVisible();

	// --- Mobile list-index reorder (same wiring, list.update sortKey) ---
	await expect(
		pa.getByRole("heading", { name: "Shared list", level: 1 }),
	).toHaveCount(1);
	await expect(pa.getByRole("button", { name: "Back to lists" })).toHaveCount(
		1,
	);
	await expect
		.poll(async () => {
			const titles = await pa.getByText("Shared list", { exact: true }).all();
			return (
				await Promise.all(titles.map((title) => title.isVisible()))
			).filter(Boolean).length;
		})
		.toBe(1);
	await pa.getByLabel("Back to lists").click();
	await expect(pa.getByTestId("list-index")).toBeVisible();
	await pa.getByRole("button", { name: "New list" }).click();
	await pa.getByTestId("new-list").fill("Zeta");
	await pa.getByTestId("new-list-submit").click();
	// The optimistic row can appear before the sheet finishes closing and
	// returns focus to its trigger. Wait before placing focus on a drag grip.
	await expect(
		pa.getByRole("dialog", { name: "New list", exact: true }),
	).toHaveCount(0);
	await expect(
		pa.getByRole("button", { name: "New list", exact: true }),
	).toBeFocused();
	await expect(
		pa.getByTestId("list-index").getByText("Zeta", { exact: true }),
	).toBeVisible({ timeout: 15000 });
	// The new list synced to the other client.
	await expect(sidebarLists(pb).getByText("Zeta", { exact: true })).toBeVisible(
		{ timeout: 15000 },
	);
	expect(await zetaAboveShared(pa)).toBe(false);

	// Keyboard reorder (a11y path): lift Shared list's grip, move below Zeta,
	// then drop through the same list.update sortKey path.
	const listIndex = pa.getByTestId("list-index");
	const sharedRow = listIndex.getByRole("listitem").filter({
		has: pa.getByRole("button", { name: "Shared list", exact: true }),
	});
	const sharedGrip = sharedRow.getByTestId("list-drag");
	const sharedId = await sharedRow
		.getByRole("button", { name: "Shared list", exact: true })
		.getAttribute("data-list-id");
	const zetaId = await listIndex
		.getByRole("button", { name: "Zeta", exact: true })
		.getAttribute("data-list-id");
	if (!sharedId || !zetaId) throw new Error("missing list reorder ids");
	const announcement = listIndex.getByRole("status");
	await sharedGrip.focus();
	await expect(sharedGrip).toBeFocused();
	await pa.keyboard.press("Space");
	await expect(sharedGrip).toHaveAttribute("aria-pressed", "true");
	// The pickup announcement may already have advanced to the initial
	// self-target announcement; both identify the item that was lifted.
	await expect
		.poll(async () =>
			[
				`Picked up draggable item ${sharedId}.`,
				`Draggable item ${sharedId} was moved over droppable area ${sharedId}.`,
			].includes((await announcement.textContent()) ?? ""),
		)
		.toBe(true);
	await pa.keyboard.press("ArrowDown");
	await expect(announcement).toHaveText(
		`Draggable item ${sharedId} was moved over droppable area ${zetaId}.`,
	);
	await pa.keyboard.press("Space");
	await expect(announcement).toHaveText(
		`Draggable item ${sharedId} was dropped over droppable area ${zetaId}`,
	);

	await expect.poll(() => zetaAboveShared(pa), { timeout: 15000 }).toBe(true);
	await expect
		.poll(() => isAbove(sidebarLists(pb), "Zeta", "Shared list"), {
			timeout: 15000,
		})
		.toBe(true);
});

// --- Scenario 1: shopping starter renders category-grouped (phone viewport) ---
test("shopping list from starter renders category-grouped (mobile)", async ({
	browser,
}) => {
	const ctx = await browser.newContext({
		viewport: { width: 375, height: 812 },
	});
	const page = await ctx.newPage();
	await signUp(page, uniqueEmail("shop"));
	await waitWorkspaceReady(page);

	// Mobile create-list lives in a bottom sheet on the Lists tab; pick the
	// shopping starter.
	await openMobileLists(page);
	await page.getByRole("button", { name: "New list" }).click();
	await page.locator('[data-slot="select-trigger"]').nth(1).click();
	await page
		.getByRole("option", { name: "Shopping list", exact: true })
		.click();
	await page.getByTestId("new-list-submit").click();

	await page
		.getByRole("button", { name: "Shopping list", exact: true })
		.first()
		.click();
	const list = page.getByTestId("list");
	await expect(list.getByText("Milk", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	// Category headers group the starter items (design 2.16 shopping kind).
	for (const category of ["Dairy", "Bakery", "Produce", "Meat", "Pantry"]) {
		await expect(list.getByText(category, { exact: true })).toBeVisible();
	}
	await ctx.close();
});

// --- Scenario 3: complete on A strikes, settles into the group, syncs to B ---
test("complete on A strikes, settles into the completed group and syncs to B", async ({
	browser,
}) => {
	const email = uniqueEmail("sink");
	const a = await browser.newContext();
	const b = await browser.newContext();
	const pa = await a.newPage();
	const pb = await b.newPage();
	await signUp(pa, email);
	await signIn(pb, email); // same user, second device -> shares personal lists

	await createListDesktop(pa, "SinkList");
	await openListDesktop(pa, "SinkList");
	await addTask(pa, "Keep open");
	await addTask(pa, "Finish me");

	await openListDesktop(pb, "SinkList");
	const listA = pa.getByTestId("list");
	const listB = pb.getByTestId("list");
	await expect(listB.getByText("Finish me", { exact: true })).toBeVisible({
		timeout: 15000,
	});

	await listA.getByRole("checkbox", { name: "Finish me" }).check();
	// A: the strike is a pseudo-element scaled in from 0; measure it, not the class.
	// The title text sits in a <bdi>; the strike is drawn by its wrapping span.
	await expect
		.poll(() =>
			listA
				.getByText("Finish me", { exact: true })
				.evaluate(
					(el) =>
						getComputedStyle(
							el.tagName === "BDI" ? (el.parentElement ?? el) : el,
							"::after",
						).scale,
				),
		)
		.toMatch(/^1( 1)?$/);
	// A: after the settle delay the row leaves the open rows for the group.
	const sectionA = listA.getByTestId("completed-section");
	await expect(sectionA).toHaveText(/1 item completed/, { timeout: 15000 });
	await expect(sectionA).toHaveAttribute("aria-expanded", "false");
	await expect(
		listA.getByRole("checkbox", { name: "Keep open" }),
	).toBeVisible();
	await expect(listA.getByRole("checkbox", { name: "Finish me" })).toHaveCount(
		0,
	);
	// B: same completed state within the sync budget.
	await expect(listB.getByTestId("completed-section")).toHaveText(
		/1 item completed/,
		{ timeout: 15000 },
	);
	await sectionA.click();
	await expect(
		listA.getByRole("checkbox", { name: "Finish me" }),
	).toBeChecked();
	expect(await isAbove(listA, "Keep open", "Finish me")).toBe(true);
	await pa.setViewportSize({ width: 375, height: 812 });
	await expect
		.poll(async () => {
			const open = await listA
				.getByRole("checkbox", { name: "Keep open" })
				.boundingBox();
			const completed = await listA
				.getByRole("checkbox", { name: "Finish me" })
				.boundingBox();
			if (!open || !completed)
				throw new Error("Missing mobile task checkboxes");
			return Math.abs(open.x - completed.x);
		})
		.toBeLessThanOrEqual(1);
	await a.close();
	await b.close();
});

// --- Scenario 5: subtask add + parent progress; no depth-2 affordance ---
test("subtask add + parent progress; depth-2 affordance absent", async ({
	browser,
}) => {
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await signUp(page, uniqueEmail("sub"));

	await createListDesktop(page, "SubList");
	await openListDesktop(page, "SubList");
	await addTask(page, "Parent");
	const list = page.getByTestId("list");

	await openDetails(page, "Parent");
	const detail = page.getByRole("dialog");
	for (const child of ["Child A", "Child B"]) {
		await detail.getByPlaceholder("Add subtask").fill(child);
		await detail.getByPlaceholder("Add subtask").press("Enter");
		await expect(detail.getByText(child, { exact: true })).toBeVisible();
	}
	// Focus is in a field; Escape would only leave it. Close explicitly.
	await detail.getByTestId("task-detail-close").click();
	await expect(detail).toBeHidden();

	// Parent row shows aggregate progress; completing one subtask advances it.
	await expect(list.getByText("0/2", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	await list.getByRole("button", { name: "Expand subtasks" }).click();
	await list.getByRole("checkbox", { name: "Child A" }).check();
	await expect(list.getByText("1/2", { exact: true })).toBeVisible({
		timeout: 15000,
	});

	// A subtask's own detail offers no further nesting (subtasks are one level).
	await openDetails(page, "Child A");
	const subDetail = page.getByRole("dialog");
	await expect(subDetail.getByLabel("Task title")).toBeVisible();
	await expect(subDetail.getByPlaceholder("Add subtask")).toHaveCount(0);
	await ctx.close();
});

// --- Scenario 6: save-as-template then create-from-template reproduces items ---
test("save list as template then create-from-template reproduces items", async ({
	browser,
}) => {
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await signUp(page, uniqueEmail("tmpl"));

	const listName = `Recipe-${Date.now()}`;
	await createListDesktop(page, listName);
	await openListDesktop(page, listName);
	await addTask(page, "Flour");
	await addTask(page, "Sugar");

	await page.getByRole("button", { name: "List display options" }).click();
	await page.getByTestId("save-as-template").click();

	await backToIndexDesktop(page);
	await page.getByTestId("create-list-open").click();
	await page.locator('[data-slot="select-trigger"]').nth(1).click();
	await page.getByRole("option", { name: listName, exact: true }).click();
	const copyName = `Copy-${listName}`;
	await page.getByTestId("new-list").fill(copyName);
	await page.getByTestId("new-list-submit").click();

	// The entered name belongs to the copy; its tasks still come from the template.
	await expect(
		sidebarLists(page).getByRole("button", { name: copyName, exact: true }),
	).toHaveCount(1, { timeout: 15000 });
	await openListDesktop(page, copyName);
	const list = page.getByTestId("list");
	await expect(list.getByText("Flour", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	await expect(list.getByText("Sugar", { exact: true })).toBeVisible();
	await ctx.close();
});

// --- Scenario 6b: save-task-as-template then add-from-template in another list ---
test("save task as template then add it from another list", async ({
	browser,
}) => {
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await signUp(page, uniqueEmail("ttmpl"));

	const source = `Src-${Date.now()}`;
	const target = `Dst-${Date.now()}`;
	await createListDesktop(page, source);
	await createListDesktop(page, target);
	await openListDesktop(page, source);
	await addTask(page, "Water the plants");

	const list = page.getByTestId("list");
	await list
		.getByRole("button", { name: "Actions for Water the plants" })
		.click();
	await page.getByTestId("row-action-save-as-template").click();
	await expect(page.getByRole("menu")).toHaveCount(0);

	await backToIndexDesktop(page);
	await openListDesktop(page, target);
	await page.getByRole("button", { name: "List display options" }).click();
	await page.getByTestId("add-from-template").click();
	await page
		.getByRole("menuitem", { name: "Water the plants", exact: true })
		.click();

	await expect(
		page.getByTestId("list").getByText("Water the plants", { exact: true }),
	).toBeVisible({ timeout: 15000 });
	await ctx.close();
});

// --- Scenario 7: isolation regression across list/folder/label tables ---
async function personalWorkspaceId(userId: string): Promise<string> {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const rows = await pool.query<{ id: string }>(
			"select id from workspace where owner_id = $1 and kind = 'personal'",
			[userId],
		);
		const id = rows.rows[0]?.id;
		if (!id) throw new Error("personal workspace not found");
		return id;
	} finally {
		await pool.end();
	}
}

async function insertFolderAndLabel(
	workspaceId: string,
	folderName: string,
	labelName: string,
): Promise<void> {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			"insert into folder (id, workspace_id, name, sort_key) values ($1, $2, $3, 'a0')",
			[crypto.randomUUID(), workspaceId, folderName],
		);
		await pool.query(
			"insert into label (id, workspace_id, name, color) values ($1, $2, $3, 'gray')",
			[crypto.randomUUID(), workspaceId, labelName],
		);
	} finally {
		await pool.end();
	}
}

test("isolation: B never sees A's personal list, folder, or label", async ({
	browser,
}) => {
	const a = await browser.newContext();
	const b = await browser.newContext();
	const pa = await a.newPage();
	const pb = await b.newPage();
	const aId = await signUp(pa, uniqueEmail("iso-a"));
	const bId = await signUp(pb, uniqueEmail("iso-b"));
	await joinShared(aId);
	await joinShared(bId);

	const stamp = Date.now();
	const listName = `ASecretList-${stamp}`;
	const folderName = `ASecretFolder-${stamp}`;
	const labelName = `ASecretLabel-${stamp}`;
	const aWs = await personalWorkspaceId(aId);
	await insertFolderAndLabel(aWs, folderName, labelName);

	// A puts its list inside the folder, so the folder header renders for A.
	await reloadToIndex(pa);
	await pa.getByTestId("create-list-open").click();
	await pa.getByTestId("new-list").fill(listName);
	await pa.locator('[data-slot="select-trigger"]').first().click();
	await pa.getByRole("option", { name: folderName, exact: true }).click();
	await pa.getByTestId("new-list-submit").click();
	// Control: A sees its own folder header + list (scoped to the sidebar so the
	// folder-select's retained value doesn't double-match).
	await expect(
		sidebarLists(pa).getByText(folderName, { exact: true }),
	).toBeVisible({ timeout: 15000 });
	await expect(
		sidebarLists(pa).getByRole("button", { name: listName, exact: true }),
	).toBeVisible();

	// Both live in the shared workspace so B's client is subscribed and settled.
	await openShared(pa);
	await openShared(pb);
	await expect(pb.getByTestId("new-task")).toBeVisible({ timeout: 15000 });

	// B's synced queries never leak A's personal list/folder/label rows.
	await expect(pb.getByText(listName)).toHaveCount(0);
	await expect(pb.getByText(folderName)).toHaveCount(0);
	await expect(pb.getByText(labelName)).toHaveCount(0);
	await a.close();
	await b.close();
});

// A's folder is inserted after signup, so reload to let its folders query pick
// it up before it is selected in the create-list form.
async function reloadToIndex(page: Page): Promise<void> {
	await page.reload();
	await expect(page.getByTestId("create-list-open")).toBeVisible({
		timeout: 15000,
	});
	await waitWorkspaceReady(page);
}

// --- Step 2: axe on the four merge-gate surfaces ---
test("a11y: no serious/critical violations on core surfaces", async ({
	browser,
}) => {
	test.setTimeout(120000);
	const email = uniqueEmail("axe");
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await signUp(page, email);

	await expect(page.getByTestId("create-list-open")).toBeVisible();
	await expectNoSeriousA11y(page, "workspace index");

	const kinds: [string, string | undefined][] = [
		["Tasks board", undefined],
		["Project board", "Project"],
		["Shopping board", "Shopping"],
		["Checklist board", "Checklist"],
	];
	for (const [name, kindLabel] of kinds) {
		await createListDesktop(page, name, kindLabel);
	}
	for (const [name] of kinds) {
		await openListDesktop(page, name);
		await addTask(page, `${name} item`);
		await expectNoSeriousA11y(page, `list view (${name})`);
	}

	await openListDesktop(page, "Tasks board");
	await openDetails(page, "Tasks board item");
	await expect(page.getByRole("dialog")).toBeVisible();
	await expectNoSeriousA11y(page, "task detail");
	await page.keyboard.press("Escape");
	await ctx.close();

	// Quick-add sheet is a mobile (FAB) affordance.
	const mctx = await browser.newContext({
		viewport: { width: 375, height: 812 },
	});
	const mp = await mctx.newPage();
	await signIn(mp, email);
	await mp.getByRole("button", { name: "Quick add", exact: true }).click();
	await expect(mp.getByTestId("quickadd-input")).toBeVisible();
	await expectNoSeriousA11y(mp, "quick-add sheet");
	await mctx.close();
});

// Autocomplete from history: suggestions come from titles already synced to
// this client, so nothing new is fetched and nothing is offered that the user
// could not already read.
test("new-item field suggests earlier titles and fills on click", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("suggest"));
	await waitWorkspaceReady(page);
	await createListDesktop(page, "Pantry");
	await openListDesktop(page, "Pantry");
	await addTask(page, "Oat milk");
	await addTask(page, "Olive oil");

	const field = page.getByTestId("new-task");
	const listbox = page.getByTestId("title-suggestions");

	// Below the minimum query length nothing is offered. Paired with the
	// presence assertion below so this cannot pass for lack of any data.
	await field.fill("o");
	await expect(listbox).toBeHidden();

	await field.fill("oi");
	await expect(listbox).toBeVisible();
	const options = page.getByTestId("title-suggestion");
	await expect(options).toHaveCount(1);

	// The combobox markup only exists while the listbox is open, so the gate has
	// to run here rather than on the settled list surface.
	await expectNoSeriousA11y(page, "title suggestions");
	await options.first().click();
	await expect(field).toHaveValue("Olive oil");

	// Accepting must not immediately re-offer the text it just filled.
	await expect(listbox).toBeHidden();

	// And the filled value is ordinary input: submitting adds it like typed text.
	await page.getByTestId("new-task-submit").click();
	await expect(
		page.getByTestId("list").getByText("Olive oil", { exact: true }),
	).toHaveCount(2);
});

// #349: the task detail is a non-modal panel docked beside the list from lg.
function listRow(page: Page, title: string): Locator {
	return page
		.getByTestId("list")
		.locator("[data-kbd-nav]")
		.filter({ hasText: title })
		.first();
}

async function openPanel(page: Page, title: string): Promise<Locator> {
	await listRow(page, title).click();
	const panel = page.getByTestId("task-detail");
	await expect(panel.getByLabel("Task title")).toHaveValue(title);
	return panel;
}

async function listWithTasks(
	page: Page,
	prefix: string,
	titles: string[],
): Promise<void> {
	await signUp(page, uniqueEmail(prefix));
	await waitWorkspaceReady(page);
	await createListDesktop(page, prefix);
	await openListDesktop(page, prefix);
	for (const title of titles) await addTask(page, title);
}

// Measures the resolved boxes: a fixed panel that overlapped the list, or a
// list that never gave up the panel's width, both pass a class check.
test("task detail docks beside the list without covering it", async ({
	page,
}) => {
	await listWithTasks(page, "Docked", ["Measure me"]);
	const panel = await openPanel(page, "Measure me");
	const list = page.getByTestId("list");

	for (const { width, panelWidth, minList } of [
		{ width: 1280, panelWidth: 440, minList: 480 },
		{ width: 1024, panelWidth: 384, minList: 280 },
	]) {
		await page.setViewportSize({ width, height: 800 });
		// Polled on the end edge too: the panel slides in, so its first frames
		// sit a few pixels short of it.
		await expect
			.poll(async () => {
				const box = await panel.boundingBox();
				return box
					? [Math.round(box.width), Math.round(box.x + box.width)]
					: [];
			})
			.toEqual([panelWidth, width]);
		const p = await panel.boundingBox();
		const l = await list.boundingBox();
		expect(p).not.toBeNull();
		expect(l).not.toBeNull();
		if (!p || !l) return;
		// Flush against the end edge, full height.
		expect(Math.abs(width - (p.x + p.width))).toBeLessThanOrEqual(1);
		expect(p.height).toBeGreaterThanOrEqual(799);
		// The list sits wholly before the panel and stays a readable column.
		expect(l.x + l.width).toBeLessThanOrEqual(p.x + 1);
		expect(l.width).toBeGreaterThanOrEqual(minList);
	}
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
		1024,
	);
});

test("the list stays usable while the detail is open", async ({ page }) => {
	await listWithTasks(page, "Triage", ["First task", "Second task"]);
	const panel = await openPanel(page, "First task");
	// Focus moves into the panel on open.
	await expect(panel).toBeFocused();

	// Another row is still clickable and swaps the panel's task in place.
	await listRow(page, "Second task").click();
	await expect(panel.getByLabel("Task title")).toHaveValue("Second task");
	await expect(page.getByTestId("task-detail")).toHaveCount(1);
	await expect(panel).toBeFocused();

	// Escape closes and hands focus back to the row that opened it.
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(listRow(page, "Second task")).toBeFocused();
});

test("completing from the detail matches the rows, snackbar included", async ({
	page,
}) => {
	await listWithTasks(page, "Snacks", ["One-off", "Every day", "After"]);
	// A replaced snack animates out beside its successor; name the one meant.
	const snack = (text: string) =>
		page.getByTestId("snackbar").filter({ hasText: text });

	// One-off: the row's completion snackbar, and Undo reopens it.
	let panel = await openPanel(page, "One-off");
	await panel.getByTestId("task-detail-done").click();
	await expect(snack("Completed: One-off")).toBeVisible();
	await snack("Completed: One-off").getByTestId("snackbar-action").click();
	await expect(
		page.getByTestId("list").getByRole("checkbox", { name: "One-off" }),
	).not.toBeChecked({ timeout: 15000 });

	// Recurring: task.complete advances the occurrence, so no Undo is offered.
	panel = await openPanel(page, "Every day");
	await revealDetails(panel);
	await panel.getByTestId("due-picker").click();
	await page.getByTestId("due-pick-today").click();
	await openMoreOptions(panel);
	await panel.getByTestId("recurrence-enable").click();
	await expect(panel.getByTestId("recurrence-editor")).toBeVisible();
	await panel.getByTestId("task-detail-done").click();
	await expect(snack("Completed: Every day")).toBeVisible();
	await expect(
		snack("Completed: Every day").getByTestId("snackbar-action"),
	).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();

	// A completed one-off leaves the open rows; closing hands focus to the row
	// that followed it rather than dropping it on the page.
	panel = await openPanel(page, "One-off");
	await panel.getByTestId("task-detail-done").click();
	await expect(snack("Completed: One-off")).toBeVisible();
	await panel.getByTestId("task-detail-close").click();
	await expect(panel).toBeHidden();
	await expect(listRow(page, "Every day")).toBeFocused();
});

test("moving from the detail offers Undo that puts the task back", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("moves"));
	await waitWorkspaceReady(page);
	await createListDesktop(page, "Work");
	await createListDesktop(page, "Home");
	await openListDesktop(page, "Home");
	for (const title of ["Pack bag", "Stay put"]) await addTask(page, title);

	const panel = await openPanel(page, "Pack bag");
	await openMoreOptions(panel);
	await panel.getByRole("combobox", { name: "Move to list" }).click();
	await page.getByRole("option", { name: "Work", exact: true }).click();

	const snackbar = page.getByTestId("snackbar");
	await expect(snackbar).toContainText("Moved to Work: Pack bag");
	await expect(panel).toBeHidden();
	const list = page.getByTestId("list");
	await expect(list.getByText("Pack bag", { exact: true })).toHaveCount(0, {
		timeout: 15000,
	});
	// The task left, so focus goes to the row after it.
	await expect(listRow(page, "Stay put")).toBeFocused();

	await snackbar.getByTestId("snackbar-action").click();
	await expect(list.getByText("Pack bag", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	// Back where it was (its old sort key), above the task that stayed.
	await expect
		.poll(async () => {
			const moved = await listRow(page, "Pack bag").boundingBox();
			const stayed = await listRow(page, "Stay put").boundingBox();
			return moved && stayed ? moved.y < stayed.y : null;
		})
		.toBe(true);
});

test("detail controls reach 44px on a touch screen", async ({ browser }) => {
	const ctx = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true,
	});
	const page = await ctx.newPage();
	await signUp(page, uniqueEmail("touch"));
	await waitWorkspaceReady(page);
	await openMobileLists(page);
	await page.getByRole("button", { name: "New list" }).click();
	await page.locator('[data-slot="select-trigger"]').nth(1).click();
	await page
		.getByRole("option", { name: "Shopping list", exact: true })
		.click();
	await page.getByTestId("new-list-submit").click();
	await page
		.getByRole("button", { name: "Shopping list", exact: true })
		.first()
		.click();
	await page
		.getByTestId("list")
		.getByRole("button", { name: "Milk", exact: true })
		.click();
	const sheet = page.getByTestId("task-detail");
	await expect(sheet.getByLabel("Task title")).toBeVisible();

	const add = await sheet.getByTestId("task-add-details").boundingBox();
	expect(add?.height ?? 0, "task-add-details").toBeGreaterThanOrEqual(44);
	await revealDetails(sheet);

	for (const id of [
		"due-picker",
		"task-priority",
		"assignee-open",
		"task-labels",
		"subtask-add",
		"task-more-toggle",
		"task-detail-close",
	]) {
		const box = await sheet.getByTestId(id).boundingBox();
		expect(box, id).not.toBeNull();
		expect(box?.height ?? 0, id).toBeGreaterThanOrEqual(44);
	}
	await ctx.close();
});

test("the detail title is not selected on open and saves on Enter", async ({
	page,
}) => {
	await listWithTasks(page, "Titles", ["Keep me"]);
	const panel = await openPanel(page, "Keep me");
	const title = panel.getByLabel("Task title");
	await expect(title).not.toBeFocused();
	expect(
		await title.evaluate(
			(el: HTMLInputElement) =>
				(el.selectionEnd ?? 0) - (el.selectionStart ?? 0),
		),
	).toBe(0);

	await title.click();
	await title.press("End");
	await title.pressSequentially(" safe");
	await title.press("Enter");
	await expect(listRow(page, "Keep me safe")).toBeVisible({ timeout: 15000 });
	await expect(title).toBeFocused();

	// Escape on a dirty title cancels the edit and keeps the panel open.
	await title.pressSequentially(" oops");
	await title.press("Escape");
	await expect(title).toHaveValue("Keep me safe");
	await expect(panel).toBeVisible();

	// Crossing the lg breakpoint swaps panel and sheet; the unsaved edit and
	// the caret come along.
	await title.pressSequentially(" draft");
	await page.setViewportSize({ width: 800, height: 900 });
	const sheetTitle = page.getByTestId("task-detail").getByLabel("Task title");
	await expect(sheetTitle).toHaveValue("Keep me safe draft");
	await expect(sheetTitle).toBeFocused();
	await page.setViewportSize({ width: 1280, height: 720 });
	await expect(title).toHaveValue("Keep me safe draft");
	await title.press("Enter");
	await expect(listRow(page, "Keep me safe draft")).toBeVisible({
		timeout: 15000,
	});
});

test("closing a title draft after a synced rename keeps it open until resolved", async ({
	page,
}) => {
	await listWithTasks(page, "title-conflict", ["Original title"]);
	const taskId = await listRow(page, "Original title").getAttribute(
		"data-task-id",
	);
	expect(taskId).toBeTruthy();
	const panel = await openPanel(page, "Original title");
	const title = panel.getByRole("textbox", { name: "Task title", exact: true });
	await title.fill("Draft title");
	await expect(title).toBeFocused();
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query("update task set title = $1 where id = $2", [
			"Synced title",
			taskId,
		]);
		await expect(listRow(page, "Synced title")).toBeVisible({ timeout: 15000 });
		await panel.getByTestId("task-detail-close").click();
		await expect(panel).toBeVisible();
		await expect(title).toBeFocused();
		await expect(title).toHaveValue("Draft title");
		await expect(panel.getByRole("alert")).toHaveText(
			"The saved title changed while you were editing.",
		);
		await expect(listRow(page, "Synced title")).toBeVisible();
		await panel.getByRole("button", { name: "Replace saved title" }).click();
		await expect(title).toBeFocused();
		await expect
			.poll(async () => {
				const result = await pool.query<{ title: string }>(
					"select title from task where id = $1",
					[taskId],
				);
				return result.rows[0]?.title;
			})
			.toBe("Draft title");
	} finally {
		await pool.end();
	}
});

test("closing the remounted task sheet saves pending notes", async ({
	page,
}) => {
	await listWithTasks(page, "note-resize", ["Resize task"]);
	const row = listRow(page, "Resize task");
	const taskId = await row.getAttribute("data-task-id");
	expect(taskId).toBeTruthy();
	const panel = await openPanel(page, "Resize task");
	const notes = panel.getByRole("textbox", { name: "Notes", exact: true });
	await notes.fill("Notes carried across the breakpoint");
	await expect(notes).toBeFocused();
	await page.setViewportSize({ width: 800, height: 900 });
	await expect(panel).not.toHaveAttribute("data-task-panel");
	await expect(notes).toHaveValue("Notes carried across the breakpoint");
	await expect(notes).not.toBeFocused();
	await panel.getByTestId("task-detail-close").click();
	await expect(panel).toBeHidden();

	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await expect
			.poll(async () => {
				const result = await pool.query<{ notes: string | null }>(
					"select notes from task where id = $1",
					[taskId],
				);
				return result.rows[0]?.notes;
			})
			.toBe("Notes carried across the breakpoint");
	} finally {
		await pool.end();
	}
});

test("oversized task notes survive sidebar navigation", async ({ page }) => {
	await listWithTasks(page, "note-navigation", ["Navigation task"]);
	const panel = await openPanel(page, "Navigation task");
	const notes = panel.getByRole("textbox", { name: "Notes", exact: true });
	const draft = "x".repeat(CONTENT_LIMITS.notes + 1);
	await notes.fill(draft);
	await expect(notes).toHaveAttribute("aria-invalid", "true");
	const indicator = page.getByText("Unsaved task drafts", { exact: true });
	await expect(indicator).toHaveCount(0);
	await backToIndexDesktop(page);
	await expect(panel).toBeHidden();
	await expect(indicator).toBeVisible();
	const unloadAllowed = () =>
		page.evaluate(() =>
			window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
		);
	expect(await unloadAllowed()).toBe(false);

	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	const confirmation = page.getByTestId("confirm-dialog");
	await expect(confirmation).toContainText(
		"Signing out will discard your unsaved task drafts.",
	);
	await confirmation.getByTestId("confirm-cancel").click();
	await expect(confirmation).toHaveCount(0);

	await indicator.press("Enter");
	await page
		.getByRole("button", { name: "Navigation task", exact: true })
		.click();
	await expect(notes).toHaveValue(draft);
	await panel.getByRole("button", { name: "Discard notes draft" }).click();
	await expect(notes).toHaveValue("");
	await expect(indicator).toHaveCount(0);
	expect(await unloadAllowed()).toBe(true);
});

test("the draft notice opens another task without keeping a second editor", async ({
	page,
}) => {
	await listWithTasks(page, "draft-notice", ["Draft task", "Open task"]);
	const panel = await openPanel(page, "Draft task");
	const title = panel.getByTestId("task-detail-title");
	await title.fill("");
	await listRow(page, "Open task").click();
	await expect(title).toHaveValue("Open task");
	const notice = page.getByTestId("task-draft-notice");
	await notice.getByText("Unsaved task drafts").press("Enter");
	await notice.getByRole("button", { name: "Draft task", exact: true }).click();
	await expect(panel).toHaveCount(1);
	await expect(title).toHaveValue("");
	await expect(notice).toHaveCount(0);
});

test("Escape leaves a detail field before it closes the detail", async ({
	page,
}) => {
	await listWithTasks(page, "Escapes", ["Parent"]);
	const panel = await openPanel(page, "Parent");
	const subtask = panel.getByPlaceholder("Add subtask");
	await subtask.fill("Half a thought");

	await subtask.press("Escape");
	await expect(panel).toBeVisible();
	await expect(panel).toBeFocused();
	await expect(subtask).toHaveValue("Half a thought");

	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
});

test("secondary controls sit behind More options", async ({ page }) => {
	await listWithTasks(page, "Disclose", ["Plain", "Other"]);
	const panel = await openPanel(page, "Plain");
	const toggle = panel.getByTestId("task-more-toggle");

	// Up front: notes and subtasks, plus only the properties the task has.
	// Behind "Add details": the empty ones. Behind More options: repeat, focus,
	// files.
	await expect(panel.getByLabel("Notes")).toBeVisible();
	await expect(panel.getByPlaceholder("Add subtask")).toBeVisible();
	await expect(panel.getByTestId("due-picker")).toHaveCount(0);
	await panel.getByTestId("task-add-details").click();
	await expect(panel.getByTestId("task-add-details")).toHaveCount(0);
	await expect(panel.getByTestId("due-picker")).toBeVisible();
	await expect(panel.getByTestId("task-priority")).toHaveText("No priority");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(panel.getByTestId("recurrence-enable")).toHaveCount(0);
	await expect(panel.getByTestId("task-focus-start")).toHaveCount(0);

	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(panel.getByTestId("recurrence-enable")).toBeVisible();
	await expect(panel.getByTestId("task-focus-start")).toBeVisible();
	await expect(panel.getByTestId("task-attachments")).toBeVisible();
	await expectNoSeriousA11y(page, "task detail, more options");

	// The focus pill docks beside the panel, not over it (logical inset, so
	// the same rule holds when RTL puts the panel on the left).
	await panel.getByTestId("task-focus-start").click();
	const pill = page.getByTestId("focus-timer");
	await expect(pill).toBeVisible();
	await expect
		.poll(async () => {
			const a = await pill.boundingBox();
			const b = await panel.boundingBox();
			return a && b ? a.x + a.width <= b.x : null;
		})
		.toBe(true);
	await pill.getByTestId("focus-stop").click();

	// The choice holds for the session, across tasks.
	await listRow(page, "Other").click();
	await expect(panel.getByLabel("Task title")).toHaveValue("Other");
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
});

test("the due picker sets dates from quick picks and keeps the time", async ({
	page,
}) => {
	await listWithTasks(page, "Dates", ["Plan it"]);
	const panel = await openPanel(page, "Plan it");
	const row = page
		.getByTestId("list")
		.locator("[data-kbd-row]")
		.filter({ hasText: "Plan it" });

	await revealDetails(panel);
	await panel.getByTestId("due-picker").click();
	await expect(page.getByTestId("due-picker-content")).toBeVisible();
	await expect(page.getByTestId("due-time")).toHaveCount(0);
	await expectNoSeriousA11y(page, "due picker");
	await page.getByTestId("due-pick-tomorrow").click();
	await expect(page.getByTestId("due-picker-content")).toHaveCount(0);
	await expect(panel.getByTestId("due-picker")).toHaveText("Tomorrow");
	await expect(row.getByText("Tomorrow", { exact: true })).toBeVisible({
		timeout: 15000,
	});

	// An all-day task moved to another day stays all-day (no 12:00 AM).
	await panel.getByTestId("due-picker").click();
	await page.getByTestId("due-pick-today").click();
	await expect(row.getByText("Today", { exact: true })).toBeVisible({
		timeout: 15000,
	});
	await panel.getByTestId("due-picker").click();
	await expect(page.getByTestId("due-time")).toHaveValue("");
	await page.getByTestId("due-pick-tomorrow").click();
	await expect(row.getByText("Tomorrow", { exact: true })).toBeVisible({
		timeout: 15000,
	});

	// A typed time inside the date editor, then a different day: the time
	// carries over.
	await panel.getByTestId("due-picker").click();
	const time = page.getByTestId("due-time");
	await time.fill("5:30 pm");
	await time.press("Enter");
	await expect(row.getByText(/^Tomorrow 5:30\sPM$/)).toBeVisible({
		timeout: 15000,
	});
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("due-picker-content")).toHaveCount(0);
	await panel.getByTestId("due-picker").click();
	await page.getByTestId("due-pick-today").click();
	await expect(row.getByText(/^Today 5:30\sPM$/)).toBeVisible({
		timeout: 15000,
	});

	// An impossible ISO day is refused in place, not read as some other date.
	await panel.getByTestId("due-picker").click();
	const typed = page.getByTestId("due-picker-input");
	await typed.fill("2026-13-01");
	await typed.press("Enter");
	await expect(
		page
			.getByTestId("due-picker-content")
			.getByText("Could not read that date."),
	).toBeVisible();
	await expect(typed).toHaveAttribute("aria-invalid", "true");
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("due-picker-content")).toHaveCount(0);
	await expect(row.getByText(/^Today 5:30\sPM$/)).toBeVisible();

	// No date clears it.
	await panel.getByTestId("due-picker").click();
	await page.getByTestId("due-pick-none").click();
	await expect(panel.getByTestId("due-picker")).toHaveText("Add date");
	await expect(row.getByText(/Today/)).toHaveCount(0);
});

// An unreadable time on one task must not follow the panel to the next.
test("a half-typed due time stays with its task", async ({ page }) => {
	await listWithTasks(page, "Drafts", ["First", "Second"]);
	for (const title of ["Second", "First"]) {
		const panel = await openPanel(page, title);
		await revealDetails(panel);
		await panel.getByTestId("due-picker").click();
		await page.getByTestId("due-pick-tomorrow").click();
		await expect(panel.getByTestId("due-picker")).toHaveText("Tomorrow");
	}
	const panel = page.getByTestId("task-detail");
	await panel.getByTestId("due-picker").click();
	const time = page.getByTestId("due-time");
	await time.fill("25:99");
	await time.press("Enter");
	await expect(page.getByText(/Enter a time like/)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("due-picker-content")).toHaveCount(0);

	await listRow(page, "Second").click();
	await expect(panel.getByLabel("Task title")).toHaveValue("Second");
	await panel.getByTestId("due-picker").click();
	await expect(time).toHaveValue("");
	await expect(page.getByText(/Enter a time like/)).toHaveCount(0);
});

test("delete lives in the detail's overflow menu behind a confirm", async ({
	page,
}) => {
	await listWithTasks(page, "Deletes", ["Doomed", "Survivor"]);
	const panel = await openPanel(page, "Doomed");
	await expect(panel.getByRole("button", { name: "Delete task" })).toHaveCount(
		0,
	);

	await panel.getByTestId("row-actions").click();
	await page.getByTestId("row-action-delete").click();
	await page.getByTestId("confirm-cancel").click();
	await expect(panel).toBeVisible();
	await expect(listRow(page, "Doomed")).toBeVisible();

	await panel.getByTestId("row-actions").click();
	await page.getByTestId("row-action-delete").click();
	await page.getByTestId("confirm-accept").click();
	await expect(panel).toBeHidden();
	await expect(
		page.getByTestId("list").getByText("Doomed", { exact: true }),
	).toHaveCount(0, { timeout: 15000 });
	await expect(listRow(page, "Survivor")).toBeFocused();
});

test("subtask deletion confirms the child and preserves its parent", async ({
	page,
}) => {
	await listWithTasks(page, "subtask-deletes", ["Parent stays"]);
	const panel = await openPanel(page, "Parent stays");
	for (const title of ["Child to delete", "Other child"]) {
		await panel.getByPlaceholder("Add subtask").fill(title);
		await panel.getByPlaceholder("Add subtask").press("Enter");
		await expect(panel.getByText(title, { exact: true })).toBeVisible();
	}
	// Stored order must win when the synced rows arrive in the opposite ID order.
	const parentId = await listRow(page, "Parent stays").getAttribute(
		"data-task-id",
	);
	if (!parentId) throw new Error("missing parent task id");
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	let orderedTitles: string[];
	try {
		await expect
			.poll(
				async () => {
					const persisted = await pool.query(
						"select id from task where parent_id = $1",
						[parentId],
					);
					return persisted.rowCount;
				},
				{ timeout: 15000 },
			)
			.toBe(2);
		const children = await pool.query<{ id: string; title: string }>(
			"select id, title from task where parent_id = $1 order by id desc",
			[parentId],
		);
		expect(children.rows).toHaveLength(2);
		orderedTitles = children.rows.map((child) => child.title);
		for (const [index, child] of children.rows.entries()) {
			const updated = await pool.query(
				"update task set sort_key = $1 where id = $2 returning id",
				[`a${index}`, child.id],
			);
			expect(updated.rowCount).toBe(1);
		}
	} finally {
		await pool.end();
	}
	const childTitles = panel.locator("li > span");
	await expect(childTitles).toHaveText(orderedTitles, { timeout: 15000 });
	await panel.getByTestId("task-detail-close").click();
	await page.reload();
	await waitWorkspaceReady(page);
	await openListDesktop(page, "subtask-deletes");
	await openPanel(page, "Parent stays");
	await expect(childTitles).toHaveText(orderedTitles, { timeout: 15000 });
	await page.setViewportSize({ width: 375, height: 812 });
	await expect(childTitles).toHaveText(orderedTitles);
	await expect(
		panel.getByText(orderedTitles[0], { exact: true }),
	).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 720 });
	const remove = panel.getByRole("button", {
		name: "Delete Child to delete",
		exact: true,
	});
	await remove.click();
	const confirmation = page.getByRole("alertdialog");
	await expect(confirmation).toContainText(/Delete .Child to delete.\?/);
	await page.getByTestId("confirm-cancel").click();
	await expect(
		panel.getByText("Child to delete", { exact: true }),
	).toBeVisible();

	await expect(remove).toBeFocused();
	await remove.click();
	await page.getByTestId("confirm-accept").click();
	await expect(panel.getByText("Child to delete", { exact: true })).toHaveCount(
		0,
		{ timeout: 15000 },
	);
	await expect(panel.getByLabel("Task title")).toHaveValue("Parent stays");
	await expect(panel.getByText("Other child", { exact: true })).toBeVisible();
	await expect(listRow(page, "Parent stays")).toBeVisible();
	await panel.getByTestId("task-detail-close").click();
	await page.reload();
	await waitWorkspaceReady(page);
	await openListDesktop(page, "subtask-deletes");
	const restored = await openPanel(page, "Parent stays");
	await expect(
		restored.getByText("Child to delete", { exact: true }),
	).toHaveCount(0);
	await expect(
		restored.getByText("Other child", { exact: true }),
	).toBeVisible();
});

// A snackbar confirms the write the moment it is made; a refusal from the
// client run or the server must replace it, never leave "Completed" or
// "Moved to" standing. Refuse server updates without changing client permissions.
test("a refused complete or move takes its snackbar back", async ({ page }) => {
	const email = uniqueEmail("refused");
	const userId = await signUp(page, email);
	await waitWorkspaceReady(page);
	await createListDesktop(page, "Work");
	await createListDesktop(page, "Home");
	await openListDesktop(page, "Home");
	await addTask(page, "Held back");
	const panel = await openPanel(page, "Held back");
	const snack = (text: string) =>
		page.getByTestId("snackbar").filter({ hasText: text });

	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			`create function task_sync_refuse() returns trigger language plpgsql as $$
			begin
				if exists (select 1 from list where id = OLD.list_id and owner_id = '${userId.replaceAll("'", "''")}') then
					raise exception 'Task fixture refusal';
				end if;
				return NEW;
			end $$`,
		);
		await pool.query(
			"create trigger task_sync_refuse before update on task for each row execute function task_sync_refuse()",
		);
		await expect(panel.getByTestId("task-detail-done")).toBeEnabled();
		await panel.getByTestId("task-detail-done").click();
		await expect(snack("Could not complete: Held back")).toBeVisible({
			timeout: 15000,
		});
		await expect(snack("Completed: Held back")).toHaveCount(0);
		// A server refusal rolls the row back first; that must not retract the
		// refusal notice. The sync indicator reports the rejected change too.
		await expect(page.getByTestId("sync-indicator")).toHaveAttribute(
			"data-phase",
			"rejected",
		);
		await expect(
			snack("Could not complete: Held back").getByTestId("snackbar-action"),
		).toHaveCount(0);

		const again = await openPanel(page, "Held back");
		await openMoreOptions(again);
		await again.getByRole("combobox", { name: "Move to list" }).click();
		await page.getByRole("option", { name: "Work", exact: true }).click();
		await expect(snack("Could not move: Held back")).toBeVisible({
			timeout: 15000,
		});
		await expect(snack("Moved to Work: Held back")).toHaveCount(0);
		await expect(listRow(page, "Held back")).toBeVisible({ timeout: 15000 });
	} finally {
		await pool.query("drop trigger if exists task_sync_refuse on task");
		await pool.query("drop function if exists task_sync_refuse()");
		await pool.end();
	}
});

test("quick add resolves and disambiguates destinations without moving the desktop input", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("quick-destination"));
	await createListDesktop(page, "Current tasks");
	await createListDesktop(page, "Groceries");
	await createListDesktop(page, "Weekly groceries");
	await createListDesktop(page, "Groceries");
	await expect(
		sidebarLists(page).getByRole("button", { name: "Groceries", exact: true }),
	).toHaveCount(2);
	await openListDesktop(page, "Current tasks");
	// Desktop lists have no quick add button; the c shortcut opens the dialog.
	await page.evaluate(() =>
		(document.activeElement as HTMLElement | null)?.blur(),
	);
	await page.keyboard.press("c");
	const input = page.getByTestId("quickadd-input");
	await expect(page.getByTestId("quickadd-dialog")).toHaveCSS("opacity", "1");
	const initial = await input.boundingBox();
	await input.fill("destination test ~Groceries");
	await expect(page.locator("#quickadd-list-reason")).toHaveText(
		"Choose a list",
	);
	await expect(input).toHaveAttribute("aria-expanded", "true");
	expect((await input.boundingBox())?.y).toBe(initial?.y);
	const selectedOption = await input.getAttribute("aria-activedescendant");
	expect(selectedOption).toBeTruthy();
	const selectedListId = selectedOption?.replace("quickadd-option-", "");
	await input.press("Enter");
	await expect(input).toHaveAttribute("aria-expanded", "false");
	await input.press("Enter");
	await expect(input).toHaveValue("");
	await expect(page.getByRole("listbox")).toHaveCount(0);
	await page.keyboard.press("Escape");
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await expect
			.poll(
				async () => {
					const result = await pool.query(
						"select list_id from task where title = $1",
						["destination test"],
					);
					return result.rows.map((row) => row.list_id);
				},
				{ timeout: 15000 },
			)
			.toEqual([selectedListId]);
	} finally {
		await pool.end();
	}
});
