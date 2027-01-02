import { expect, type Page, test } from "@playwright/test";
import { Pool } from "pg";
import { generateIdentityKeyPair } from "../../src/domain/e2e/hpke.ts";
import { encodeBytes } from "../../src/domain/e2e/wire.ts";
import {
	goToSettings,
	openMembers,
	openWorkspaceSwitcher,
	signUp,
	uniqueEmail,
	webOrigin,
} from "./helpers.ts";

const WORKSPACE = "w_shared_e2e";
const PASSWORD = "pw-123456";
const PASSPHRASE = "correct horse battery staple";
const DERIVE_TIMEOUT = 30_000;

type InviteGrant = {
	token: string;
	requestId: string;
	recipientPublicKey: string;
	enc: string;
	ciphertext: string;
};

async function userId(page: Page): Promise<string> {
	return await page.evaluate(async () => {
		const response = await fetch("/api/auth/get-session");
		const session = (await response.json()) as { user: { id: string } };
		return session.user.id;
	});
}

async function joinShared(
	id: string,
	role: "owner" | "member" = "member",
	workspaceId = WORKSPACE,
) {
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			`insert into membership (id, user_id, workspace_id, role)
			 values ($1, $2, $3, $4)`,
			[`m_${crypto.randomUUID()}`, id, workspaceId, role],
		);
	} finally {
		await pool.end();
	}
}

async function keepRecoveryCodeDuringSessionRefresh(
	page: Page,
	issuedCode: string,
): Promise<void> {
	const continueRequest = Promise.withResolvers<void>();
	const sessionPath = "**/api/auth/get-session*";
	let first = true;
	await page.route(sessionPath, async (route) => {
		if (first) {
			first = false;
			await route.fulfill({ status: 503 });
			return;
		}
		await continueRequest.promise;
		await route.fulfill({ response: await route.fetch() });
	});
	try {
		await Promise.all([
			page.waitForRequest(sessionPath),
			page.evaluate(() => {
				// Better Auth refetches when another tab signals a session change.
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
		await expect(page.getByTestId("e2e-recovery-submit")).toBeDisabled();
		await expect(
			page.getByTestId("e2e-enroll-dialog").getByRole("status").filter({
				hasText: "Checking which account is signed in…",
			}),
		).toBeVisible();
		await expect(page.getByTestId("e2e-recovery-code")).toHaveText(issuedCode, {
			useInnerText: true,
		});
		await expect(page.getByTestId("e2e-recovery-confirm")).toHaveValue(
			issuedCode.replace(/\s+/g, "-"),
		);
	} finally {
		continueRequest.resolve();
	}
	await expect(page.getByTestId("e2e-recovery-submit")).toBeEnabled();
}

async function enroll(
	page: Page,
	fromSettings: boolean,
	checkSessionRefresh = false,
): Promise<void> {
	if (fromSettings) {
		await goToSettings(page);
		await page.getByTestId("e2e-setup").click();
	}
	await expect(page.getByTestId("e2e-enroll-dialog")).toBeVisible({
		timeout: DERIVE_TIMEOUT,
	});
	await page.getByTestId("e2e-passphrase").fill(PASSPHRASE);
	await page.getByTestId("e2e-passphrase-confirm").fill(PASSPHRASE);
	await page.getByTestId("e2e-enroll-continue").click();
	const code = page.getByTestId("e2e-recovery-code");
	await expect(code).toBeVisible({ timeout: DERIVE_TIMEOUT });
	const issuedCode = await code.innerText();
	await page
		.getByTestId("e2e-recovery-confirm")
		.fill(issuedCode.replace(/\s+/g, "-"));
	if (checkSessionRefresh) {
		await keepRecoveryCodeDuringSessionRefresh(page, issuedCode);
	}
	await page.getByTestId("e2e-recovery-submit").click();
	if (fromSettings) {
		await expect(page.getByTestId("e2e-enroll-close")).toBeVisible({
			timeout: DERIVE_TIMEOUT,
		});
		await page.getByTestId("e2e-enroll-close").click();
	}
}

async function openShared(page: Page): Promise<void> {
	await expect(page.getByTestId("workspace-switcher")).toBeVisible({
		timeout: 20_000,
	});
	await openWorkspaceSwitcher(page);
	await page
		.locator('[data-testid="workspace-option"][data-workspace-kind="shared"]')
		.first()
		.click();
	await expect(page.getByTestId("workspace-switcher")).not.toContainText(
		"'s space",
	);
}

async function invite(page: Page, email: string): Promise<string> {
	await openMembers(page);
	await page.getByTestId("invite-open").click();
	await page.getByTestId("invite-email").fill(email);
	await page.getByTestId("invite-submit").click();
	const input = page.getByTestId("invite-link");
	await expect(input).toBeVisible({ timeout: 20_000 });
	const link = await input.inputValue();
	await page.keyboard.press("Escape");
	await page
		.getByTestId("members-panel")
		.getByRole("button", { name: "Close" })
		.click();
	return link;
}

test("new fragment and legacy query invitations preview privately and both redeem", async ({
	request,
	browser,
}) => {
	const origin = webOrigin();
	const ownerEmail = uniqueEmail("url-owner");
	const signup = await request.post("/api/auth/sign-up/email", {
		headers: { Origin: origin },
		data: {
			email: ownerEmail,
			password: PASSWORD,
			name: "Invite owner",
		},
	});
	expect(signup.status()).toBe(200);
	const ownerSignIn = await request.post("/api/auth/sign-in/email", {
		headers: { Origin: origin },
		data: { email: ownerEmail, password: PASSWORD },
	});
	expect(ownerSignIn.status()).toBe(200);
	const { user } = (await ownerSignIn.json()) as { user: { id: string } };
	const workspaceId = `w_${crypto.randomUUID()}`;
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		await pool.query(
			"insert into workspace (id,name,owner_id,kind) values ($1,'Invite URLs',$2,'shared')",
			[workspaceId, user.id],
		);
		await joinShared(user.id, "owner", workspaceId);
		const created = await request.post("/api/invite/create", {
			headers: { Origin: origin },
			data: { workspaceId, role: "member" },
		});
		expect(created.status()).toBe(200);
		const { link, token } = (await created.json()) as {
			link: string;
			token: string;
		};
		expect(new URL(link).searchParams.has("token")).toBe(false);
		expect(new URLSearchParams(new URL(link).hash.slice(1)).get("token")).toBe(
			token,
		);
		for (const format of ["fragment", "legacy"] as const) {
			const context = await browser.newContext();
			try {
				const page = await context.newPage();
				const previews: { url: string; method: string; body: unknown }[] = [];
				const requests: { url: string; referer: string }[] = [];
				page.on("request", (req) => {
					requests.push({
						url: req.url(),
						referer: req.headers().referer ?? "",
					});
					if (new URL(req.url()).pathname === "/api/invite/preview")
						previews.push({
							url: req.url(),
							method: req.method(),
							body: req.postDataJSON(),
						});
				});
				await page.goto(
					format === "fragment"
						? `/accept${new URL(link).hash}`
						: `/accept?token=${encodeURIComponent(token)}`,
				);
				await expect(page.getByTestId("accept-page")).toBeVisible();
				expect(new URL(page.url()).searchParams.has("token")).toBe(false);
				expect(
					new URLSearchParams(new URL(page.url()).hash.slice(1)).get("token"),
				).toBe(token);
				expect(previews.length).toBeGreaterThan(0);
				for (const preview of previews) {
					expect(new URL(preview.url).search).toBe("");
					expect(preview.method).toBe("POST");
					expect(preview.body).toEqual({ token });
				}
				if (format === "fragment")
					for (const req of requests) {
						expect(req.url).not.toContain(token);
						expect(req.referer).not.toContain(token);
					}
				const recipientEmail = uniqueEmail("url-recipient");
				const recipient = await page.request.post(
					`${origin}/api/auth/sign-up/email`,
					{
						headers: { Origin: origin },
						data: {
							email: recipientEmail,
							password: PASSWORD,
							name: "Invite recipient",
						},
					},
				);
				expect(recipient.status()).toBe(200);
				const recipientSignIn = await page.request.post(
					`${origin}/api/auth/sign-in/email`,
					{
						headers: { Origin: origin },
						data: { email: recipientEmail, password: PASSWORD },
					},
				);
				expect(recipientSignIn.status()).toBe(200);
				const acceptedUser = (await recipientSignIn.json()) as {
					user: { id: string };
				};
				await page.reload();
				await expect(page.getByTestId("accept-join")).toBeVisible();
				await Promise.all([
					page.waitForURL(`${origin}/`),
					page.getByTestId("accept-join").click(),
				]);
				expect(
					(
						await pool.query(
							"select role from membership where workspace_id=$1 and user_id=$2",
							[workspaceId, acceptedUser.user.id],
						)
					).rows,
				).toEqual([{ role: "member" }]);
			} finally {
				await context.close();
			}
		}
	} finally {
		await pool.end();
	}
});

for (const scenario of ["cached identity", "grant conflict"] as const) {
	test(`fragment invite recovers from ${scenario}`, async ({ browser }) => {
		test.setTimeout(120_000);
		const ownerContext = await browser.newContext();
		const recipientContext = await browser.newContext();
		const owner = await ownerContext.newPage();
		const recipient = await recipientContext.newPage();
		const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
		try {
			await signUp(owner, uniqueEmail("fragment-retry-owner"));
			const ownerId = await userId(owner);
			const workspaceId = `w_${crypto.randomUUID()}`;
			await pool.query(
				`insert into workspace (id, name, owner_id, kind)
				 values ($1, 'Invite recovery', $2, 'shared')`,
				[workspaceId, ownerId],
			);
			await joinShared(ownerId, "owner", workspaceId);
			await enroll(owner, true);
			await openShared(owner);
			const email = uniqueEmail("fragment-retry-recipient");
			const link = new URL(await invite(owner, email));
			expect(link.searchParams.get("e2e")).toBeTruthy();
			expect(link.hash).toContain("e2e=");
			await owner.close();
			const token = new URLSearchParams(link.hash.slice(1)).get("token");
			const obsoletePublicKey = encodeBytes(
				(await generateIdentityKeyPair()).publicKey,
			);
			const grants: InviteGrant[] = [];
			let resumeGrant = false;
			let conflictStatus: number | null = null;
			const finalizations: string[] = [];
			await recipient.route("**/api/invite/finalize", async (route) => {
				finalizations.push(route.request().postDataJSON().mode);
				await route.continue();
			});
			await recipient.route("**/api/invite/grant", async (route) => {
				const grant = route.request().postDataJSON() as InviteGrant;
				grants.push(grant);
				if (scenario === "cached identity" && !resumeGrant) {
					await route.abort("failed");
				} else if (scenario === "grant conflict") {
					// Exercise the real server guard with an envelope addressed to an
					// obsolete identity, as when recovery races the client snapshot.
					const response = await route.fetch({
						postData: { ...grant, recipientPublicKey: obsoletePublicKey },
					});
					conflictStatus = response.status();
					await route.fulfill({ response });
				} else await route.continue();
			});
			await recipient.goto(`${link.pathname}${link.search}${link.hash}`);
			await recipient.getByTestId("accept-email").fill(email);
			await recipient.getByTestId("accept-password").fill(PASSWORD);
			await recipient.getByTestId("accept-submit").click();
			await expect(recipient.getByTestId("signup-notice")).toBeVisible();
			await recipient.getByTestId("accept-password").fill(PASSWORD);
			await recipient.getByTestId("accept-submit").click();
			await enroll(recipient, false, scenario === "cached identity");

			if (scenario === "cached identity") {
				await expect(recipient.getByRole("alert")).toBeVisible({
					timeout: DERIVE_TIMEOUT,
				});
				expect(grants.length).toBeGreaterThan(0);
				// Keep the same request but represent the recipient identity from
				// before recovery in the reload cache.
				await recipient.evaluate(
					({ token, obsoletePublicKey }) => {
						const key = `ditero:e2e-invite:${token}`;
						const cached = JSON.parse(sessionStorage.getItem(key) as string);
						cached.grant.recipientPublicKey = obsoletePublicKey;
						sessionStorage.setItem(key, JSON.stringify(cached));
					},
					{ token, obsoletePublicKey },
				);
				const previousGrant = grants[0];
				grants.length = 0;
				resumeGrant = true;
				await recipient.reload();
				await expect.poll(() => grants.length).toBeGreaterThan(0);
				expect(grants[0]?.requestId).toBe(previousGrant?.requestId);
				expect(grants[0]?.recipientPublicKey).toBe(
					previousGrant?.recipientPublicKey,
				);
				expect(grants[0]?.enc).not.toBe(previousGrant?.enc);
			} else {
				await expect.poll(() => conflictStatus).toBe(409);
			}

			await expect(recipient.getByTestId("workspace")).toBeVisible({
				timeout: DERIVE_TIMEOUT,
			});
			const result = await pool.query(
				`select i.uses, i.status, r.state,
				 (select count(*)::int from membership m
				  where m.workspace_id = i.workspace_id and m.user_id = i.claimed_by) as members,
				 (select count(*)::int from membership_key mk
				  where mk.workspace_id = i.workspace_id and mk.user_id = i.claimed_by) as keys
				 from invite i join key_grant_request r
				 on r.workspace_id = i.workspace_id and r.user_id = i.claimed_by
				 where i.token = $1`,
				[token],
			);
			expect(result.rows).toEqual([
				{
					uses: 1,
					status: "accepted",
					state: scenario === "cached identity" ? "ready" : "key_pending",
					members: 1,
					keys: scenario === "cached identity" ? 1 : 0,
				},
			]);
			if (scenario === "grant conflict") {
				expect(grants).toHaveLength(1);
				expect(finalizations).toEqual(["fallback"]);
			}
			expect(
				await recipient.evaluate(
					(token) => sessionStorage.getItem(`ditero:e2e-invite:${token}`),
					token,
				),
			).toBeNull();
		} finally {
			await pool.end();
			await ownerContext.close();
			await recipientContext.close();
		}
	});
}

test("fragment invite survives reload ordering and retains the async fallback", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const ownerContext = await browser.newContext();
	const fastContext = await browser.newContext();
	const fallbackContext = await browser.newContext();
	const owner = await ownerContext.newPage();
	const newcomer = await fastContext.newPage();
	const fallback = await fallbackContext.newPage();
	const keyringErrors: string[] = [];
	for (const page of [owner, newcomer, fallback]) {
		page.on("console", (message) => {
			if (
				message.type() === "error" &&
				(message.text().includes("e2e: workspace key refresh failed") ||
					message.text() === "TypeError: Failed to fetch")
			) {
				keyringErrors.push(message.text());
			}
		});
	}
	const ownerEmail = uniqueEmail("fragment-owner");
	const newcomerEmail = uniqueEmail("fragment-new");
	const fallbackEmail = uniqueEmail("fragment-fallback");

	await signUp(owner, ownerEmail);
	await joinShared(await userId(owner), "owner");
	await enroll(owner, true);
	await openShared(owner);

	const fastLink = new URL(await invite(owner, newcomerEmail));
	expect(fastLink.searchParams.get("e2e")).toBeTruthy();
	expect(new URLSearchParams(fastLink.hash.slice(1)).get("e2e")).toBeTruthy();
	const token = new URLSearchParams(fastLink.hash.slice(1)).get("token");
	expect(token).toBeTruthy();

	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		// Preview is deliberately inert: no reservation and no use is consumed.
		const preview = await newcomer.request.post("/api/invite/preview", {
			data: { token },
		});
		expect(preview.ok()).toBe(true);
		const before = await pool.query(
			"select uses, claimed_by from invite where token = $1",
			[token],
		);
		expect(before.rows[0]).toEqual({ uses: 0, claimed_by: null });

		let earlyFinalizes = 0;
		let interruptedFinalizes = 0;
		let finalizedAfterReload = 0;
		let reloaded = false;
		await newcomer.route("**/api/invite/finalize", async (route) => {
			if (reloaded) {
				finalizedAfterReload += 1;
				await route.continue();
				return;
			}
			const durable = await pool.query(
				`select 1 from membership_key mk
				 join invite i on i.workspace_id = mk.workspace_id
				 where i.token = $1 and mk.user_id = i.claimed_by`,
				[token],
			);
			if (durable.rowCount === 1) interruptedFinalizes += 1;
			else earlyFinalizes += 1;
			await route.abort("failed");
		});
		await newcomer.goto(
			`${fastLink.pathname}${fastLink.search}${fastLink.hash}`,
		);
		await expect(newcomer.getByTestId("accept-page")).toBeVisible();
		await expect
			.poll(() =>
				new URLSearchParams(new URL(newcomer.url()).hash.slice(1)).get("e2e"),
			)
			.toBeNull();
		expect(new URL(newcomer.url()).searchParams.has("token")).toBe(false);
		expect(
			new URLSearchParams(new URL(newcomer.url()).hash.slice(1)).get("token"),
		).toBe(token);
		await newcomer.getByTestId("accept-email").fill(newcomerEmail);
		await newcomer.getByTestId("accept-password").fill(PASSWORD);
		await newcomer.getByTestId("accept-submit").click();
		await expect(newcomer.getByTestId("signup-notice")).toBeVisible();
		await newcomer.getByTestId("accept-password").fill(PASSWORD);
		await newcomer.getByTestId("accept-submit").click();
		await enroll(newcomer, false);

		// The finalize after the durable self-grant is the first one worth trying.
		// Dropping it simulates a reload in the exact gap the ordering exists to save.
		// The page may retry when its key list arrives, so every attempt is dropped.
		await expect
			.poll(() => interruptedFinalizes, { timeout: DERIVE_TIMEOUT })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							`select count(*)::int as count from membership_key mk
							 join invite i on i.workspace_id = mk.workspace_id
							 where i.token = $1 and mk.user_id = i.claimed_by`,
							[token],
						)
					).rows[0]?.count,
				{ timeout: DERIVE_TIMEOUT },
			)
			.toBe(1);
		const interrupted = await pool.query(
			"select uses, status from invite where token = $1",
			[token],
		);
		expect(interrupted.rows[0]).toEqual({ uses: 0, status: "pending" });
		expect(earlyFinalizes).toBe(0);

		reloaded = true;
		await newcomer.reload();
		await expect(newcomer.getByTestId("workspace")).toBeVisible({
			timeout: DERIVE_TIMEOUT,
		});
		expect(finalizedAfterReload).toBeGreaterThanOrEqual(1);
		const accepted = await pool.query(
			"select uses, status from invite where token = $1",
			[token],
		);
		expect(accepted.rows[0]).toEqual({ uses: 1, status: "accepted" });

		// Reusing the link is idempotent for its claimant and does not manufacture
		// a second request or wrap.
		await newcomer.goto(
			`${fastLink.pathname}${fastLink.search}${fastLink.hash}`,
		);
		await expect(newcomer.getByTestId("workspace")).toBeVisible({
			timeout: DERIVE_TIMEOUT,
		});
		const counts = await pool.query(
			`select
			 (select count(*)::int from membership_key mk
			  join invite i on i.workspace_id = mk.workspace_id
			  where i.token = $1 and mk.user_id = i.claimed_by) as keys,
			 (select count(*)::int from key_grant_request r
			  join invite i on i.workspace_id = r.workspace_id
			  where i.token = $1 and r.user_id = i.claimed_by) as requests`,
			[token],
		);
		expect(counts.rows[0]).toEqual({ keys: 1, requests: 1 });

		// The same kind of generated invite, with its fragment deliberately
		// omitted, takes the original async path and leaves a pending grant.
		const fallbackLink = new URL(await invite(owner, fallbackEmail));
		await fallback.goto(
			`/accept?token=${encodeURIComponent(new URLSearchParams(fallbackLink.hash.slice(1)).get("token") as string)}`,
		);
		await fallback.getByTestId("accept-email").fill(fallbackEmail);
		await fallback.getByTestId("accept-password").fill(PASSWORD);
		await fallback.getByTestId("accept-submit").click();
		await expect(fallback.getByTestId("signup-notice")).toBeVisible();
		await fallback.getByTestId("accept-password").fill(PASSWORD);
		await fallback.getByTestId("accept-submit").click();
		await expect(fallback.getByTestId("workspace")).toBeVisible({
			timeout: DERIVE_TIMEOUT,
		});
		const pending = await pool.query(
			`select r.state from key_grant_request r
			 join invite i on i.workspace_id = r.workspace_id
			 join "user" u on u.id = r.user_id
			 where i.token = $1 and u.email = $2`,
			[
				new URLSearchParams(fallbackLink.hash.slice(1)).get("token"),
				fallbackEmail,
			],
		);
		expect(pending.rows).toEqual([{ state: "key_pending" }]);
		expect(keyringErrors).toEqual([]);
	} finally {
		await pool.end();
		await ownerContext.close();
		await fastContext.close();
		await fallbackContext.close();
	}
});
