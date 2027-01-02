import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { Pool } from "pg";
import {
	confirmPassword,
	goToSettings,
	sidebarLists,
	signUp,
	uniqueEmail,
	waitWorkspaceReady,
} from "./helpers.ts";

import { installPersistenceControls } from "./zero-persistence-controls.ts";

// Zero 1.11 runs in memory when its IndexedDB database cannot open. The sync
// indicator must stop claiming on-device saving, and offline edits must be
// refused instead of living only in memory.

async function serverHasTask(title: string): Promise<boolean> {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const { rowCount } = await pool.query(
			"select 1 from task where title = $1",
			[title],
		);
		return (rowCount ?? 0) > 0;
	} finally {
		await pool.end();
	}
}

async function addTask(page: Page, title: string) {
	await page.getByTestId("new-task").fill(title);
	await page.getByTestId("new-task-submit").click();
}

test("desktop: a local storage failure is shown and offline edits are refused", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	await page.addInitScript(() => {
		const open = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (name: string, version?: number) {
			if (!name.startsWith("rep:zero-")) return open.call(this, name, version);
			const request = {} as IDBOpenDBRequest & { error: DOMException };
			setTimeout(() => {
				Object.defineProperty(request, "error", {
					value: new DOMException("Injected storage failure", "UnknownError"),
				});
				request.onerror?.(new Event("error"));
			});
			return request;
		};
	});
	await signUp(page, uniqueEmail("storage-failure"));
	await waitWorkspaceReady(page);
	const list = `Storage ${crypto.randomUUID().slice(0, 8)}`;
	await page.getByTestId("sidebar-create").click();
	await page.getByTestId("sidebar-new-list").click();
	await page.getByTestId("new-list").fill(list);
	await page.getByTestId("new-list-submit").click();
	await sidebarLists(page)
		.getByRole("button", { name: list, exact: true })
		.last()
		.click();
	await expect(page.getByTestId("list")).toBeVisible();

	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
	await indicator.click();
	await expect(page.getByTestId("sync-popover")).toContainText(
		"An edit is kept only once it reaches the server",
	);
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("sync-popover")).toHaveCount(0);

	// The same instruction is visible without opening the icon, and Details
	// opens that popover rather than a second diagnostics surface.
	const notice = page.getByTestId("sync-notice");
	await expect(notice).toContainText(
		"An edit is kept only once it reaches the server",
	);
	await notice.getByTestId("sync-notice-details").click();
	await expect(page.getByTestId("sync-popover")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("sync-popover")).toHaveCount(0);

	const online = `Reaches server ${crypto.randomUUID()}`;
	await addTask(page, online);
	await expect.poll(() => serverHasTask(online)).toBe(true);

	await context.setOffline(true);
	await expect(indicator).toHaveAttribute("data-phase", "storage-offline", {
		timeout: 20_000,
	});
	const refused = `Memory only ${crypto.randomUUID()}`;
	await addTask(page, refused);
	await expect(
		page.getByRole("alert").filter({ hasText: "this change wasn't saved" }),
	).toBeVisible();
	await expect(
		page.getByTestId("list").getByText(refused, { exact: true }),
	).toHaveCount(0);

	await context.setOffline(false);
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed", {
		timeout: 30_000,
	});
	expect(await serverHasTask(refused)).toBe(false);
});

// Exercise the app-owned client, not a parallel test client. Retiring must not
// stop its socket before the accepted queue has a durable server copy.
async function attemptRetirement(page: Page) {
	return page.evaluate(async () => {
		const lifecycle = window.__diteroZeroLifecycle;
		if (!lifecycle) throw new Error("E2E retirement hook is unavailable");
		try {
			await lifecycle.retireZeroClients();
			return { retired: true, message: "" };
		} catch (error) {
			return {
				retired: false,
				message: lifecycle.retirementErrorMessage(error),
			};
		}
	});
}

for (const discoverDuringClose of [false, true]) {
	test(`desktop: post-open quota failure keeps accepted edits syncing (during close: ${discoverDuringClose})`, async ({
		page,
		context,
	}) => {
		test.setTimeout(90_000);
		await page.addInitScript(installPersistenceControls);
		await signUp(page, uniqueEmail("storage-quota"));
		await openStorageList(page);
		const indicator = page.getByTestId("sync-indicator");
		await expect(indicator).toHaveAttribute("data-phase", "synced");
		const control = `Persisted control ${crypto.randomUUID()}`;
		await page.evaluate((marker) => {
			window.__zeroCloseControls.marker = marker;
		}, control);
		await addTask(page, control);
		await expect.poll(() => serverHasTask(control)).toBe(true);
		await expect
			.poll(() =>
				page.evaluate(() => window.__zeroCloseControls.completedTransactions),
			)
			.toBeGreaterThan(0);
		await context.setOffline(true);
		await expect(indicator).toHaveAttribute("data-phase", "offline", {
			timeout: 20_000,
		});
		const queued = `Accepted before quota ${crypto.randomUUID()}`;
		await page.evaluate(
			({ marker, hold }) => {
				const c = window.__zeroCloseControls;
				c.marker = marker;
				c.mode = "fail";
				c.failure = new DOMException(
					"Injected quota after successful open",
					"QuotaExceededError",
				);
				c.idleHeld = hold;
				c.puts = 0;
			},
			{ marker: queued, hold: discoverDuringClose },
		);
		await addTask(page, queued);
		await expect(
			page.getByTestId("list").getByText(queued, { exact: true }),
		).toBeVisible();
		expect(await serverHasTask(queued)).toBe(false);
		if (!discoverDuringClose) {
			await expect(indicator).toHaveAttribute("data-phase", "storage-offline", {
				timeout: 20_000,
			});
		}
		const blocked = await attemptRetirement(page);
		expect(blocked.retired).toBe(false);
		expect(blocked.message).toMatch(/Unsynced edits: [1-9]/);
		await expect(indicator).toHaveAttribute("data-phase", "storage-offline");
		expect(
			await page.evaluate(() => window.__zeroCloseControls.puts),
		).toBeGreaterThan(0);
		await context.setOffline(false);
		await expect
			.poll(() => serverHasTask(queued), { timeout: 30_000 })
			.toBe(true);
		await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
		// The server row can land before this client's ack; a refused retirement
		// stays retryable, so retry until the queue is acknowledged.
		await expect
			.poll(() => attemptRetirement(page), { timeout: 20_000 })
			.toMatchObject({ retired: true });
		await page.evaluate(() => window.__zeroCloseControls.restore());
	});
}

async function openStorageList(page: Page) {
	await waitWorkspaceReady(page);
	const list = `Storage ${crypto.randomUUID().slice(0, 8)}`;
	await page.getByTestId("sidebar-create").click();
	await page.getByTestId("sidebar-new-list").click();
	await page.getByTestId("new-list").fill(list);
	await page.getByTestId("new-list-submit").click();
	await sidebarLists(page)
		.getByRole("button", { name: list, exact: true })
		.last()
		.click();
	await expect(page.getByTestId("list")).toBeVisible();
	return list;
}

test("desktop: memory fallback retirement waits for server acknowledgement", async ({
	page,
}) => {
	test.setTimeout(90_000);
	let holding = false;
	let holdingAcknowledgements = false;
	const acknowledgements: {
		socket: WebSocketRoute;
		message: string | Buffer;
	}[] = [];
	const held: { server: WebSocketRoute; message: string | Buffer }[] = [];
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => {
			if (holdingAcknowledgements) acknowledgements.push({ socket, message });
			else socket.send(message);
		});
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push")
				held.push({ server, message });
			else server.send(message);
		});
	});
	await page.addInitScript(() => {
		const open = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (name, version) {
			if (!name.startsWith("rep:zero-")) return open.call(this, name, version);
			const request = {} as IDBOpenDBRequest;
			setTimeout(() => {
				Object.defineProperty(request, "error", {
					value: new DOMException("Injected open failure", "UnknownError"),
				});
				request.onerror?.(new Event("error"));
			});
			return request;
		};
	});
	await signUp(page, uniqueEmail("memory-retirement"));
	await openStorageList(page);
	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
	const control = `Memory control ${crypto.randomUUID()}`;
	await addTask(page, control);
	await expect.poll(() => serverHasTask(control)).toBe(true);
	holding = true;
	const queued = `Memory pending ${crypto.randomUUID()}`;
	await addTask(page, queued);
	await expect(
		page.getByTestId("list").getByText(queued, { exact: true }),
	).toBeVisible();
	await expect.poll(() => held.length).toBeGreaterThan(0);
	expect(await serverHasTask(queued)).toBe(false);
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await expect(
		page.getByRole("alert").filter({ hasText: /Unsynced edits: [1-9]/ }),
	).toBeVisible();
	await expect(page.getByTestId("settings-account-email")).toBeVisible();
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
	holdingAcknowledgements = true;
	holding = false;
	for (const { server, message } of held.splice(0)) server.send(message);
	await expect
		.poll(() => serverHasTask(queued), { timeout: 30_000 })
		.toBe(true);
	// A committed row does not mean this client has received its acknowledgement.
	await expect.poll(() => acknowledgements.length).toBeGreaterThan(0);
	await page.getByTestId("sign-out").click();
	await expect(
		page.getByRole("alert").filter({ hasText: /Unsynced edits: [1-9]/ }),
	).toBeVisible();
	await expect(page.getByTestId("settings-account-email")).toBeVisible();
	holdingAcknowledgements = false;
	for (const { socket, message } of acknowledgements.splice(0))
		socket.send(message);
	await expect
		.poll(() => attemptRetirement(page), { timeout: 20_000 })
		.toMatchObject({ retired: true });
	await page.getByTestId("sign-out").click();
	await expect(page.getByTestId("signin")).toBeVisible();
});

for (const damage of ["reference count", "list of edits"] as const)
	test(`desktop: a corrupt local database is kept for its unsent edit until deleted (${damage})`, async ({
		page,
	}) => {
		test.setTimeout(120_000);
		let holding = false;
		await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
			const server = socket.connectToServer();
			server.onMessage((message) => socket.send(message));
			socket.onMessage((message) => {
				const data: unknown = JSON.parse(message.toString());
				if (holding && Array.isArray(data) && data[0] === "push") return;
				server.send(message);
			});
		});
		await signUp(page, uniqueEmail("corrupt-replica"));
		await openStorageList(page);
		holding = true;
		const title = `Unsent ${crypto.randomUUID()}`;
		await addTask(page, title);
		await expect(page.getByText(title)).toBeVisible();

		// The replicas whose chunks contain the unsent task; `corrupt` also breaks
		// the reference count of their client table or their list of client groups.
		const holders = (corrupt = false) =>
			page.evaluate(
				async ({ saved, corrupt, damage }) => {
					const done = <T>(request: IDBRequest<T>) =>
						new Promise<T>((resolve, reject) => {
							request.onsuccess = () => resolve(request.result);
							request.onerror = () => reject(request.error);
						});
					const found: string[] = [];
					for (const { name } of await indexedDB.databases()) {
						if (!name?.startsWith("rep:zero-")) continue;
						const db = await done(indexedDB.open(name));
						const chunks = db
							.transaction("chunks", "readwrite")
							.objectStore("chunks");
						if (JSON.stringify(await done(chunks.getAll())).includes(saved)) {
							found.push(name);
							if (corrupt)
								await done(
									damage === "reference count"
										? chunks.put(
												-1,
												`c/${await done(chunks.get("h/clients"))}/r`,
											)
										: chunks.put(
												"damaged",
												`c/${await done(chunks.get("h/client-groups"))}/d`,
											),
								);
						}
						db.close();
					}
					return found;
				},
				{ saved: title, corrupt, damage },
			);
		const url = page.url();
		await expect.poll(() => holders(), { timeout: 20_000 }).toHaveLength(1);
		// No client may be running when the database is damaged.
		await page.goto(new URL("/api/config", url).href);
		const damaged = await holders(true);
		expect(damaged).toHaveLength(1);

		holding = false;
		await page.goto(url);
		const notice = page.getByTestId("earlier-unsynced-edits");
		await expect(notice).toBeVisible({ timeout: 30_000 });
		await waitWorkspaceReady(page);
		// The fresh replica syncs, without the edit and without sending it.
		const next = `Synced ${crypto.randomUUID()}`;
		await addTask(page, next);
		await expect.poll(() => serverHasTask(next)).toBe(true);
		await expect(page.getByText(title)).toHaveCount(0);
		expect(await serverHasTask(title)).toBe(false);
		expect(await holders()).toEqual(damaged);

		await notice.getByRole("button", { name: "Delete damaged copy" }).click();
		await page.getByTestId("confirm-accept").click();
		await expect(notice).toHaveCount(0);
		expect(await holders()).toEqual([]);
		await page.reload();
		await waitWorkspaceReady(page);
		await expect(page.getByText(next)).toBeVisible();
		await expect(notice).toHaveCount(0);
	});

test("desktop: a damaged list of local databases is kept, explained and reported at sign-out", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await signUp(page, uniqueEmail("damaged-list"));
	await openStorageList(page);
	const url = page.url();
	// Returns the stored list, after replacing it if `damage` is set.
	const list = (damage = false) =>
		page.evaluate(async (damage) => {
			const done = <T>(request: IDBRequest<T>) =>
				new Promise<T>((resolve, reject) => {
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
			const db = await done(indexedDB.open("replicache-dbs-v0"));
			const store = db.transaction("chunks", "readwrite").objectStore("chunks");
			if (damage) await done(store.put([], "dbs"));
			const value: unknown = await done(store.get("dbs"));
			db.close();
			return value;
		}, damage);
	// No client may be running when the list is damaged.
	await page.goto(new URL("/api/config", url).href);
	expect(await list(true)).toEqual([]);

	await page.goto(url);
	const notice = page.getByTestId("earlier-unsynced-edits");
	await expect(notice).toContainText("Local data is damaged", {
		timeout: 30_000,
	});
	await expect(notice).toContainText("Clear Ditero's site or app data");
	await waitWorkspaceReady(page);
	const banner = page.getByTestId("sync-notice");
	await expect(banner).toHaveAttribute("data-phase", "storage-damaged");
	await expect(banner).not.toContainText("Free up storage");
	const title = `Synced ${crypto.randomUUID()}`;
	await addTask(page, title);
	await expect.poll(() => serverHasTask(title)).toBe(true);
	expect(await list()).toEqual([]);

	await notice.getByRole("button", { name: "Dismiss" }).click();
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect(page.getByTestId("snackbar")).toContainText(
		"some of your synced data is still on this device",
	);
	expect(await list()).toEqual([]);
});

test("desktop: an edit made offline reaches the server after an update changes the mutators", async ({
	page,
}) => {
	test.setTimeout(120_000);
	let holding = false;
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push") return;
			server.send(message);
		});
	});
	await signUp(page, uniqueEmail("mutator-update"));
	await openStorageList(page);
	holding = true;
	const title = `Unsent ${crypto.randomUUID()}`;
	await addTask(page, title);
	await expect(page.getByText(title)).toBeVisible();

	// Makes the stored replica look like one from a version with one mutator
	// fewer. Resolves to whether the unsent task was saved in it.
	const age = () =>
		page.evaluate(async (saved) => {
			type Group = {
				mutatorNames: string[];
				mutationIDs: Record<string, number>;
				lastServerAckdMutationIDs: Record<string, number>;
			};
			const done = <T>(request: IDBRequest<T>) =>
				new Promise<T>((resolve, reject) => {
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
			let aged = false;
			for (const { name } of await indexedDB.databases()) {
				if (!name?.startsWith("rep:zero-")) continue;
				const db = await done(indexedDB.open(name));
				const chunks = db
					.transaction("chunks", "readwrite")
					.objectStore("chunks");
				const rows = JSON.stringify(await done(chunks.getAll()));
				if (!rows.includes(saved)) {
					db.close();
					continue;
				}
				const key = `c/${await done(chunks.get("h/client-groups"))}/d`;
				const groups = (await done(chunks.get(key))) as Record<string, Group>;
				for (const group of Object.values(groups)) {
					const unsent = Object.entries(group.mutationIDs).some(
						([client, id]) =>
							id > (group.lastServerAckdMutationIDs[client] ?? 0),
					);
					if (!unsent) continue;
					group.mutatorNames = group.mutatorNames.slice(1);
					aged = true;
				}
				await done(chunks.put(groups, key));
				db.close();
			}
			return aged;
		}, title);
	const url = page.url();
	await expect.poll(age, { timeout: 20_000 }).toBe(true);
	// No client may be running when the update opens the replica.
	await page.goto(new URL("/api/config", url).href);
	expect(await age()).toBe(true);
	expect(await serverHasTask(title)).toBe(false);

	holding = false;
	await page.goto(url);
	await waitWorkspaceReady(page);
	await expect.poll(() => serverHasTask(title), { timeout: 20_000 }).toBe(true);
});

// Names of this origin's Zero databases whose stored chunks contain `text`.
function replicasContaining(page: Page, text: string): Promise<string[]> {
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

test("desktop: changes deleted at sign-out do not come back from memory", async ({
	page,
}) => {
	test.setTimeout(120_000);
	let holding = false;
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push") return;
			server.send(message);
		});
	});
	// From the reload on, the browser refuses Zero's database.
	await page.addInitScript(() => {
		const open = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (name, version) {
			if (
				!name.startsWith("rep:zero-") ||
				sessionStorage.getItem("refused") !== "1"
			)
				return open.call(this, name, version);
			const request = {} as IDBOpenDBRequest;
			setTimeout(() => {
				Object.defineProperty(request, "error", {
					value: new DOMException("Injected open failure", "UnknownError"),
				});
				request.onerror?.(new Event("error"));
			});
			return request;
		};
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	await cdp.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			transport: "internal",
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});
	await signUp(page, uniqueEmail("memory-discard"));
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await page.getByTestId("add-passkey").click();
	await confirmPassword(page);
	await expect(page.getByTestId("passkey-item")).toHaveCount(1);
	await page.evaluate(() => sessionStorage.setItem("refused", "1"));
	await page.reload();
	const list = await openStorageList(page);
	const indicator = page.getByTestId("sync-indicator");
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
	const synced = `Synced ${crypto.randomUUID()}`;
	await addTask(page, synced);
	await expect.poll(() => serverHasTask(synced)).toBe(true);
	holding = true;
	const deleted = `Deleted ${crypto.randomUUID()}`;
	await addTask(page, deleted);
	const row = (title: string) =>
		page.getByTestId("list").getByText(title, { exact: true });
	await expect(row(deleted)).toBeVisible();
	await page.evaluate(() => Object.assign(window, { samePage: true }));
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	// The database that will not open may hold edits too, so the user is asked.
	await page.getByTestId("sign-out-delete-changes").click();
	await expect(page.getByTestId("signin")).toBeVisible();

	holding = false;
	// Unlike a password, a passkey signs in without loading the page again.
	await page.getByTestId("signin-passkey").click();
	await waitWorkspaceReady(page);
	expect(await page.evaluate(() => "samePage" in window)).toBe(true);
	await expect(indicator).toHaveAttribute("data-phase", "storage-failed");
	await sidebarLists(page)
		.getByRole("button", { name: list, exact: true })
		.last()
		.click();
	await expect(row(synced)).toBeVisible();
	await expect(row(deleted)).toHaveCount(0);
	// An edit made now would be sent after the deleted one.
	const next = `Next ${crypto.randomUUID()}`;
	await addTask(page, next);
	await expect.poll(() => serverHasTask(next)).toBe(true);
	expect(await serverHasTask(deleted)).toBe(false);
});

test("desktop: sign-out removes synced data and asks before dropping unsynced edits", async ({
	page,
}) => {
	test.setTimeout(120_000);
	let holding = false;
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push") return;
			server.send(message);
		});
	});
	const email = uniqueEmail("replica-removal");
	const signIn = async () => {
		await page.getByTestId("email").fill(email);
		await page.getByTestId("password").fill("pw-123456");
		await page.getByTestId("signin").click();
	};
	await signUp(page, email);
	await openStorageList(page);
	const synced = `Synced ${crypto.randomUUID()}`;
	await addTask(page, synced);
	await expect.poll(() => serverHasTask(synced)).toBe(true);
	// Positive control: the title is readable on disk before signing out.
	await expect
		.poll(() => replicasContaining(page, synced), { timeout: 20_000 })
		.not.toEqual([]);
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect.poll(() => replicasContaining(page, synced)).toEqual([]);

	await signIn();
	await openStorageList(page);
	holding = true;
	const unsynced = `Unsynced ${crypto.randomUUID()}`;
	await addTask(page, unsynced);
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	const dialog = page.getByTestId("sign-out-unsynced");
	await expect(dialog).toBeVisible();
	expect(
		await dialog.evaluate((element) => {
			const { right } = element.getBoundingClientRect();
			return [...element.querySelectorAll("button")].every(
				(button) => button.getBoundingClientRect().right < right,
			);
		}),
	).toBe(true);
	await page.getByTestId("sign-out-keep-changes").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect.poll(() => replicasContaining(page, unsynced)).not.toEqual([]);

	// Kept edits are still waiting after signing back in.
	await signIn();
	await waitWorkspaceReady(page);
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await expect(dialog).toBeVisible();
	await page.getByTestId("sign-out-delete-changes").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect.poll(() => replicasContaining(page, unsynced)).toEqual([]);
	expect(await serverHasTask(unsynced)).toBe(false);
});

test("desktop: sign-out after a reload waits for the previous page's edits to sync", async ({
	page,
}) => {
	let holding = false;
	let held: (() => void)[] = [];
	await page.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push")
				held.push(() => server.send(message));
			else server.send(message);
		});
	});
	await signUp(page, uniqueEmail("sign-out-reload"));
	await openStorageList(page);
	holding = true;
	const title = `Reloaded ${crypto.randomUUID()}`;
	await addTask(page, title);
	await expect
		.poll(() => replicasContaining(page, title), { timeout: 20_000 })
		.not.toEqual([]);
	await expect.poll(() => held.length).toBeGreaterThan(0);
	held = [];
	await page.reload();
	await goToSettings(page);
	await expect.poll(() => held.length).toBeGreaterThan(0);
	expect(await serverHasTask(title)).toBe(false);
	await page.getByTestId("sign-out").click();
	holding = false;
	for (const send of held) send();
	const dialog = page.getByTestId("sign-out-unsynced");
	await expect(page.getByTestId("signin").or(dialog)).toBeVisible();
	await expect(dialog).toHaveCount(0);
	expect(await serverHasTask(title)).toBe(true);
	await expect.poll(() => replicasContaining(page, title)).toEqual([]);
});

test("desktop: signing out closes the account's other tab and keeps its unsynced edit", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	const email = uniqueEmail("replica-tabs");
	await signUp(page, email);
	await openStorageList(page);
	const listUrl = page.url();
	const synced = `Synced ${crypto.randomUUID()}`;
	await addTask(page, synced);
	await expect.poll(() => serverHasTask(synced)).toBe(true);

	const other = await context.newPage();
	let holding = false;
	await other.routeWebSocket(/\/sync\/v\d+\/connect/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(message));
		socket.onMessage((message) => {
			const data: unknown = JSON.parse(message.toString());
			if (holding && Array.isArray(data) && data[0] === "push") return;
			server.send(message);
		});
	});
	await other.goto(listUrl);
	await expect(other.getByText(synced)).toBeVisible();

	// Nothing is waiting in the other tab, so signing out does not ask.
	const alsoSynced = `Synced ${crypto.randomUUID()}`;
	await addTask(other, alsoSynced);
	await expect.poll(() => serverHasTask(alsoSynced)).toBe(true);
	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect(other.getByTestId("signin")).toBeVisible();
	await expect.poll(() => replicasContaining(page, synced)).toEqual([]);

	await page.getByTestId("email").fill(email);
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signin").click();
	await expect(page.getByTestId("signin")).toHaveCount(0);
	holding = true;
	await other.goto(listUrl);
	await expect(other.getByText(synced)).toBeVisible();
	const unsynced = `Unsynced ${crypto.randomUUID()}`;
	await addTask(other, unsynced);
	// Signing out asks only about edits another tab has saved to disk.
	await expect
		.poll(() => replicasContaining(page, unsynced), { timeout: 20_000 })
		.not.toEqual([]);

	await goToSettings(page);
	await page.getByTestId("sign-out").click();
	await page.getByTestId("sign-out-keep-changes").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await expect(other.getByTestId("signin")).toBeVisible();
	await expect(other.getByText(synced)).toHaveCount(0);
	await expect.poll(() => replicasContaining(page, unsynced)).not.toEqual([]);
	expect(await serverHasTask(unsynced)).toBe(false);
});
