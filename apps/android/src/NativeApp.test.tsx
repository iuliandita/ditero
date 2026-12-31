import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../../src/web/lib/hook-renderer.test-util.ts"))
		.hookMocks,
}));
vi.mock("../../../src/paraglide/runtime.js", async (original) => ({
	...(await original<typeof import("../../../src/paraglide/runtime.js")>()),
	getLocale: () => "en",
}));
const through = vi.hoisted(
	() =>
		({ children }: { children?: ReactNode }) =>
			children,
);
vi.mock("../../../src/web/components/ui/confirm.tsx", () => ({
	ConfirmProvider: through,
}));
vi.mock("../../../src/web/components/ui/snackbar.tsx", () => ({
	SnackbarProvider: through,
	useSnackbar: () => ({ show: () => {} }),
}));
vi.mock("../../../src/web/lib/DisplayPreferencesProvider.tsx", () => ({
	DisplayPreferencesProvider: through,
	SyncedDisplayPreferencesProvider: through,
}));
vi.mock("../../../src/web/components/BrandLogo.tsx", () => ({
	BrandLogo: () => null,
}));
vi.mock("../../../src/web/components/shell/AppSkeleton.tsx", () => ({
	BootSkeleton: () => null,
}));
vi.mock("../../../src/web/hooks/useUserPref.ts", () => ({}));
vi.mock("../../../src/web/lib/e2e/KeyringProvider.tsx", () => ({}));
vi.mock("../../../src/web/lib/native-account.tsx", () => ({}));
vi.mock("../../../src/web/lib/zero.tsx", () => ({}));
vi.mock("../../../src/web/lib/zero-lifecycle.ts", () => ({
	retireZeroClients: async () => {},
	ZeroRetirementError: class extends Error {},
}));
vi.mock("../../../src/web/routes/Workspace.tsx", () => ({}));
vi.mock("./runtime.ts", () => ({}));
vi.mock("./bridge.ts", () => ({
	NativeError: class extends Error {},
	connectBridge: async () => ({
		gen: 1,
		server: { origin: "https://example.test" },
		session: null,
	}),
	installNativeWebSocket: () => () => {},
	subscribeTaskLinkRefusals: () => () => {},
	selectServer: async () => {},
	requestGrant: async () => ({ code: "1MSM3G" }),
	openBrowser: async () => {},
}));

import {
	byTestId,
	find,
	mount,
	text,
} from "../../../src/web/lib/hook-renderer.test-util.ts";
import { NativeApp } from "./NativeApp.tsx";

afterEach(() => vi.unstubAllGlobals());

test("the waiting screen shows the matching code and the server to compare", async () => {
	const app = mount(<NativeApp />);
	const connect = await app.until(
		(o) =>
			find(o, (n) => n.props.value === "https://example.test") !== undefined,
	);
	const form = find(connect, (n) => n.type === "form");
	if (!form) throw new Error("no connect form");
	(form.props.onSubmit as (event: unknown) => void)({
		preventDefault: () => {},
	});
	const waiting = await app.until((o) => text(o).includes("Finish signing in"));
	const code = find(waiting, byTestId("native-sign-in-code"));
	expect(text(code ? [code] : [])).toContain("1MS M3G");
	expect(text(waiting)).toContain("https://example.test");
	expect(text(waiting)).toContain("this same code and server address");
	expect(text(waiting)).toContain("Older servers don't show one");
});
