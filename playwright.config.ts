import { defineConfig, devices } from "@playwright/test";
import { parsePort, portOf } from "./scripts/e2e-stack.ts";
import { validateCompiledWeb } from "./tests/e2e/compiled-web.ts";
import { validateOrigin } from "./tests/e2e/helpers.ts";
import { privateHost } from "./tests/support/private-host.ts";

// Workers inherit these values before spec modules load. Private configs may
// explicitly replace them; specs never choose another deployment as a fallback.
function origin(name: string, fallback: string): string {
	const value = validateOrigin(process.env[name] ?? fallback, name);
	process.env[name] = value;
	return value;
}
const WEB_ORIGIN = origin("E2E_WEB_URL", "http://localhost:5173");
const API_ORIGIN = origin("E2E_API_URL", "http://localhost:3000");
const MAIL_ORIGIN = origin("E2E_MAIL_API_URL", "http://localhost:3001");
const ZERO_ORIGIN = origin("E2E_PUBLIC_ZERO_URL", "http://localhost:4849");
// tests/e2e/run.ts reserves distinct ports per run and passes them as origins;
// every listener below follows its origin. Direct runs keep the fixed defaults.
const WEB_PORT = portOf(WEB_ORIGIN, "E2E_WEB_URL");
const compiledDist =
	process.env.E2E_BROWSER_MODE === "compiled" ? validateCompiledWeb() : null;
if (compiledDist && !/^[/A-Za-z0-9_.-]+$/.test(compiledDist))
	throw new Error("Unsupported compiled output path");
const API_PORT = portOf(API_ORIGIN, "E2E_API_URL");
const MAIL_PORT = portOf(MAIL_ORIGIN, "E2E_MAIL_API_URL");

// The ntfy stub cannot live on loopback: safe-http refuses 127.0.0.0/8
// unconditionally and no allowlist may re-enable it (that is the point of the
// SSRF boundary). Bind the stub to a real private interface instead -- the
// docker bridge, which any machine running this suite has -- and allowlist that
// one address for the API process only.
const NTFY_HOST = privateHost();
// Read by tests/e2e/notifications.spec.ts (workers inherit this process env).
const NTFY_ORIGIN = origin("E2E_NTFY_URL", `http://${NTFY_HOST}:4599`);
const NTFY_PORT = portOf(NTFY_ORIGIN, "E2E_NTFY_URL");

const databaseURL =
	process.env.E2E_DATABASE_URL ??
	"postgres://postgres:pass@localhost:55432/ditero_e2e";

// The mail-path e2e needs an SMTP-configured deployment, and the email-absent UI
// states (email row unavailable, a stored email row surviving SMTP going away)
// need one WITHOUT SMTP -- mutually exclusive in one process env. So the default
// app server (3000/5173) runs SMTP-less and a second, API-only server (3001)
// runs with SMTP pointed at the loopback sink. Both share the one Postgres, so
// an email row saved through the SMTP server renders (masked, unavailable, still
// removable) on the SMTP-less one -- exactly the "SMTP later disappeared" case.
const SMTP_PORT = parsePort(
	process.env.E2E_SMTP_PORT ?? "4600",
	"E2E_SMTP_PORT",
);
const SMTP_HTTP_ORIGIN = origin("E2E_SMTP_HTTP_URL", "http://127.0.0.1:4601");
const SMTP_HTTP_PORT = portOf(SMTP_HTTP_ORIGIN, "E2E_SMTP_HTTP_URL");

// Env shared by both app servers; each overrides API_PORT + BETTER_AUTH_URL and
// the SMTP server adds DITERO_SMTP_*.
const appEnv = {
	DATABASE_URL: databaseURL,
	NODE_ENV: "test",
	DITERO_E2E: "1",
	// The milestone's own feature flag (config/e2e.ts), distinct from
	// DITERO_E2E above, which relaxes auth rate limits for the suite. Without
	// it every /api/e2e/* route answers 404 and the enrollment surface renders
	// nothing at all -- an absence that reads as a broken selector.
	DITERO_E2E_ENABLED: "true",
	DITERO_ATTACHMENT_FS_PATH:
		process.env.DITERO_ATTACHMENT_FS_PATH ?? "data/attachments",
	BETTER_AUTH_SECRET: "e2e-only-better-auth-secret-32-bytes",
	DITERO_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64"),
	DITERO_PASSKEY_ORIGIN: WEB_ORIGIN,
	// Without this the API trusts only http://localhost:5173 (src/auth/origins.ts,
	// src/server/http-policy.ts) and a moved web port fails CORS and origin checks.
	TRUSTED_ORIGINS: WEB_ORIGIN,
	DITERO_REGISTRATION_MODE: "open",
	// Served to the web client from /api/config. tests/e2e/docker-compose.yml
	// publishes zero-cache on 4849, not the 4848 default, and the browser reaches
	// this through vite's /api proxy -- so it belongs on the API server, not the
	// web one.
	PUBLIC_ZERO_URL: ZERO_ORIGIN,
	// Allows exactly the one private address the ntfy stub binds. Both servers
	// drain the shared outbox under SKIP LOCKED, so the SMTP server must carry the
	// same allowlist or it would fail an ntfy delivery it happens to claim.
	DITERO_NOTIFY_ALLOWED_PRIVATE_CIDRS: `${NTFY_HOST}/32`,
	// A 30s scan tick would put the reminder e2e past its timeout; the late
	// threshold must stay at >= 2 ticks (config/scheduler.ts).
	DITERO_SCHEDULER_TICK_MS: "2000",
	DITERO_SCHEDULER_LATE_THRESHOLD_MS: "5000",
};

const SERIAL_SPECS =
	/(?:^|[/\\])(?:ack-live|auth-hardening|channels|dashboards|domain|e2e-invite-fragment|navigation|notifications|sharing|spine)\.spec\.ts$/;
// Private workspaces are closed in every build. These specs open them in their
// own API process, so they run alone: every other spec needs the closed server.
const PRIVATE_SPEC = /private-(?:exit|offline|workspace)\.spec\.ts$/;
const privateRun = process.env.E2E_PRIVATE_WORKSPACES === "1";
const CROSS_ENGINE_SPEC = /crypto-vectors\.spec\.ts$/;

export default defineConfig({
	testDir: "tests/e2e",
	globalSetup: "./tests/e2e/global-setup.ts",
	fullyParallel: false,
	// Combined full-suite runs stay serial; CI enables two workers only for isolated projects.
	workers: 1,
	retries: 0,
	timeout: 45_000,
	expect: { timeout: 7_000 },
	reporter: [["list"]],
	use: {
		baseURL: WEB_ORIGIN,
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		// Negative-offset on purpose: CI runners are UTC, where a date rendered in
		// the wrong zone looks correct. Keeps the weekday assertions load-bearing.
		timezoneId: "America/New_York",
	},
	projects: [
		{
			name: "chromium",
			use: { ...devices["Desktop Chrome"], channel: "chromium" },
			...(privateRun
				? { testMatch: PRIVATE_SPEC }
				: { testIgnore: [SERIAL_SPECS, PRIVATE_SPEC] }),
		},
		{
			name: "chromium-serial",
			use: { ...devices["Desktop Chrome"], channel: "chromium" },
			testMatch: SERIAL_SPECS,
			workers: 1,
		},
		// The crypto vector gate (design 13) is the only spec that must clear all
		// three engines: it re-runs the key layer's vectors in the runtimes that
		// actually hold user keys, and WebKit is the strict one about ArrayBuffer
		// vs ArrayBufferView at crypto.subtle. testMatch keeps the other specs on
		// Chromium alone -- a three-engine run is not a cost every future e2e test
		// should pay.
		{
			name: "firefox",
			use: { ...devices["Desktop Firefox"] },
			testMatch: CROSS_ENGINE_SPEC,
		},
		{
			name: "webkit",
			use: { ...devices["Desktop Safari"] },
			testMatch: CROSS_ENGINE_SPEC,
		},
	],
	webServer: [
		{
			// Not `dev:server`: `--hot` orphans child processes, which then squat
			// these ports on the next run. (It also used to die on vite's paraglide
			// tree rewrite; that cause is gone since the output structure is pinned
			// in paraglide.options.ts, but the orphaning stands on its own.)
			command: privateRun
				? "bun --preload ./tests/e2e/open-private-workspaces.ts src/server/index.ts"
				: "bun run src/server/index.ts",
			port: API_PORT,
			reuseExistingServer: false,
			timeout: 60_000,
			env: {
				...appEnv,
				API_PORT: String(API_PORT),
				BETTER_AUTH_URL: API_ORIGIN,
				...(privateRun ? { DITERO_PRIVATE_WORKSPACES: "true" } : {}),
			},
		},
		{
			// API-only SMTP deployment for the mail-path spec. No web app: the mail
			// test drives it through an APIRequestContext and reads the wire off the
			// sink, and the SMTP-less UI states render on the default web app against
			// the shared DB.
			command: "bun run src/server/index.ts",
			port: MAIL_PORT,
			reuseExistingServer: false,
			timeout: 60_000,
			env: {
				...appEnv,
				API_PORT: String(MAIL_PORT),
				BETTER_AUTH_URL: MAIL_ORIGIN,
				DITERO_SMTP_HOST: "127.0.0.1",
				DITERO_SMTP_PORT: String(SMTP_PORT),
				DITERO_SMTP_FROM: "Ditero <ditero@example.test>",
				// The sink speaks cleartext SMTP; opt out of the TLS-required default.
				DITERO_SMTP_ALLOW_INSECURE: "true",
				// Passive API replica: no scan/drain/poll, so it shares the DB with
				// the default server without ever claiming its outbox rows -- the
				// reminder/ack pipeline stays single-server for ack-live.spec.
				DITERO_BACKGROUND_JOBS: "0",
			},
		},
		{
			command: "bun run tests/e2e/ntfy-stub.ts",
			url: `${NTFY_ORIGIN}/health`,
			reuseExistingServer: false,
			timeout: 30_000,
			env: { NTFY_STUB_PORT: String(NTFY_PORT) },
		},
		{
			command: "bun run tests/e2e/smtp-sink-server.ts",
			url: `${SMTP_HTTP_ORIGIN}/health`,
			reuseExistingServer: false,
			timeout: 30_000,
			env: {
				E2E_SMTP_PORT: String(SMTP_PORT),
				E2E_SMTP_HTTP_PORT: String(SMTP_HTTP_PORT),
			},
		},
		{
			// strictPort: Vite must not slide to another port if this one was taken.
			command: compiledDist
				? `bun x vite preview --mode test --outDir ${compiledDist} --port ${WEB_PORT} --strictPort`
				: `bun run dev:web --port ${WEB_PORT} --strictPort`,
			port: WEB_PORT,
			reuseExistingServer: false,
			timeout: 60_000,
			env: { NODE_ENV: "test", DITERO_E2E_SIGNUP_TRANSPORT: "1" },
		},
	],
});
