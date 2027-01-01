import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
	sign,
} from "node:crypto";
import { runWithTransaction } from "@better-auth/core/context";
import { APIError, getAuthStateVerificationIdentifier } from "better-auth";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { FactorAction } from "../../src/domain/factor-action.ts";
import { queriesBlockedBy } from "../support/auth-locks.ts";
import {
	BASE,
	finishOAuth,
	json,
	mockProviderEndpoints,
	nowSeconds,
	signingKey,
	startOAuth,
} from "../support/oauth-mocks.ts";
import { currentTOTP } from "../totp.ts";
import { resetAuthFixture } from "./reset-auth-fixture.ts";

const ISSUER = "https://idp.example.test";
const PASSWORD = "pw-123456";
const CONFIRM = "/confirm-sign-in-factor";
const OPTIONS = "/passkey/generate-register-options";
const VERIFY = "/passkey/verify-registration";
const LINK = "/link-social";
const DELETE = "/passkey/delete-passkey";
const UNLINK = "/unlink-account";
const REVOKE = "/revoke-other-sessions";
const OIDC_LINK = { provider: "family", callbackURL: "/done" };

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const admin = new Pool({ connectionString: databaseURL });
let app: typeof import("../../src/auth/auth.ts");
let pool: typeof import("../../src/db/client.ts")["pool"] | undefined;
let nonce: string;

beforeAll(async () => {
	vi.stubEnv("DITERO_REGISTRATION_MODE", "open");
	vi.stubEnv("DITERO_OIDC_PROVIDERS", "family");
	vi.stubEnv("DITERO_OIDC_FAMILY_ISSUER", ISSUER);
	vi.stubEnv("DITERO_OIDC_FAMILY_CLIENT_ID", "ditero");
	vi.stubEnv("DITERO_OIDC_FAMILY_CLIENT_SECRET", "fixture-secret");
	const key = await signingKey();
	mockProviderEndpoints([
		({ url }) =>
			url.pathname === "/.well-known/openid-configuration"
				? json({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
						id_token_signing_alg_values_supported: ["RS256"],
					})
				: undefined,
		({ url }) => (url.pathname === "/keys" ? json(key.jwks) : undefined),
		async ({ url }) =>
			url.pathname === "/token"
				? json({
						access_token: "oidc-fixture-token",
						token_type: "Bearer",
						id_token: await key.sign({
							iss: ISSUER,
							aud: "ditero",
							sub: "passwordless",
							email: "passwordless@example.test",
							email_verified: true,
							name: "Passwordless fixture",
							nonce,
							iat: nowSeconds(),
							exp: nowSeconds() + 300,
						}),
					})
				: undefined,
	]);
	app = await import("../../src/auth/auth.ts");
	({ pool } = await import("../../src/db/client.ts"));
});

beforeEach(async () => {
	await resetAuthFixture(admin);
	await admin.query(
		"delete from rate_bucket where key like 'auth:confirm-password-peer:%'",
	);
});

afterAll(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await pool?.end();
	await admin.end();
});

function request(
	path: string,
	cookie = "",
	body?: object,
	origin = BASE,
	peer?: string,
) {
	return app.handleAuthRequest(
		new Request(`${BASE}/api/auth${path}`, {
			method: body ? "POST" : "GET",
			headers: { "content-type": "application/json", origin, cookie },
			body: body && JSON.stringify(body),
		}),
		peer,
	);
}

const withoutFactorCookies = (cookie: string) =>
	cookie
		.split("; ")
		.filter((entry) => !entry.includes(".ditero_factor_"))
		.join("; ");

const jar = (cookie: string) =>
	new Map(
		cookie
			.split("; ")
			.filter(Boolean)
			.map((entry) => {
				const at = entry.indexOf("=");
				return [entry.slice(0, at), entry.slice(at + 1)];
			}),
	);

function cookies(response: Response) {
	return response.headers
		.getSetCookie()
		.map((line) => line.split(";", 1)[0])
		.join("; ");
}

async function signIn(email: string) {
	const response = await request("/sign-in/email", "", {
		email,
		password: PASSWORD,
	});
	expect(response.status, await response.clone().text()).toBe(200);
	return cookies(response);
}

async function passwordAccount() {
	const email = `${randomUUID()}@factor.test`;
	const response = await request("/sign-up/email", "", {
		email,
		name: "Fixture",
		password: PASSWORD,
	});
	expect(response.status).toBe(200);
	return { email, cookie: await signIn(email) };
}

async function expectError(response: Response, status: number, code: string) {
	expect(response.status, await response.clone().text()).toBe(status);
	expect(await response.json()).toMatchObject({ code });
}

const passwordRequired = (response: Response) =>
	expectError(response, 403, "PASSWORD_CONFIRMATION_REQUIRED");

async function confirm(
	cookie: string,
	action: FactorAction,
	password: string | null = PASSWORD,
) {
	const confirmed = await request(CONFIRM, cookie, {
		action,
		...(password === null ? {} : { password }),
	});
	expect(confirmed.status, await confirmed.clone().text()).toBe(200);
	expect(await confirmed.json()).toEqual({ status: true });
	return `${cookie}; ${cookies(confirmed)}`;
}

test("two-factor enrollment, sign-in and password disable complete with one database connection", async () => {
	const authPool = pool;
	if (!authPool) throw new Error("Missing auth pool");
	const userId = randomUUID();
	const email = `${userId}@factor.test`;
	const { password } = await app.auth.$context;
	await admin.query('insert into "user" (id,name,email) values ($1,$2,$3)', [
		userId,
		"Two-factor fixture",
		email,
	]);
	await admin.query(
		"insert into account (id,account_id,provider_id,user_id,password,updated_at) values ($1,$2,'credential',$2,$3,now())",
		[randomUUID(), userId, await password.hash(PASSWORD)],
	);
	const max = authPool.options.max;
	authPool.options.max = 1;
	try {
		const cookie = await signIn(email);
		const setup = await enablePasswordTOTP(cookie);
		expect((await request("/sign-out", setup.cookie, {})).status).toBe(200);
		const pending = await beginTwoFactorSignIn(email);
		expect(
			(
				await admin.query(
					'select s.id from session s join "user" u on s.user_id=u.id where u.email=$1',
					[email],
				)
			).rowCount,
		).toBe(0);
		const verified = await request(
			"/two-factor/verify-totp",
			pending,
			setup.totp(),
		);
		expect(verified.status, await verified.clone().text()).toBe(200);
		expect(cookies(verified)).toContain("ditero_factor_sign-in");
		const disabled = await request("/two-factor/disable", cookies(verified), {
			password: PASSWORD,
		});
		expect(disabled.status, await disabled.clone().text()).toBe(200);
		expect(
			(
				await admin.query(
					'select two_factor_enabled from "user" where email=$1',
					[email],
				)
			).rows,
		).toEqual([{ two_factor_enabled: false }]);
		expect(authPool.totalCount).toBe(1);
	} finally {
		authPool.options.max = max;
	}
}, 15_000);

const factorRoutes = [
	{ path: OPTIONS, action: "add-passkey", body: undefined },
	{
		path: VERIFY,
		action: "add-passkey",
		body: { response: {}, createSession: true },
	},
	{ path: DELETE, action: "remove-passkey", body: { id: "missing" } },
	{ path: LINK, action: "link-social", body: OIDC_LINK },
	{
		path: LINK,
		action: "link-social",
		body: { provider: "google", idToken: { token: "fixture" } },
	},
	{ path: UNLINK, action: "unlink-provider", body: { accountId: "missing" } },
] as const;

test.each(
	factorRoutes,
)("requires an unexpired browser proof for $path ($body)", async ({
	path,
	action,
	body,
}) => {
	const { email, cookie } = await passwordAccount();
	await expectError(await request(path, "", body), 401, "SESSION_REQUIRED");
	await passwordRequired(await request(path, cookie, body));

	const confirmed = await confirm(cookie, action);
	await passwordRequired(await request(path, cookie, body));
	const other = await signIn(email);
	const separateBrowser = `${other}; ${confirmed.split("; ").at(-1)}`;
	await passwordRequired(await request(path, separateBrowser, body));

	await admin.query(
		"update verification set expires_at=now()-interval '1 second' where identifier like 'ditero-factor-confirmation:%'",
	);
	await passwordRequired(await request(path, confirmed, body));
});

test("a confirmation ends when the stored password is replaced", async () => {
	const { email, cookie } = await passwordAccount();
	const other = await passwordAccount();
	const confirmed = await confirm(cookie, "add-passkey");
	expect((await request(OPTIONS, confirmed)).status).toBe(200);
	await admin.query(
		`update account set password = (select a.password from account a join "user" u
		 on u.id = a.user_id where u.email = $2 and a.provider_id = 'credential')
		 where provider_id = 'credential' and user_id = (select id from "user" where email = $1)`,
		[email, other.email],
	);
	await passwordRequired(await request(OPTIONS, confirmed));
});

test("confirmation sets a short-lived HttpOnly cookie and stores its hash", async () => {
	const { cookie } = await passwordAccount();
	const response = await request(CONFIRM, cookie, {
		action: "add-passkey",
		password: PASSWORD,
	});
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	const [proof] = response.headers.getSetCookie();
	expect(proof).toMatch(/Path=\/api\/auth\/passkey(?:;|$)/i);
	expect(proof).toMatch(/HttpOnly/i);
	expect(proof).toMatch(/SameSite=Strict/i);
	expect(proof).toMatch(/Max-Age=300/i);
	const nameValue = proof.split(";", 1)[0];
	const secret = nameValue.slice(nameValue.indexOf("=") + 1);
	const { rows } = await admin.query(
		"select value from verification where identifier like 'ditero-factor-confirmation:%:add-passkey:%'",
	);
	expect(rows).toHaveLength(1);
	expect(rows[0].value).toContain(
		createHash("sha256").update(secret).digest("hex"),
	);
	expect(rows[0].value).not.toContain(secret);
	await passwordRequired(await request(OPTIONS, `${cookie}; ${nameValue}x`));
	expect((await request(OPTIONS, `${cookie}; ${nameValue}`)).status).toBe(200);
});

test("only the correct password proves the selected action in an older live session", async () => {
	const { cookie } = await passwordAccount();
	await admin.query("update session set created_at=now()-interval '2 days'");
	const body = { action: "add-passkey", password: PASSWORD };
	expect((await request(CONFIRM, cookie, { password: PASSWORD })).status).toBe(
		400,
	);
	expect(
		(await request(CONFIRM, cookie, { ...body, action: "other" })).status,
	).toBe(400);
	await expectError(await request(CONFIRM, "", body), 401, "UNAUTHORIZED");
	await expectError(
		await request(CONFIRM, cookie, body, "https://untrusted.example.test"),
		403,
		"INVALID_ORIGIN",
	);
	await expectError(
		await request(CONFIRM, cookie, { ...body, password: "wrong-password" }),
		400,
		"INVALID_PASSWORD",
	);
	await passwordRequired(await request(OPTIONS, cookie));

	const confirmed = await confirm(cookie, "add-passkey");
	expect((await request(OPTIONS, confirmed)).status).toBe(200);
	await passwordRequired(await request(LINK, confirmed, OIDC_LINK));
	const renamed = confirmed.replace(
		"ditero_factor_add-passkey",
		"ditero_factor_link-social",
	);
	await passwordRequired(await request(LINK, renamed, OIDC_LINK));
	expect(
		(await request(LINK, await confirm(cookie, "link-social"), OIDC_LINK))
			.status,
	).toBe(200);

	const change = await request("/change-password", cookie, {
		currentPassword: PASSWORD,
		newPassword: "pw-changed-123",
	});
	expect(change.status).toBe(200);
	await passwordRequired(await request(OPTIONS, cookies(change)));
	await passwordRequired(await request(LINK, cookies(change), OIDC_LINK));
});

test("a passkey challenge belongs to the confirmed session that requested it", async () => {
	const { email, cookie } = await passwordAccount();
	const first = await confirm(cookie, "add-passkey");
	const other = await confirm(await signIn(email), "add-passkey");
	const options = await request(OPTIONS, first);
	expect(options.status).toBe(200);
	await expectError(
		await request(VERIFY, `${other}; ${cookies(options)}`, { response: {} }),
		401,
		"SESSION_REQUIRED",
	);
});

test("a successful social link start spends one link confirmation", async () => {
	const { cookie } = await passwordAccount();
	const confirmed = await confirm(cookie, "link-social");
	await passwordRequired(await request(VERIFY, confirmed, { response: {} }));
	await expectError(
		await request(LINK, confirmed, {
			provider: "google",
			callbackURL: "/done",
		}),
		404,
		"PROVIDER_NOT_FOUND",
	);
	const links = await Promise.all([
		request(LINK, confirmed, OIDC_LINK),
		request(LINK, confirmed, OIDC_LINK),
	]);
	expect(links.map((result) => result.status).sort()).toEqual([200, 403]);
	await passwordRequired(await request(LINK, confirmed, OIDC_LINK));
});

test("a new confirmation can start a link after the provider throws", async () => {
	const { cookie } = await passwordAccount();
	const provider = (await app.auth.$context).socialProviders.find(
		({ id }) => id === OIDC_LINK.provider,
	);
	if (!provider) throw new Error("Missing fixture provider");
	const authorize = vi
		.spyOn(provider, "createAuthorizationURL")
		.mockRejectedValueOnce(new Error("Fixture authorization failure"));
	try {
		const first = await confirm(cookie, "link-social");
		expect((await request(LINK, first, OIDC_LINK)).status).toBe(500);
		expect(authorize).toHaveBeenCalledOnce();
		await passwordRequired(await request(LINK, first, OIDC_LINK));
		const confirmed = await confirm(cookie, "link-social");
		const linked = await request(LINK, confirmed, OIDC_LINK);
		expect(linked.status, await linked.clone().text()).toBe(200);
		await passwordRequired(await request(LINK, confirmed, OIDC_LINK));
	} finally {
		authorize.mockRestore();
	}
});

async function signInWithOidc() {
	const handler = { handler: app.handleAuthRequest };
	const started = await startOAuth(handler, "family");
	nonce = started.authorization.searchParams.get("nonce") ?? "";
	const outcome = await finishOAuth(handler, "family", started);
	expect(outcome.error).toBeNull();
	const cookie = [...outcome.jar]
		.map(([name, value]) => `${name}=${value}`)
		.join("; ");
	return { cookie, location: outcome.location };
}

test("OIDC sign-in proof stays with its browser and session refresh does not renew it", async () => {
	const { cookie } = await signInWithOidc();
	const withoutProof = withoutFactorCookies(cookie);
	await expectError(
		await request(OPTIONS, withoutProof),
		403,
		"SESSION_NOT_FRESH",
	);
	await expectError(
		await request(CONFIRM, withoutProof, { action: "add-passkey" }),
		403,
		"SESSION_NOT_FRESH",
	);
	await expectError(
		await request(OPTIONS, cookie),
		403,
		"SIGN_IN_CONFIRMATION_REQUIRED",
	);
	const passkey = await confirm(cookie, "add-passkey", null);
	const options = await request(OPTIONS, passkey);
	expect(options.status, await options.clone().text()).toBe(200);
	await expectError(
		await request(LINK, passkey, OIDC_LINK),
		403,
		"SIGN_IN_CONFIRMATION_REQUIRED",
	);
	const linked = await request(
		LINK,
		await confirm(cookie, "link-social", null),
		OIDC_LINK,
	);
	expect(linked.status).toBe(200);
	await admin.query(
		"update verification set expires_at=now()-interval '1 second' where identifier like 'ditero-factor-confirmation:%'",
	);
	// Force Better Auth to refresh the live session on read.
	await admin.query("update session set expires_at=now()+interval '1 day'");
	expect((await request("/get-session", cookie)).status).toBe(200);
	await expectError(await request(OPTIONS, passkey), 403, "SESSION_NOT_FRESH");
	const recent = await signInWithOidc();
	expect(
		(await request(OPTIONS, await confirm(recent.cookie, "add-passkey", null)))
			.status,
	).toBe(200);
	await expectError(await request(OPTIONS, cookie), 403, "SESSION_NOT_FRESH");
});

test.each([
	["/two-factor/enable", { method: "totp" }],
	["/two-factor/disable", {}],
	["/two-factor/get-totp-uri", {}],
	["/two-factor/generate-backup-codes", {}],
] as const)("passwordless %s requires a recent completed sign-in", async (path, body) => {
	let { cookie } = await signInWithOidc();
	let secret: string | null = null;
	if (path !== "/two-factor/enable") {
		const enabled = await request("/two-factor/enable", cookie, {
			method: "totp",
		});
		expect(enabled.status, await enabled.clone().text()).toBe(200);
		secret = new URL((await enabled.json()).totpURI).searchParams.get("secret");
		if (!secret) throw new Error("Missing TOTP secret");
		const verified = await request("/two-factor/verify-totp", cookie, {
			code: currentTOTP(secret),
		});
		expect(verified.status, await verified.clone().text()).toBe(200);
		cookie = cookies(verified);
	}
	await admin.query(
		"update verification set expires_at=now()-interval '1 second' where identifier like 'ditero-factor-confirmation:%'",
	);
	await expectError(
		await request(path, cookie, body),
		403,
		"SESSION_NOT_FRESH",
	);
	const recent = await signInWithOidc();
	cookie = recent.cookie;
	if (secret) {
		expect(recent.location?.pathname).toBe("/two-factor");
		const verified = await request("/two-factor/verify-totp", cookie, {
			code: currentTOTP(secret),
		});
		expect(verified.status, await verified.clone().text()).toBe(200);
		cookie = cookies(verified);
	}
	const allowed = await request(path, cookie, body);
	expect(allowed.status, await allowed.clone().text()).toBe(200);
});

test("one session cannot exhaust the user's password-check budget", async () => {
	const { email, cookie } = await passwordAccount();
	const owner = await signIn(email);
	const wrong = { action: "add-passkey", password: "wrong-password" };
	for (let n = 1; n <= 3; n++)
		await expectError(
			await request(CONFIRM, cookie, wrong, BASE, `192.0.2.${n}`),
			400,
			"INVALID_PASSWORD",
		);
	const blocked = await request(CONFIRM, cookie, wrong, BASE, "192.0.2.4");
	await expectError(blocked, 429, "TOO_MANY_REQUESTS");
	expect(blocked.headers.get("retry-after")).toBe("180");
	await confirm(owner, "add-passkey");
});

test("authenticated password checks share one user's budget across sessions, routes and peers", async () => {
	const { email, cookie } = await passwordAccount();
	const other = await passwordAccount();
	const secondSession = await signIn(email);
	const thirdSession = await signIn(email);
	const wrong = { action: "add-passkey", password: "wrong-password" };
	for (let n = 1; n <= 5; n++)
		await expectError(
			await request(CONFIRM, "", { ...wrong, email }, BASE, `192.0.2.${n}`),
			401,
			"UNAUTHORIZED",
		);
	const enabled = await request("/two-factor/enable", cookie, {
		method: "totp",
		password: PASSWORD,
	});
	expect(enabled.status, await enabled.clone().text()).toBe(200);
	const secret = new URL((await enabled.json()).totpURI).searchParams.get(
		"secret",
	);
	if (!secret) throw new Error("Missing TOTP secret");
	const verified = await request("/two-factor/verify-totp", cookie, {
		code: currentTOTP(secret),
	});
	expect(verified.status, await verified.clone().text()).toBe(200);
	for (const [index, path, body] of [
		[11, CONFIRM, wrong],
		[
			12,
			"/change-password",
			{ currentPassword: wrong.password, newPassword: "changed-password" },
		],
		[13, "/two-factor/disable", wrong],
		[14, "/two-factor/get-totp-uri", wrong],
		[15, CONFIRM, wrong],
	] as const)
		await expectError(
			await request(
				path,
				index <= 12 ? secondSession : thirdSession,
				body,
				BASE,
				`192.0.2.${index}`,
			),
			400,
			"INVALID_PASSWORD",
		);

	const exhausted = await request(
		"/two-factor/generate-backup-codes",
		cookies(verified),
		{ password: PASSWORD },
		BASE,
		"192.0.2.16",
	);
	await expectError(exhausted, 429, "TOO_MANY_REQUESTS");
	expect(exhausted.headers.get("retry-after")).toBe("60");
	const signInAgain = await request("/sign-in/email", "", {
		email,
		password: PASSWORD,
	});
	expect(signInAgain.status).toBe(200);
	expect(await signInAgain.json()).toMatchObject({ twoFactorRedirect: true });
	await confirm(other.cookie, "add-passkey");
});

test("two-factor setup does not mint proof, but finishing an OIDC sign-in challenge does", async () => {
	const { cookie } = await signInWithOidc();
	const enabled = await request("/two-factor/enable", cookie, {
		method: "totp",
	});
	expect(enabled.status, await enabled.clone().text()).toBe(200);
	const secret = new URL((await enabled.json()).totpURI).searchParams.get(
		"secret",
	);
	if (!secret) throw new Error("Missing TOTP secret");
	const setup = await request("/two-factor/verify-totp", cookie, {
		code: currentTOTP(secret),
	});
	expect(setup.status, await setup.clone().text()).toBe(200);
	const setupCookie = cookies(setup);
	expect(setupCookie).toContain("session_token=");
	await expectError(
		await request(OPTIONS, setupCookie),
		403,
		"SESSION_NOT_FRESH",
	);

	const pending = await signInWithOidc();
	expect(pending.location?.pathname).toBe("/two-factor");
	await expectError(
		await request(OPTIONS, pending.cookie),
		401,
		"SESSION_REQUIRED",
	);
	const confirmed = await request("/two-factor/verify-totp", pending.cookie, {
		code: currentTOTP(secret),
	});
	expect(confirmed.status, await confirmed.clone().text()).toBe(200);
	const postSignIn = cookies(confirmed);
	expect(
		(await request(OPTIONS, await confirm(postSignIn, "add-passkey", null)))
			.status,
	).toBe(200);
});

test("successful password verification refunds its attempt without erasing failures", async () => {
	const { cookie } = await passwordAccount();
	for (let n = 0; n < 6; n++) await confirm(cookie, "add-passkey");
	const wrong = { action: "add-passkey", password: "wrong-password" };
	await expectError(
		await request(CONFIRM, cookie, wrong),
		400,
		"INVALID_PASSWORD",
	);
	await confirm(cookie, "remove-passkey");
	await expectError(
		await request(CONFIRM, cookie, wrong),
		400,
		"INVALID_PASSWORD",
	);
	const verified = await request("/verify-password", cookie, {
		password: PASSWORD,
	});
	expect(verified.status).toBe(200);
	await expectError(
		await request(CONFIRM, cookie, wrong),
		400,
		"INVALID_PASSWORD",
	);
	await expectError(
		await request(CONFIRM, cookie, wrong),
		429,
		"TOO_MANY_REQUESTS",
	);
});

test("recovery requires a fresh password sign-in in this browser and keeps the shared limit", async () => {
	const { email, cookie } = await passwordAccount();
	const other = await signIn(email);
	const wrong = { action: "add-passkey", password: "wrong-password" };
	for (const browser of [cookie, cookie, cookie, other, other])
		await expectError(
			await request(CONFIRM, browser, wrong),
			400,
			"INVALID_PASSWORD",
		);

	const recovery = await signIn(email);
	await expectError(
		await request(CONFIRM, recovery, { ...wrong, password: PASSWORD }),
		429,
		"TOO_MANY_REQUESTS",
	);
	for (const path of [REVOKE, "/revoke-sessions", "/revoke-session"])
		await expectError(
			await request(path, withoutFactorCookies(recovery), { token: "fixture" }),
			403,
			"SESSION_REVOCATION_REAUTH_REQUIRED",
		);
	expect((await request("/get-session", other)).status).toBe(200);
	expect((await request(REVOKE, recovery, {})).status).toBe(200);
	expect(await (await request("/get-session", cookie)).json()).toBeNull();
	expect(await (await request("/get-session", other)).json()).toBeNull();
	expect(await (await request("/get-session", recovery)).json()).toHaveProperty(
		"user",
	);
	await expectError(
		await request(CONFIRM, recovery, { ...wrong, password: PASSWORD }),
		429,
		"TOO_MANY_REQUESTS",
	);
});

test("only password sign-in followed by the second factor enables password-account recovery", async () => {
	const { email, cookie } = await passwordAccount();
	// Link the fixture provider through the same cross-site flow the browser uses.
	const started = await startOAuth(
		{ handler: app.handleAuthRequest },
		"family",
		{
			link: true,
			session: jar(await confirm(cookie, "link-social")),
		},
	);
	nonce = started.authorization.searchParams.get("nonce") ?? "";
	started.jar.delete("better-auth.ditero_factor_link-social");
	const linked = await finishOAuth(
		{ handler: app.handleAuthRequest },
		"family",
		started,
	);
	expect(linked.location?.pathname).toBe("/done");
	const federated = await signInWithOidc();
	await expectError(
		await request(REVOKE, federated.cookie, {}),
		403,
		"SESSION_REVOCATION_REAUTH_REQUIRED",
	);

	const enabled = await request("/two-factor/enable", cookie, {
		method: "totp",
		password: PASSWORD,
	});
	const secret = new URL((await enabled.json()).totpURI).searchParams.get(
		"secret",
	);
	if (!secret) throw new Error("Missing TOTP secret");
	const setup = await request("/two-factor/verify-totp", cookie, {
		code: currentTOTP(secret),
	});
	expect(setup.status).toBe(200);
	await expectError(
		await request(REVOKE, cookies(setup), {}),
		403,
		"SESSION_REVOCATION_REAUTH_REQUIRED",
	);

	const signIn = await request("/sign-in/email", "", {
		email,
		password: PASSWORD,
	});
	expect(await signIn.json()).toMatchObject({ twoFactorRedirect: true });
	const verified = await request("/two-factor/verify-totp", cookies(signIn), {
		code: currentTOTP(secret),
	});
	expect(verified.status, await verified.clone().text()).toBe(200);
	const recovered = await request(REVOKE, cookies(verified), {});
	expect(recovered.status, await recovered.clone().text()).toBe(200);
});

test("a provider callback rechecks its session at the credential write after reset", async () => {
	const { email, cookie } = await passwordAccount();
	const handler = { handler: app.handleAuthRequest };
	const started = await startOAuth(handler, "family", {
		link: true,
		session: jar(await confirm(cookie, "link-social")),
	});
	nonce = started.authorization.searchParams.get("nonce") ?? "";
	started.jar.delete("better-auth.ditero_factor_link-social");
	const ctx = await app.auth.$context;
	const { user } = (await ctx.internalAdapter.findUserByEmail(email)) ?? {};
	if (!user) throw new Error("Missing account fixture");
	const token = randomUUID();
	await ctx.internalAdapter.createVerificationValue({
		identifier: `reset-password:${token}`,
		value: user.id,
		expiresAt: new Date(Date.now() + 60_000),
	});
	const read = ctx.internalAdapter.findAccountByKey.bind(ctx.internalAdapter);
	const lookup = vi
		.spyOn(ctx.internalAdapter, "findAccountByKey")
		.mockImplementationOnce(async (input) => {
			const account = await read(input);
			const reset = await request("/reset-password", "", {
				token,
				newPassword: "pw-changed-123",
			});
			expect(reset.status, await reset.clone().text()).toBe(200);
			return account;
		});
	try {
		const outcome = await finishOAuth(handler, "family", started, {
			allowStatus: true,
		});
		expect(lookup).toHaveBeenCalledOnce();
		expect(outcome.status).toBe(302);
		expect(outcome.location?.pathname).toBe("/failed");
		expect(outcome.error).toBe("SESSION_EXPIRED");
		expect(
			(
				await admin.query(
					"select id from account where user_id=$1 and provider_id<>'credential'",
					[user.id],
				)
			).rows,
		).toEqual([]);
	} finally {
		lookup.mockRestore();
	}
});

test("a provider link started before session binding returns to its error URL", async () => {
	const { cookie } = await passwordAccount();
	const handler = { handler: app.handleAuthRequest };
	const started = await startOAuth(handler, "family", {
		link: true,
		session: jar(await confirm(cookie, "link-social")),
		errorCallbackURL: "/failed?source=settings",
	});
	nonce = started.authorization.searchParams.get("nonce") ?? "";
	const legacy = await admin.query(
		`update verification set value=(value::jsonb - 'serverContext')::text
		 where identifier=$1 and value::jsonb #>> '{serverContext,diteroLinkSessionId}' is not null`,
		[getAuthStateVerificationIdentifier(started.state)],
	);
	expect(legacy.rowCount).toBe(1);
	const outcome = await finishOAuth(handler, "family", started);
	expect(outcome.location?.pathname).toBe("/failed");
	expect(outcome.location?.searchParams.get("source")).toBe("settings");
	expect(outcome.error).toBe("SESSION_EXPIRED");
	expect(
		(await admin.query("select id from account where provider_id='family'"))
			.rowCount,
	).toBe(0);
});

async function passwordResetToken(userId: string) {
	const token = randomUUID();
	await (await app.auth.$context).internalAdapter.createVerificationValue({
		identifier: `reset-password:${token}`,
		value: userId,
		expiresAt: new Date(Date.now() + 60_000),
	});
	return token;
}

async function pauseSessionCreation() {
	const { internalAdapter } = await app.auth.$context;
	const create = internalAdapter.createSession.bind(internalAdapter);
	const reached = Promise.withResolvers<string>();
	const resume = Promise.withResolvers<void>();
	const mock = vi
		.spyOn(internalAdapter, "createSession")
		.mockImplementationOnce(async (...args) => {
			reached.resolve(args[0]);
			await resume.promise;
			return create(...args);
		});
	return {
		reached: reached.promise,
		resume: resume.resolve,
		restore: () => mock.mockRestore(),
	};
}

test.each([
	"change",
	"reset",
] as const)("password %s defeats a sign-in that already verified the old password", async (operation) => {
	const { email, cookie } = await passwordAccount();
	const paused = await pauseSessionCreation();
	const pending = request("/sign-in/email", "", { email, password: PASSWORD });
	try {
		const userId = await Promise.race([
			paused.reached,
			pending.then(async (result) => {
				throw new Error(
					`Sign-in missed session creation: ${result.status} ${await result.clone().text()}`,
				);
			}),
		]);
		const newPassword = "new-password-123";
		const changed =
			operation === "change"
				? await request("/change-password", cookie, {
						currentPassword: PASSWORD,
						newPassword,
					})
				: await request("/reset-password", "", {
						token: await passwordResetToken(userId),
						newPassword,
					});
		expect(changed.status, await changed.clone().text()).toBe(200);
		paused.resume();
		await expectError(await pending, 401, "INVALID_EMAIL_OR_PASSWORD");
		const sessions = await admin.query(
			"select id from session where user_id=$1",
			[userId],
		);
		expect(sessions.rowCount).toBe(operation === "change" ? 1 : 0);
		const signedIn = await request("/sign-in/email", "", {
			email,
			password: newPassword,
		});
		expect(signedIn.status, await signedIn.clone().text()).toBe(200);
	} finally {
		paused.resume();
		paused.restore();
		await pending;
	}
});

const enableTOTP = { method: "totp", password: PASSWORD };

async function beginPasswordTOTP(cookie: string) {
	const enabled = await request("/two-factor/enable", cookie, enableTOTP);
	expect(enabled.status, await enabled.clone().text()).toBe(200);
	const { totpURI, backupCodes } = (await enabled.json()) as {
		totpURI: string;
		backupCodes: string[];
	};
	const secret = new URL(totpURI).searchParams.get("secret");
	if (!secret || !backupCodes[0])
		throw new Error("Missing two-factor credentials");
	return {
		totp: () => ({ code: currentTOTP(secret) }),
		backup: { code: backupCodes[0] },
	};
}

async function enablePasswordTOTP(cookie: string) {
	const setup = await beginPasswordTOTP(cookie);
	const verified = await request(
		"/two-factor/verify-totp",
		cookie,
		setup.totp(),
	);
	expect(verified.status, await verified.clone().text()).toBe(200);
	return { ...setup, cookie: cookies(verified) };
}

async function beginTwoFactorSignIn(email: string) {
	const first = await request("/sign-in/email", "", {
		email,
		password: PASSWORD,
	});
	expect(first.status, await first.clone().text()).toBe(200);
	expect(await first.json()).toMatchObject({ twoFactorRedirect: true });
	const { authCookies } = await app.auth.$context;
	expect(jar(cookies(first)).get(authCookies.sessionToken.name)).toBe("");
	expect(cookies(first)).not.toContain("ditero_factor_sign-in");
	return cookies(first);
}

test("failed two-factor challenge issuance removes the provisional session", async () => {
	const { email, cookie } = await passwordAccount();
	const setup = await enablePasswordTOTP(cookie);
	expect((await request("/sign-out", setup.cookie, {})).status).toBe(200);
	const { internalAdapter } = await app.auth.$context;
	const create = internalAdapter.createVerificationValue.bind(internalAdapter);
	const failure = vi
		.spyOn(internalAdapter, "createVerificationValue")
		.mockImplementation(async (value) => {
			if (value.identifier.startsWith("ditero-2fa-grant:"))
				throw new APIError("INTERNAL_SERVER_ERROR", {
					code: "CHALLENGE_FAILED",
				});
			return create(value);
		});
	try {
		const result = await request("/sign-in/email", "", {
			email,
			password: PASSWORD,
		});
		await expectError(result, 500, "CHALLENGE_FAILED");
		const { authCookies } = await app.auth.$context;
		expect(jar(cookies(result)).get(authCookies.sessionToken.name) ?? "").toBe(
			"",
		);
		expect(
			(
				await admin.query(
					'select s.id from session s join "user" u on s.user_id=u.id where u.email=$1',
					[email],
				)
			).rowCount,
		).toBe(0);
	} finally {
		failure.mockRestore();
	}
});

test("a challenge without a live grant does not spend a backup code", async () => {
	const { email, cookie } = await passwordAccount();
	const { backup } = await enablePasswordTOTP(cookie);
	const legacy = await beginTwoFactorSignIn(email);
	const removed = await admin.query(
		"delete from verification where identifier like 'ditero-2fa-grant:%'",
	);
	expect(removed.rowCount).toBe(1);
	await expectError(
		await request("/two-factor/verify-backup-code", legacy, backup),
		401,
		"INVALID_TWO_FACTOR_COOKIE",
	);
	const pending = await beginTwoFactorSignIn(email);
	const verified = await request(
		"/two-factor/verify-backup-code",
		pending,
		backup,
	);
	expect(verified.status, await verified.clone().text()).toBe(200);
});

test("two-factor enable cannot enroll from a session revoked while waiting for the user lock", async () => {
	const { email, cookie } = await passwordAccount();
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		const {
			rows: [{ id }],
		} = await blocker.query(
			'select id from "user" where email=$1 for no key update',
			[email],
		);
		pending = request("/two-factor/enable", cookie, enableTOTP);
		await expect
			.poll(() => queriesBlockedBy(admin, pid), { timeout: 3000 })
			.toEqual([
				expect.stringMatching(/^select id from "user".*for no key update$/),
			]);
		expect(
			(await blocker.query("delete from session where user_id=$1", [id]))
				.rowCount,
		).toBe(1);
		await blocker.query("commit");
		await expectError(await pending, 401, "SESSION_REQUIRED");
		expect(
			(await admin.query("select id from two_factor where user_id=$1", [id]))
				.rowCount,
		).toBe(0);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
});

test("two-factor verification rolls back enrollment if replacing the session fails", async () => {
	const { email, cookie } = await passwordAccount();
	const setup = await beginPasswordTOTP(cookie);
	const { internalAdapter } = await app.auth.$context;
	const failure = vi
		.spyOn(internalAdapter, "createSession")
		.mockRejectedValueOnce(
			new APIError("INTERNAL_SERVER_ERROR", {
				code: "SESSION_CREATION_FAILED",
			}),
		);
	try {
		await expectError(
			await request("/two-factor/verify-totp", cookie, setup.totp()),
			500,
			"SESSION_CREATION_FAILED",
		);
		expect(failure).toHaveBeenCalledOnce();
		expect(
			(
				await admin.query(
					'select u.two_factor_enabled, f.verified from "user" u join two_factor f on f.user_id=u.id where u.email=$1',
					[email],
				)
			).rows,
		).toEqual([{ two_factor_enabled: false, verified: false }]);
		expect(
			(await request("/two-factor/verify-totp", cookie, setup.totp())).status,
		).toBe(200);
	} finally {
		failure.mockRestore();
	}
});

test("password attempts are refunded when two-factor disable rolls back", async () => {
	const { email, cookie } = await passwordAccount();
	const setup = await enablePasswordTOTP(cookie);
	const { internalAdapter } = await app.auth.$context;
	const {
		rows: [{ id }],
	} = await admin.query(
		'select s.id from session s join "user" u on s.user_id=u.id where u.email=$1',
		[email],
	);
	const failure = vi
		.spyOn(internalAdapter, "createSession")
		.mockRejectedValueOnce(
			new APIError("INTERNAL_SERVER_ERROR", {
				code: "SESSION_CREATION_FAILED",
			}),
		);
	try {
		await expectError(
			await request("/two-factor/disable", setup.cookie, {
				password: PASSWORD,
			}),
			500,
			"SESSION_CREATION_FAILED",
		);
		expect(failure).toHaveBeenCalledOnce();
		const bucket = await admin.query(
			"select tokens from rate_bucket where key=$1",
			[`auth:session-password-check:${id}`],
		);
		expect(bucket.rows).toEqual([{ tokens: 3 }]);
		expect(
			(
				await admin.query(
					'select u.two_factor_enabled, f.verified from "user" u join two_factor f on f.user_id=u.id where u.email=$1',
					[email],
				)
			).rows,
		).toEqual([{ two_factor_enabled: true, verified: true }]);
		expect(
			(
				await request("/two-factor/disable", setup.cookie, {
					password: PASSWORD,
				})
			).status,
		).toBe(200);
	} finally {
		failure.mockRestore();
	}
});

test("password reset prevents a revoked provisional session from issuing a second-factor challenge", async () => {
	const { email, cookie } = await passwordAccount();
	await enablePasswordTOTP(cookie);
	const { internalAdapter } = await app.auth.$context;
	const create = internalAdapter.createSession.bind(internalAdapter);
	const created = Promise.withResolvers<string>();
	const resume = Promise.withResolvers<void>();
	const mint = vi
		.spyOn(internalAdapter, "createSession")
		.mockImplementationOnce(async (...args) => {
			const provisional = await create(...args);
			created.resolve(args[0]);
			await resume.promise;
			return provisional;
		});
	const pending = request("/sign-in/email", "", { email, password: PASSWORD });
	try {
		const userId = await Promise.race([
			created.promise,
			pending.then((result) => {
				throw new Error(
					`Sign-in missed provisional session creation: ${result.status}`,
				);
			}),
		]);
		const reset = await request("/reset-password", "", {
			token: await passwordResetToken(userId),
			newPassword: "new-password-123",
		});
		expect(reset.status, await reset.clone().text()).toBe(200);
		resume.resolve();
		await expectError(await pending, 401, "SESSION_REQUIRED");
		expect(
			(
				await admin.query(
					"select id from verification where value=$1 and identifier like '2fa-%'",
					[userId],
				)
			).rowCount,
		).toBe(0);
	} finally {
		resume.resolve();
		mint.mockRestore();
		await pending;
	}
});

test.each([
	["totp", "verify-totp"],
	["backup", "verify-backup-code"],
] as const)("password reset defeats an already checked %s before it creates a session", async (factor, path) => {
	const { email, cookie } = await passwordAccount();
	const setup = await enablePasswordTOTP(cookie);
	const challenge = await beginTwoFactorSignIn(email);

	const paused = await pauseSessionCreation();
	const pending = request(
		`/two-factor/${path}`,
		challenge,
		factor === "totp" ? setup.totp() : setup.backup,
	);
	try {
		const userId = await Promise.race([
			paused.reached,
			pending.then(async (result) => {
				throw new Error(
					`Verification missed session creation: ${result.status} ${await result.clone().text()}`,
				);
			}),
		]);
		const reset = await request("/reset-password", "", {
			token: await passwordResetToken(userId),
			newPassword: "new-password-123",
		});
		expect(reset.status, await reset.clone().text()).toBe(200);
		paused.resume();
		await expectError(await pending, 401, "INVALID_TWO_FACTOR_COOKIE");
		expect(
			(await admin.query("select id from session where user_id=$1", [userId]))
				.rowCount,
		).toBe(0);
	} finally {
		paused.resume();
		paused.restore();
		await pending;
	}
});

test("password reset defeats an already checked passkey before it creates a session", async () => {
	const { email } = await passwordAccount();
	const {
		rows: [{ id: userId }],
	} = await admin.query('select id from "user" where email=$1', [email]);
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const { x, y } = keys.publicKey.export({ format: "jwk" });
	if (!x || !y) throw new Error("Missing passkey coordinates");
	const credential = randomBytes(32).toString("base64url");
	// COSE EC2 key with the ES256 algorithm and P-256 coordinates.
	const publicKey = Buffer.concat([
		Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
		Buffer.from(x, "base64url"),
		Buffer.from([0x22, 0x58, 0x20]),
		Buffer.from(y, "base64url"),
	]);
	await admin.query(
		`insert into passkey (id,user_id,public_key,credential_id,counter,device_type,backed_up)
		 values ($1,$2,$3,$4,0,'singleDevice',false)`,
		[randomUUID(), userId, publicKey.toString("base64"), credential],
	);
	const options = await request("/passkey/generate-authenticate-options");
	expect(options.status, await options.clone().text()).toBe(200);
	const { challenge, rpId } = await options.json();
	const clientData = Buffer.from(
		JSON.stringify({
			type: "webauthn.get",
			challenge,
			origin: BASE,
			crossOrigin: false,
		}),
	);
	const authenticatorData = Buffer.concat([
		createHash("sha256").update(rpId).digest(),
		Buffer.from([0x05, 0, 0, 0, 1]),
	]);
	const signed = Buffer.concat([
		authenticatorData,
		createHash("sha256").update(clientData).digest(),
	]);
	const paused = await pauseSessionCreation();
	const pending = request("/passkey/verify-authentication", cookies(options), {
		response: {
			type: "public-key",
			id: credential,
			rawId: credential,
			response: {
				clientDataJSON: clientData.toString("base64url"),
				authenticatorData: authenticatorData.toString("base64url"),
				signature: sign("sha256", signed, keys.privateKey).toString(
					"base64url",
				),
			},
			clientExtensionResults: {},
		},
	});
	try {
		await expect(
			Promise.race([
				paused.reached,
				pending.then(async (result) => {
					throw new Error(
						`Passkey sign-in missed session creation: ${result.status} ${await result.clone().text()}`,
					);
				}),
			]),
		).resolves.toBe(userId);
		const reset = await request("/reset-password", "", {
			token: await passwordResetToken(userId),
			newPassword: "new-password-123",
		});
		expect(reset.status, await reset.clone().text()).toBe(200);
		paused.resume();
		await expectError(await pending, 401, "SESSION_REQUIRED");
		expect(
			(await admin.query("select id from session where user_id=$1", [userId]))
				.rowCount,
		).toBe(0);
	} finally {
		paused.resume();
		paused.restore();
		await pending;
	}
});

test("export's user key-share lock does not block sign-in", async () => {
	const { email } = await passwordAccount();
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ id }],
		} = await blocker.query(
			'select id from "user" where email=$1 for key share',
			[email],
		);
		let status: number | undefined;
		pending = request("/sign-in/email", "", { email, password: PASSWORD });
		void pending.then((response) => {
			status = response.status;
		});
		await expect.poll(() => status, { timeout: 3000 }).toBe(200);
		expect(
			(await admin.query("select id from session where user_id=$1", [id]))
				.rowCount,
		).toBe(2);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
});

test("a session can only be created on an authorized path, even inside a transaction", async () => {
	const { email } = await passwordAccount();
	const {
		rows: [{ id }],
	} = await admin.query('select id from "user" where email=$1', [email]);
	const { adapter, internalAdapter } = await app.auth.$context;
	const refused = { body: { code: "SESSION_REQUIRED" } };
	await expect(internalAdapter.createSession(id)).rejects.toMatchObject(
		refused,
	);
	await expect(
		runWithTransaction(adapter, () => internalAdapter.createSession(id)),
	).rejects.toMatchObject(refused);
	expect(
		(await admin.query("select id from session where user_id=$1", [id]))
			.rowCount,
	).toBe(1);
});

test("a provider sign-in rechecks its linked account after password reset", async () => {
	const { cookie } = await passwordAccount();
	const handler = { handler: app.handleAuthRequest };
	const link = await startOAuth(handler, "family", {
		link: true,
		session: jar(await confirm(cookie, "link-social")),
	});
	nonce = link.authorization.searchParams.get("nonce") ?? "";
	expect((await finishOAuth(handler, "family", link)).error).toBeNull();
	const signIn = await startOAuth(handler, "family");
	nonce = signIn.authorization.searchParams.get("nonce") ?? "";
	const paused = await pauseSessionCreation();
	const pending = finishOAuth(handler, "family", signIn, { allowStatus: true });
	try {
		const userId = await Promise.race([
			paused.reached,
			pending.then((result) => {
				throw new Error(
					`Callback missed session creation: ${result.status} ${result.error}`,
				);
			}),
		]);
		const reset = await request("/reset-password", "", {
			token: await passwordResetToken(userId),
			newPassword: "new-password-123",
		});
		expect(reset.status, await reset.clone().text()).toBe(200);
		paused.resume();
		const result = await pending;
		expect(result.location?.pathname).toBe("/failed");
		expect(result.error).toBeTruthy();
		expect(
			(await admin.query("select id from session where user_id=$1", [userId]))
				.rowCount,
		).toBe(0);
	} finally {
		paused.resume();
		paused.restore();
		await pending;
	}
});

test.each([
	{ path: DELETE, action: "remove-passkey", table: "passkey" },
	{ path: UNLINK, action: "unlink-provider", table: "account" },
] as const)("$path rechecks the session after waiting for the user lock", async ({
	path,
	action,
	table,
}) => {
	const { email, cookie } = await passwordAccount();
	const confirmed = await confirm(cookie, action);
	const {
		rows: [{ id: userId }],
	} = await admin.query('select id from "user" where email=$1', [email]);
	const id = randomUUID();
	if (table === "passkey")
		await admin.query(
			`insert into passkey (id,user_id,public_key,credential_id,counter,device_type,backed_up)
			 values ($1,$2,'test-key',$1,0,'singleDevice',false)`,
			[id, userId],
		);
	else
		await admin.query(
			"insert into account (id,user_id,account_id,provider_id,updated_at) values ($1,$2,$1,'family',now())",
			[id, userId],
		);
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		await blocker.query('select id from "user" where id=$1 for update', [
			userId,
		]);
		pending = request(
			path,
			confirmed,
			path === DELETE ? { id } : { accountId: id },
		);
		await expect
			.poll(() => queriesBlockedBy(admin, pid), { timeout: 5000 })
			.toEqual([
				expect.stringMatching(/^select id from "user".*for no key update$/),
			]);
		expect(
			(await blocker.query("delete from session where user_id=$1", [userId]))
				.rowCount,
		).toBe(1);
		await blocker.query("commit");
		await expectError(await pending, 401, "SESSION_REQUIRED");
		expect(
			(await admin.query(`select id from ${table} where id=$1`, [id])).rowCount,
		).toBe(1);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await pending;
	}
});

test.each([
	[
		"/change-password",
		{ currentPassword: PASSWORD, newPassword: "updated-password" },
	],
	["/revoke-sessions", {}],
	[REVOKE, {}],
	["/revoke-session", { token: "fixture" }],
] as const)("%s takes the user lock before touching sessions", async (path, body) => {
	const { email, cookie } = await passwordAccount();
	await signIn(email);
	const blocker = await admin.connect();
	let pending: Promise<Response> | undefined;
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
		pending = request(path, cookie, body);
		await expect
			.poll(() => queriesBlockedBy(admin, pid), { timeout: 5000 })
			.toEqual([
				expect.stringMatching(/^select id from "user".*for no key update$/),
			]);
		const sessions = await admin.query(
			"select id from session where user_id=$1 for update nowait",
			[id],
		);
		expect(sessions.rowCount).toBe(2);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		if (pending) {
			const completed = await pending;
			expect(completed.status, await completed.clone().text()).toBe(200);
		}
	}
});

test("the confirmation source budget isolates accounts at the same address", async () => {
	const first = await passwordAccount();
	const anotherSession = await signIn(first.email);
	const second = await passwordAccount();
	const peer = "192.0.2.4";
	const wrong = { action: "add-passkey", password: "wrong-password" };
	for (const cookie of [
		first.cookie,
		first.cookie,
		first.cookie,
		anotherSession,
		anotherSession,
	])
		await expectError(
			await request(CONFIRM, cookie, wrong, BASE, peer),
			400,
			"INVALID_PASSWORD",
		);
	await expectError(
		await request(CONFIRM, anotherSession, wrong, BASE, peer),
		429,
		"TOO_MANY_REQUESTS",
	);
	await expectError(
		await request(CONFIRM, second.cookie, wrong, BASE, peer),
		400,
		"INVALID_PASSWORD",
	);
	const accepted = await request(
		CONFIRM,
		second.cookie,
		{ ...wrong, password: PASSWORD },
		BASE,
		peer,
	);
	expect(accepted.status, await accepted.clone().text()).toBe(200);
});

test("invalid new-password lengths use no confirmation attempts", async () => {
	const { cookie } = await passwordAccount();
	for (const [newPassword, code] of [
		["x", "PASSWORD_TOO_SHORT"],
		["x".repeat(1025), "PASSWORD_TOO_LONG"],
		["x", "PASSWORD_TOO_SHORT"],
	]) {
		await expectError(
			await request("/change-password", cookie, {
				currentPassword: PASSWORD,
				newPassword,
			}),
			400,
			code,
		);
	}
	await expectError(
		await request("/change-password", cookie, {
			currentPassword: "wrong",
			newPassword: "new-password-123",
		}),
		400,
		"INVALID_PASSWORD",
	);
});

test("signing out other sessions prevents pending passwordless two-factor removal", async () => {
	const { cookie } = await signInWithOidc();
	const enabled = await request("/two-factor/enable", cookie, {
		method: "totp",
	});
	expect(enabled.status, await enabled.clone().text()).toBe(200);
	const secret = new URL((await enabled.json()).totpURI).searchParams.get(
		"secret",
	);
	if (!secret) throw new Error("Missing TOTP secret");
	const totp = { code: currentTOTP(secret) };
	expect((await request("/two-factor/verify-totp", cookie, totp)).status).toBe(
		200,
	);
	async function signedIn() {
		const pending = await signInWithOidc();
		expect(pending.location?.pathname).toBe("/two-factor");
		const verified = await request(
			"/two-factor/verify-totp",
			pending.cookie,
			totp,
		);
		expect(verified.status, await verified.clone().text()).toBe(200);
		return cookies(verified);
	}
	const recovery = await signedIn();
	const removed = await signedIn();
	const blocker = await admin.connect();
	let revocation: Promise<Response> | undefined;
	let removal: Promise<Response> | undefined;
	try {
		await blocker.query("begin");
		const {
			rows: [{ pid }],
		} = await blocker.query("select pg_backend_pid() as pid");
		const {
			rows: [{ id }],
		} = await blocker.query(
			`select id from "user" where email='passwordless@example.test' for update`,
		);
		const userLock = expect.stringMatching(
			/^select id from "user".*for no key update$/,
		);
		revocation = request(REVOKE, recovery, {});
		await expect
			.poll(() => queriesBlockedBy(admin, pid), { timeout: 5000 })
			.toEqual([userLock]);
		removal = request("/two-factor/disable", removed, {});
		await expect
			.poll(
				async () => {
					const { rows } = await admin.query<{ query: string }>(
						`with recursive waiting(pid) as (
						select $1::int
						union
						select a.pid from pg_stat_activity a
							join waiting w on w.pid = any(pg_blocking_pids(a.pid))
					)
					select a.query from pg_stat_activity a join waiting w using (pid)
					where a.pid <> $1`,
						[pid],
					);
					return rows.map(({ query }) => query.trim());
				},
				{ timeout: 4000 },
			)
			.toEqual([userLock, userLock]);
		await blocker.query("commit");
		expect((await revocation).status).toBe(200);
		await expectError(await removal, 401, "SESSION_REQUIRED");
		expect(
			(
				await admin.query('select two_factor_enabled from "user" where id=$1', [
					id,
				])
			).rows,
		).toEqual([{ two_factor_enabled: true }]);
		expect(
			(await admin.query("select id from two_factor where user_id=$1", [id]))
				.rowCount,
		).toBe(1);
		expect(
			(await admin.query("select id from session where user_id=$1", [id]))
				.rowCount,
		).toBe(1);
	} finally {
		await blocker.query("rollback");
		blocker.release();
		await Promise.allSettled([revocation, removal]);
	}
}, 10_000);
