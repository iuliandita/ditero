import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import { queriesBlockedBy } from "../support/auth-locks.ts";
import { currentTOTP } from "../totp.ts";
import { goToSettings, leaveSettings, signUp, uniqueEmail } from "./helpers.ts";

// Every assertion here that waits on an auth round trip carries an explicit
// budget: the default only ever fit while this file happened to run first, so
// the test asserted its own position in the suite as much as the behaviour.
// SIGNUP_TIMEOUT is the suite-wide budget for "the app is booted and its initial
// Zero sync has landed"; ENROLL_TIMEOUT is the post-interaction budget the other
// specs use, and covers the WebAuthn virtual-authenticator ceremony plus the
// registration round trip and the list re-render.
test.describe.configure({ timeout: 90_000 });
const SIGNUP_TIMEOUT = 30_000;
const ENROLL_TIMEOUT = 15_000;

async function signUpThroughForm(
	page: import("@playwright/test").Page,
	email: string,
) {
	await page.goto("/");
	await page.getByTestId("email").fill(email);
	await page.getByTestId("signup-mode").click();
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signup").click();
	await expect(page.getByTestId("signup-notice")).toBeVisible();
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signin").click();
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
	await goToSettings(page);
}

test("login form accepts Enter and has no serious accessibility violations", async ({
	page,
}) => {
	await page.goto("/");
	await expect(page.getByLabel("Email address")).toBeVisible();
	await page.addStyleTag({
		content:
			"*,*::before,*::after{animation:none!important;transition:none!important}",
	});
	const { violations } = await new AxeBuilder({ page }).analyze();
	expect(
		violations.filter((v) => v.impact === "serious" || v.impact === "critical"),
	).toEqual([]);

	const email = uniqueEmail("enter-login");
	await signUpThroughForm(page, email);
	await page.getByTestId("sign-out").click();
	await page.getByTestId("email").fill(email);
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("password").press("Enter");
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
});

test("sign up validates the form before making an auth request", async ({
	page,
}) => {
	const requests: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/api/auth/sign-up/email"))
			requests.push(request.url());
	});
	await page.goto("/");
	await page.getByTestId("email").fill("invalid-email");
	await page.getByTestId("signup-mode").click();
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signup").click();
	await expect(page.getByTestId("email")).toBeFocused();
	expect(
		await page
			.getByTestId("email")
			.evaluate((input: HTMLInputElement) => input.validity.valid),
	).toBe(false);
	expect(requests).toEqual([]);
});

test("account creation requires explicit intent and describes the configured password limits", async ({
	page,
}) => {
	const requests: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/api/auth/sign-up/email"))
			requests.push(request.url());
	});
	await page.goto("/");
	await page.getByTestId("password").fill("old-signin-password");
	await expect(page.getByTestId("password")).toHaveAttribute(
		"autocomplete",
		"current-password",
	);
	await page.getByTestId("signup-mode").click();
	await expect(
		page.getByRole("heading", { name: "Create an account" }),
	).toBeVisible();
	await expect(page.getByTestId("password")).toHaveValue("");
	await expect(page.getByTestId("password")).toHaveAttribute(
		"autocomplete",
		"new-password",
	);
	await expect(page.getByTestId("password")).toHaveAttribute("minlength", "8");
	await expect(page.getByTestId("password")).toHaveAttribute(
		"maxlength",
		"128",
	);
	await expect(page.locator("#signup-password-guidance")).toContainText(
		"8 to 128",
	);
	expect(requests).toEqual([]);
	await page.getByTestId("email").fill(uniqueEmail("short-password"));
	await page.getByTestId("password").fill("short");
	await page.getByTestId("signup").click();
	expect(
		await page
			.getByTestId("password")
			.evaluate((input: HTMLInputElement) => input.validity.valid),
	).toBe(false);
	expect(requests).toEqual([]);
	await page.getByTestId("signin-mode").click();
	await expect(page.getByTestId("signin")).toBeVisible();
	await page.getByTestId("login-recovery").click();
	await expect(
		page.getByText(
			"Ask the administrator of this Ditero instance about recovering access. For a managed account, ask your parent or guardian.",
		),
	).toBeVisible();
});

// #356: passkey and Google used to be three stacked plain-text links of equal
// weight, and an error re-centered the whole column, moving the logo ~27px.
test("login hierarchy: passkey and Google are secondary buttons, and an error does not shift the logo", async ({
	page,
}) => {
	await page.route("**/api/config", async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			json: { ...(await response.json()), socialProviders: ["google"] },
		});
	});
	await page.goto("/");

	const passkeyButton = page.getByTestId("signin-passkey");
	const googleButton = page.getByTestId("signin-google");
	await expect(passkeyButton).toHaveRole("button");
	await expect(googleButton).toHaveRole("button");
	await expect(passkeyButton.locator("svg")).toBeVisible();
	await expect(googleButton.locator("svg")).toBeVisible();

	const logo = page.getByText("Ditero", { exact: true });
	const before = await logo.boundingBox();
	if (!before) throw new Error("logo not found before the error");

	await page.getByTestId("email").fill(uniqueEmail("hierarchy"));
	await page.getByTestId("password").fill("wrong-password");
	await page.getByTestId("signin").click();
	await expect(page.getByRole("alert")).toBeVisible();

	const after = await logo.boundingBox();
	if (!after) throw new Error("logo not found after the error");
	expect(after.y).toBe(before.y);
});

test("offline passkey loading reports failure and recovers on reopening settings", async ({
	page,
	context,
}) => {
	await signUp(page, uniqueEmail("offline-passkeys"));
	const pageErrors: string[] = [];
	page.on("pageerror", (error) =>
		pageErrors.push(error.stack ?? error.message),
	);
	const failedLoad = page.waitForEvent("requestfailed", {
		predicate: (request) =>
			new URL(request.url()).pathname ===
			"/api/auth/passkey/list-user-passkeys",
	});
	await context.setOffline(true);
	try {
		await goToSettings(page);
		await failedLoad;
		await expect(
			page.locator("#settings-security").getByRole("alert"),
		).toHaveText("Could not load passkeys");
		await expect(page.getByTestId("passkeys-empty")).toHaveCount(0);
		expect(pageErrors).toEqual([]);
		await context.setOffline(false);
		await leaveSettings(page);
		const loaded = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname ===
					"/api/auth/passkey/list-user-passkeys" && response.ok(),
		);
		await goToSettings(page);
		await loaded;
		await expect(page.getByTestId("passkeys-empty")).toBeVisible();
		await expect(
			page.locator("#settings-security").getByRole("alert"),
		).toHaveCount(0);
		expect(pageErrors).toEqual([]);
	} finally {
		await context.setOffline(false);
		await test.info().attach("passkey-load-page-errors", {
			body: JSON.stringify(pageErrors),
			contentType: "application/json",
		});
	}
});

test("enrolls after password confirmation and supports passkey-only sign-in and enrollment", async ({
	browser,
}) => {
	const context = await browser.newContext();
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const addAuthenticator = () =>
		cdp.send("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				transport: "internal",
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});
	const { authenticatorId } = await addAuthenticator();

	const email = uniqueEmail("passkey");
	await signUp(page, email);
	await goToSettings(page);
	await page.getByTestId("add-passkey").click();
	const confirmation = page.getByRole("dialog", {
		name: "Confirm your password",
	});
	const password = confirmation.getByLabel("Current password");
	await expect(password).toBeFocused();
	await password.fill("wrong-password");
	await password.press("Enter");
	await expect(confirmation.getByRole("alert")).toHaveText(
		"Incorrect password.",
	);
	await expect(page.getByTestId("passkey-item")).toHaveCount(0);
	await password.fill("pw-123456");
	await password.press("Enter");
	await expect(page.getByTestId("passkey-item")).toContainText("This device", {
		timeout: ENROLL_TIMEOUT,
	});

	const spent = await page.request.get(
		"/api/auth/passkey/generate-register-options",
	);
	expect(spent.status()).toBe(403);
	expect(await spent.json()).toMatchObject({
		code: "PASSWORD_CONFIRMATION_REQUIRED",
	});

	await page.getByTestId("sign-out").click();
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const removed = await pool.query(
			`delete from account using "user"
			 where account.user_id="user".id and "user".email=$1 and provider_id='credential'`,
			[email],
		);
		expect(removed.rowCount).toBe(1);
	} finally {
		await pool.end();
	}
	await expect(page.getByTestId("signin-passkey")).toBeVisible();
	await page.getByTestId("signin-passkey").click();
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
	await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
	await addAuthenticator();
	await goToSettings(page);
	await page.getByTestId("add-passkey").click();
	await expect(page.getByTestId("passkey-item")).toHaveCount(2, {
		timeout: ENROLL_TIMEOUT,
	});
	await expect(confirmation).toHaveCount(0);
	const proofPool = new Pool({
		connectionString: process.env.E2E_DATABASE_URL,
	});
	try {
		const expired = await proofPool.query(
			`update verification v set expires_at=now()-interval '1 second'
			 from session s join "user" u on u.id=s.user_id
			 where u.email=$1 and s.expires_at>now()
			 and v.identifier='ditero-factor-confirmation:' || s.id || ':sign-in:sign-in'`,
			[email],
		);
		expect(expired.rowCount).toBe(1);
	} finally {
		await proofPool.end();
	}
	await page.getByTestId("enable-2fa").click();
	await expect(page.getByRole("alert")).toHaveText(
		"Sign in again to confirm this change.",
	);
	await expect(page.getByTestId("totp-uri")).toHaveCount(0);
	await context.close();
});

test("linking a social provider prompts for the current password and retries the link", async ({
	page,
}) => {
	await signUp(page, uniqueEmail("link-provider"));
	await page.route("**/api/config", async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			json: { ...(await response.json()), socialProviders: ["google"] },
		});
	});
	await goToSettings(page);
	const provider = page.getByTestId("linked-provider-google");
	const refusal = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/api/auth/link-social" &&
			response.status() === 403,
	);
	await provider.getByRole("button", { name: "Link Google" }).click();
	expect(await (await refusal).json()).toMatchObject({
		code: "PASSWORD_CONFIRMATION_REQUIRED",
	});
	const confirmation = page.getByRole("dialog", {
		name: "Confirm your password",
	});
	const password = confirmation.getByLabel("Current password");
	await password.fill("pw-123456");
	const retry = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/api/auth/link-social",
	);
	await password.press("Enter");
	// The browser fixture does not configure Google. Reaching provider lookup
	// proves that the retry passed the real server's confirmation guard.
	expect(await (await retry).json()).toMatchObject({
		code: "PROVIDER_NOT_FOUND",
	});
	await expect(confirmation).toHaveCount(0);
});

test("supports TOTP enrollment, step-up, recovery, and disable", async ({
	page,
}) => {
	const email = uniqueEmail("totp");
	const password = "pw-123456";
	await signUp(page, email);
	await goToSettings(page);
	await page.getByTestId("security-password").fill(password);
	await page.getByTestId("enable-2fa").click();

	const totpURI = await page.getByTestId("totp-uri").textContent();
	if (!totpURI) throw new Error("missing TOTP URI");
	const secret = new URL(totpURI).searchParams.get("secret");
	if (!secret) throw new Error("missing TOTP secret");
	const backupCode = await page
		.getByTestId("backup-code")
		.first()
		.textContent();
	if (!backupCode) throw new Error("missing backup code");

	await page.getByTestId("totp-code").fill(currentTOTP(secret));
	await page.getByTestId("verify-2fa").click();
	await expect(page.getByTestId("two-factor-status")).toHaveText("Enabled", {
		timeout: ENROLL_TIMEOUT,
	});

	await page.getByTestId("sign-out").click();
	await page.getByTestId("email").fill(email);
	await page.getByTestId("password").fill(password);
	await page.getByTestId("signin").click();
	await expect(page.getByTestId("two-factor-challenge")).toBeVisible({
		timeout: ENROLL_TIMEOUT,
	});
	await page.getByTestId("two-factor-code").fill(currentTOTP(secret));
	await page.getByTestId("two-factor-code").press("Enter");
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
	await goToSettings(page);

	await page.getByTestId("sign-out").click();
	await page.getByTestId("email").fill(email);
	await page.getByTestId("password").fill(password);
	await page.getByTestId("signin").click();
	await page.getByTestId("backup-code-input").fill(backupCode);
	await page.getByTestId("verify-backup-code").click();
	await expect(page.getByTestId("workspace")).toBeVisible({
		timeout: SIGNUP_TIMEOUT,
	});
	await goToSettings(page);

	await page.getByTestId("security-password").fill(password);
	await page.getByTestId("disable-2fa").click();
	await expect(page.getByTestId("two-factor-status")).toHaveText("Disabled", {
		timeout: ENROLL_TIMEOUT,
	});
});

// #193: two different 403s used to render the same flat "sign up failed".
// The app's own same-origin guard (src/auth/auth.ts) runs ahead of Better Auth,
// so this is the failure a self-hoster meets first: the browser reached the app
// on an address that is not BETTER_AUTH_URL and is not in TRUSTED_ORIGINS. The
// suite's servers trust localhost:5173 only; the request is re-sent with another
// origin rather than fulfilled, so the 403 is the real guard's answer.
test("an untrusted origin says so instead of failing blankly", async ({
	page,
}) => {
	// Re-issued from node rather than route.continue(): Chromium will not let a
	// page rewrite its own Origin. The server still produces the response.
	await page.route("**/api/auth/sign-up/email", async (route) => {
		const response = await route.fetch({
			headers: { ...route.request().headers(), origin: "http://10.0.0.5:5173" },
		});
		await route.fulfill({ response });
	});
	await page.goto("/");
	await page.getByTestId("email").fill(uniqueEmail("origin"));
	await page.getByTestId("signup-mode").click();
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signup").click();

	await expect(
		page.getByText(
			"This address is not trusted by the server. Ask the operator to add it to the instance's trusted origins.",
		),
	).toBeVisible({ timeout: ENROLL_TIMEOUT });
	await expect(page.getByText("sign up failed")).toHaveCount(0);
});

// The gate needs an instance in bootstrap/closed mode, which this suite's
// servers are not (DITERO_REGISTRATION_MODE=open), so the refusal is injected.
// The body is not invented: tests/integration/auth-error-codes.test.ts pins
// that the server emits exactly this code and message.
test("the invite-only gate names itself instead of failing blankly", async ({
	page,
}) => {
	await page.route("**/api/auth/sign-up/email", (route) =>
		route.fulfill({
			status: 403,
			contentType: "application/json",
			body: JSON.stringify({
				message: "Registration requires an invitation",
				code: "REGISTRATION_INVITE_REQUIRED",
			}),
		}),
	);
	await page.goto("/");
	await page.getByTestId("email").fill(uniqueEmail("gate"));
	await page.getByTestId("signup-mode").click();
	await page.getByTestId("password").fill("pw-123456");
	await page.getByTestId("signup").click();

	await expect(
		page.getByText(
			"This instance only accepts new accounts by invitation. Ask an admin to invite you.",
		),
	).toBeVisible({ timeout: ENROLL_TIMEOUT });
	await expect(page.getByText("sign up failed")).toHaveCount(0);
});

test("passkey enrollment rechecks its session after waiting for the user lock", async ({
	page,
	context,
}) => {
	const cdp = await context.newCDPSession(page);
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
	const email = uniqueEmail("passkey-write");
	await signUp(page, email);
	await goToSettings(page);
	await page.getByTestId("add-passkey").click();
	const confirmation = page.getByRole("dialog", {
		name: "Confirm your password",
	});
	const password = confirmation.getByLabel("Current password");
	await password.fill("pw-123456");

	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	const blocker = await pool.connect();
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		const {
			rows: [{ id }],
		} = await blocker.query('select id from "user" where email=$1 for update', [
			email,
		]);
		const registration = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname ===
				"/api/auth/passkey/verify-registration",
			{ timeout: ENROLL_TIMEOUT },
		);
		// If setup fails, still release the lock before Playwright tears down the page.
		void registration.catch(() => undefined);
		await password.press("Enter");
		await expect
			.poll(() => queriesBlockedBy(pool, pid), { timeout: ENROLL_TIMEOUT })
			.toEqual([
				expect.stringMatching(/^select id from "user".*for no key update$/),
			]);
		const sessions = await blocker.query(
			"delete from session where user_id=$1",
			[id],
		);
		expect(sessions.rowCount).toBe(1);
		await blocker.query("commit");
		const response = await registration;
		expect(response.status()).toBe(401);
		expect(await response.json()).toMatchObject({ code: "SESSION_REQUIRED" });
		expect(
			(await pool.query("select id from passkey where user_id=$1", [id])).rows,
		).toEqual([]);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pool.end();
	}
});

test("passkey sign-in rechecks the verified credential after waiting for the user lock", async ({
	browser,
}) => {
	const context = await browser.newContext();
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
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
	const email = uniqueEmail("passkey-sign-in-race");
	await signUp(page, email);
	await goToSettings(page);
	await page.getByTestId("add-passkey").click();
	const password = page
		.getByRole("dialog", { name: "Confirm your password" })
		.getByLabel("Current password");
	await password.fill("pw-123456");
	await password.press("Enter");
	await expect(page.getByTestId("passkey-item")).toHaveCount(1, {
		timeout: ENROLL_TIMEOUT,
	});
	await page.getByTestId("sign-out").click();
	await expect(page.getByTestId("signin-passkey")).toBeVisible();
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	const blocker = await pool.connect();
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		const {
			rows: [{ id }],
		} = await blocker.query('select id from "user" where email=$1 for update', [
			email,
		]);
		const response = page.waitForResponse((result) =>
			result.url().endsWith("/api/auth/passkey/verify-authentication"),
		);
		await page.getByTestId("signin-passkey").click();
		await expect
			.poll(() => queriesBlockedBy(pool, pid), { timeout: ENROLL_TIMEOUT })
			.toEqual([
				expect.stringMatching(/^select id from "user".*for no key update$/),
			]);
		expect(
			(await blocker.query("delete from passkey where user_id=$1", [id]))
				.rowCount,
		).toBe(1);
		await blocker.query("commit");
		const result = await response;
		expect(result.status()).toBe(401);
		expect(await result.json()).toMatchObject({ code: "SESSION_REQUIRED" });
		expect(
			(await pool.query("select id from session where user_id=$1", [id]))
				.rowCount,
		).toBe(0);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pool.end();
		await context.close();
	}
});

test("passkey removal confirms the password before deleting the row", async ({
	page,
}) => {
	const email = uniqueEmail("passkey-removal");
	await signUp(page, email);
	const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
	try {
		const inserted = await pool.query(
			`insert into passkey (id,name,public_key,user_id,credential_id,counter,device_type,backed_up)
			 select $2,'Backup device','public-key',id,$2,0,'singleDevice',false
			 from "user" where email=$1`,
			[email, email],
		);
		expect(inserted.rowCount).toBe(1);
		await goToSettings(page);
		const passkey = page.getByTestId("passkey-item");
		await passkey.getByRole("button", { name: "Remove" }).click();
		const confirmation = page.getByRole("dialog", {
			name: "Confirm your password",
		});
		await expect(confirmation).toBeVisible();
		await expect(passkey).toContainText("Backup device");
		const password = confirmation.getByLabel("Current password");
		await password.fill("pw-123456");
		await password.press("Enter");
		await expect(page.getByTestId("passkeys-empty")).toBeVisible();
		expect(
			(await pool.query("select id from passkey where id=$1", [email]))
				.rowCount,
		).toBe(0);
	} finally {
		await pool.end();
	}
});

for (const provider of ["google", "saml-fixture"]) {
	test(`unlinking ${provider} confirms the password in Settings`, async ({
		page,
	}) => {
		const email = uniqueEmail("unlink-factor");
		await signUp(page, email);
		await page.route("**/api/config", async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				json: {
					...(await response.json()),
					socialProviders: ["google"],
					ssoProviders: [
						{ id: "saml-fixture", name: "Corp SSO", protocol: "saml" },
					],
				},
			});
		});
		const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL });
		try {
			const seeded = await pool.query(
				`insert into account (id,account_id,provider_id,user_id,updated_at)
				 select $1,$1,$2,id,now() from "user" where email=$1`,
				[email, provider],
			);
			expect(seeded.rowCount).toBe(1);
			await goToSettings(page);
			const button =
				provider === "google"
					? page
							.getByTestId("linked-provider-google")
							.getByRole("button", { name: "Unlink Google" })
					: page.getByTestId("sso-unlink");
			await button.click();
			if (provider === "google")
				await page
					.getByRole("button", { name: "Confirm unlinking Google" })
					.click();
			const dialog = page.getByRole("dialog", {
				name: "Confirm your password",
			});
			await expect(dialog).toBeVisible();
			expect(
				(await pool.query("select id from account where id=$1", [email]))
					.rowCount,
			).toBe(1);
			const password = dialog.getByLabel("Current password");
			await password.fill("pw-123456");
			await password.press("Enter");
			await expect(
				provider === "google"
					? page.getByRole("button", { name: "Link Google" })
					: page.getByTestId("sso-link"),
			).toBeVisible();
			expect(
				(await pool.query("select id from account where id=$1", [email]))
					.rowCount,
			).toBe(0);
		} finally {
			await pool.end();
		}
	});
}

test("a confirmation limit offers sign-out of other sessions after password sign-in", async ({
	browser,
	page,
}) => {
	const email = uniqueEmail("confirm-recovery");
	await signUp(page, email);
	const other = await browser.newContext();
	try {
		const origin = new URL(page.url()).origin;
		const signedIn = await other.request.post(
			`${origin}/api/auth/sign-in/email`,
			{
				headers: { Origin: origin },
				data: { email, password: "pw-123456" },
			},
		);
		expect(signedIn.ok()).toBe(true);
		await goToSettings(page);
		await page.getByTestId("add-passkey").click();
		const dialog = page.getByRole("dialog", { name: "Confirm your password" });
		const password = dialog.getByLabel("Current password");
		for (let n = 0; n < 3; n++) {
			await password.fill("wrong-password");
			await password.press("Enter");
			await expect(dialog.getByRole("alert")).toHaveText("Incorrect password.");
			await expect(password).toHaveValue("");
		}
		await password.fill("pw-123456");
		await password.press("Enter");
		await dialog
			.getByRole("button", { name: "Sign out other sessions" })
			.click();
		await expect(dialog.getByRole("status")).toContainText(
			"Other sessions are signed out",
		);
		expect(
			await (await other.request.get(`${origin}/api/auth/get-session`)).json(),
		).toBeNull();
	} finally {
		await other.close();
	}
});
