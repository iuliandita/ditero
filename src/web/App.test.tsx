import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ConnectionRequiredError } from "./lib/connection-required.ts";
import {
	createOfflineKeyStore,
	readOfflineAccount,
	recordOfflineAccount,
} from "./lib/e2e/offline-store.ts";

const session = vi.hoisted(() => ({
	data: null as { user: { id: string; email: string } } | null,
	isPending: false,
	isRefetching: false,
	error: null as unknown,
	refetch: vi.fn(),
	allowZero: false,
}));
const lifecycle = vi.hoisted(() => ({
	effects: null as Array<Parameters<typeof import("react").useEffect>> | null,
	clear: vi.fn(async (_userId: string) => {}),
}));
vi.mock("react", async (importOriginal) => {
	const react = await importOriginal<typeof import("react")>();
	return {
		...react,
		useEffect: (...args: Parameters<typeof react.useEffect>) => {
			lifecycle.effects?.push(args);
			react.useEffect(...args);
		},
	};
});
vi.mock("./lib/auth-client.ts", () => ({
	authClient: { useSession: () => session },
}));
vi.mock("./routes/Login.tsx", () => ({
	Login: () => <form data-testid="signin" />,
}));
vi.mock("./routes/Workspace.tsx", () => ({ Workspace: () => null }));
vi.mock("./routes/AcceptInvite.tsx", () => ({ AcceptInvite: () => null }));
vi.mock("./routes/NativeAuthorize.tsx", () => ({
	NativeAuthorize: () => null,
}));
vi.mock("./lib/zero.tsx", () => ({
	AppZeroProvider: () => {
		if (session.allowZero) return null;
		throw new Error("Zero must not start");
	},
}));
vi.mock("./lib/e2e/KeyringProvider.tsx", () => ({
	KeyringProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./lib/sign-out.ts", () => ({
	clearBrowserEncryptionAccount: lifecycle.clear,
	takeDataKeptNotice: () => false,
}));
vi.mock("./lib/DisplayPreferencesProvider.tsx", () => ({
	DisplayPreferencesProvider: ({ children }: { children: ReactNode }) =>
		children,
	SyncedDisplayPreferencesProvider: () => null,
}));

import { App } from "./App.tsx";

afterEach(() => {
	session.allowZero = false;
	session.data = null;
	session.error = null;
	session.isRefetching = false;
	lifecycle.effects = null;
	lifecycle.clear.mockClear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function renderSessionEffects(
	previous?: Array<readonly unknown[] | undefined>,
) {
	lifecycle.effects = [];
	renderToStaticMarkup(<App />);
	for (const [index, [run, deps]] of lifecycle.effects.entries()) {
		const last = previous?.[index];
		if (!last || !deps || deps.some((value, i) => !Object.is(value, last[i])))
			run();
		if (previous) previous[index] = deps;
	}
	lifecycle.effects = null;
}

function previousAccount() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), { location: { pathname: "/" } }),
	);
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal("document", { cookie: "PARAGLIDE_LOCALE=en" });
	const key = createOfflineKeyStore("previous").key;
	const local = new Map<string, string>([[key, "saved wraps"]]);
	vi.stubGlobal("localStorage", {
		getItem: (id: string) => local.get(id) ?? null,
		setItem: (id: string, value: string) => local.set(id, value),
		removeItem: (id: string) => local.delete(id),
	});
	recordOfflineAccount("previous", 60);
	return { key, local };
}

test.each([
	401, 403,
])("a session HTTP %i does not clear offline storage", (status) => {
	const { key, local } = previousAccount();
	session.error = { status };
	renderSessionEffects();
	expect(lifecycle.clear).not.toHaveBeenCalled();
	expect(readOfflineAccount()?.userId).toBe("previous");
	expect(local.get(key)).toBe("saved wraps");
});

test("200 with no session removes offline eligibility, and the same user can regain it", () => {
	const { key, local } = previousAccount();
	renderSessionEffects();
	expect(lifecycle.clear).not.toHaveBeenCalled();
	expect(readOfflineAccount()).toBeNull();
	expect(local.get(key)).toBe("saved wraps");
	session.data = { user: { id: "previous", email: "previous@example.test" } };
	session.allowZero = true;
	renderSessionEffects();
	expect(readOfflineAccount()?.userId).toBe("previous");
});

test("a verified account switch clears the preceding account even after session expiry", () => {
	previousAccount();
	renderSessionEffects();
	session.data = { user: { id: "next", email: "next@example.test" } };
	session.allowZero = true;
	renderSessionEffects();
	expect(lifecycle.clear).toHaveBeenCalledOnce();
	expect(lifecycle.clear).toHaveBeenCalledWith("previous");
});

test("refetching with old account data cannot clear another account or revive an expired one", () => {
	previousAccount();
	const deps: Array<readonly unknown[] | undefined> = [];
	renderSessionEffects(deps);
	session.allowZero = true;
	session.isRefetching = true;
	session.data = { user: { id: "next", email: "next@example.test" } };
	renderSessionEffects(deps);
	expect(lifecycle.clear).not.toHaveBeenCalled();
	session.data = { user: { id: "previous", email: "previous@example.test" } };
	renderSessionEffects(deps);
	expect(readOfflineAccount()).toBeNull();
	session.isRefetching = false;
	renderSessionEffects(deps);
	expect(readOfflineAccount()?.userId).toBe("previous");
});

test.each([
	[new ConnectionRequiredError("network"), true],
	[{ status: 0 }, true],
	[{ status: 401 }, false],
	[{ status: 403 }, false],
	[{ status: 500 }, false],
	[{ status: 503 }, false],
	[null, false],
])("session startup decision for %s preserves login only after an HTTP response", (error, needsConnection) => {
	vi.stubGlobal("window", { location: { pathname: "/" } });
	vi.stubGlobal("navigator", { onLine: false });
	vi.stubGlobal("document", { cookie: "PARAGLIDE_LOCALE=en" });
	vi.stubGlobal("localStorage", { getItem: () => "en", setItem: vi.fn() });
	session.error = error;
	const html = renderToStaticMarkup(<App />);
	expect(html.includes("Ditero needs a connection to open")).toBe(
		needsConnection,
	);
	expect(html.includes('data-testid="signin"')).toBe(!needsConnection);
	if (needsConnection) {
		expect(html).toContain("<h1");
		expect(html).toContain(">Retry</button>");
	}
});
