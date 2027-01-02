import { describe, expect, it, vi } from "vitest";
import {
	DEFAULT_ZERO_URL,
	publicConfig,
	zeroPublicURL,
} from "./public-config.ts";

const release = vi.hoisted(() => ({ active: false }));
vi.mock("../config/private-workspaces.ts", async (original) => {
	const actual =
		await original<typeof import("../config/private-workspaces.ts")>();
	return {
		...actual,
		privateWorkspacePolicy: (env?: Record<string, string | undefined>) =>
			release.active
				? actual.privateWorkspacePolicy(env, true)
				: actual.privateWorkspacePolicy(env),
	};
});

describe("zeroPublicURL", () => {
	it("defaults when unset", () => {
		expect(zeroPublicURL({})).toBe(DEFAULT_ZERO_URL);
	});

	it("defaults when empty, so a blank compose value is not dialled", () => {
		expect(zeroPublicURL({ PUBLIC_ZERO_URL: "" })).toBe(DEFAULT_ZERO_URL);
	});

	it("honours a deployment's own origin", () => {
		expect(
			zeroPublicURL({ PUBLIC_ZERO_URL: "https://sync.example.test" }),
		).toBe("https://sync.example.test");
	});
});

describe("publicConfig", () => {
	it("advertises private access only when the release policy opens it", () => {
		const env = { DITERO_E2E_ENABLED: "true" };
		expect(
			publicConfig({ ...env, DITERO_PRIVATE_WORKSPACES: "true" }),
		).not.toHaveProperty("privateWorkspaces");
		release.active = true;
		try {
			expect(publicConfig({})).not.toHaveProperty("privateWorkspaces");
			// Existing private data stays available when creation is disabled.
			expect(publicConfig(env)).toHaveProperty("privateWorkspaces", true);
		} finally {
			release.active = false;
		}
	});

	it("serves the zero URL the client dials", () => {
		expect(
			publicConfig({ PUBLIC_ZERO_URL: "https://sync.example.test" }),
		).toEqual({
			zeroURL: "https://sync.example.test",
			ssoProviders: [],
			socialProviders: [],
			oidcProviders: [],
		});
	});

	it("lists every configured provider with display data and no credentials", () => {
		const config = publicConfig({
			GOOGLE_CLIENT_ID: "id",
			GOOGLE_CLIENT_SECRET: "google-secret",
			GITHUB_CLIENT_ID: "id",
			GITHUB_CLIENT_SECRET: "github-secret",
			DITERO_OIDC_PROVIDERS: "family",
			DITERO_OIDC_FAMILY_ISSUER: "https://id.example.test",
			DITERO_OIDC_FAMILY_CLIENT_ID: "ditero",
			DITERO_OIDC_FAMILY_CLIENT_SECRET: "oidc-secret",
			DITERO_OIDC_FAMILY_NAME: "Family SSO",
			DITERO_OIDC_FAMILY_ICON: "shield",
		});
		expect(config).toEqual({
			zeroURL: DEFAULT_ZERO_URL,
			socialProviders: ["google", "github", "family"],
			oidcProviders: [{ id: "family", name: "Family SSO", icon: "shield" }],
			ssoProviders: [],
		});
		expect(JSON.stringify(config)).not.toMatch(/secret/);
	});

	it("lists configured single sign-on providers by display data only", () => {
		const sso = [{ id: "saml-0123", name: "Corp", protocol: "saml" as const }];
		expect(publicConfig({ BETTER_AUTH_SECRET: "private" }, sso)).toEqual({
			zeroURL: DEFAULT_ZERO_URL,
			socialProviders: [],
			ssoProviders: sso,
			oidcProviders: [],
		});
	});

	it.each([
		[{}, []],
		[{ GOOGLE_CLIENT_ID: "id" }, []],
		[{ GOOGLE_CLIENT_SECRET: "secret" }, []],
		[{ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "" }, []],
		[{ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" }, ["google"]],
	])("publishes only provider names for %j", (env, socialProviders) => {
		expect(publicConfig({ ...env, BETTER_AUTH_SECRET: "private" })).toEqual({
			zeroURL: DEFAULT_ZERO_URL,
			socialProviders,
			oidcProviders: [],
			ssoProviders: [],
		});
	});
});
