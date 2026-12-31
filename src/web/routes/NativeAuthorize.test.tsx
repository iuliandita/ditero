import { afterEach, beforeEach, expect, test, vi } from "vitest";

const locale = vi.hoisted(() => ({ value: "en" }));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../lib/hook-renderer.test-util.ts")).hookMocks,
}));
vi.mock("../../paraglide/runtime.js", async (original) => ({
	...(await original<typeof import("../../paraglide/runtime.js")>()),
	getLocale: () => locale.value,
}));
vi.mock("../lib/auth-client.ts", () => ({ authClient: {} }));
vi.mock("../lib/zero-lifecycle.ts", () => ({}));
vi.mock("./Login.tsx", () => ({
	AuthShell: ({ children }: { children: unknown }) => children,
	Login: () => null,
}));

import { byTestId, find, mount, text } from "../lib/hook-renderer.test-util.ts";
import { NativeAuthorize } from "./NativeAuthorize.tsx";

const GRANT = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const PREVIEW = {
	deviceLabel: "Maya's desktop",
	expiresAt: "2030-01-01T00:03:00Z",
	state: "pending",
	ageSeconds: 130,
	expiresInSeconds: 170,
};
const session = {
	user: { id: "u", name: "Maya Chen", email: "maya@example.test" },
} as never;

let preview: Record<string, unknown>;
beforeEach(() => {
	vi.useFakeTimers({
		toFake: [
			"setTimeout",
			"clearTimeout",
			"setInterval",
			"clearInterval",
			"Date",
			"performance",
		],
	});
	locale.value = "en";
	preview = PREVIEW;
	vi.stubGlobal("window", {
		location: new URL(
			`https://EXAMPLE.test:443/native/authorize?grantId=${GRANT}`,
		),
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(preview)),
	);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const allow = byTestId("native-authorize-allow");
async function open() {
	const page = mount(<NativeAuthorize session={session} isPending={false} />);
	const output = await page.until((o) => find(o, allow) !== undefined);
	return { page, output };
}

test("consent shows the code for this server, the age and who named the device", async () => {
	const shown = text((await open()).output);
	expect(shown).toContain("1MS M3G");
	expect(shown).toContain("https://example.test");
	expect(shown).toContain("2 minutes ago");
	expect(shown).toContain("Device name (claimed by the requester)");
	expect(shown).toContain("this same code and server address");
	expect(shown).toContain("your app opened this browser tab itself");
});

test("the code stays left to right and is read by character in Arabic", async () => {
	locale.value = "ar";
	const { output } = await open();
	const code = find(output, byTestId("native-sign-in-code"));
	expect(code?.props.dir).toBe("ltr");
	expect(
		text([find(output, (n) => n.props.className === "sr-only") ?? "missing"]),
	).toBe("1, M, S, M, 3, G");
	expect(text(output)).toContain("رمز المطابقة");
});

test("the age keeps counting when the browser clock is moved back", async () => {
	const { page } = await open();
	vi.setSystemTime(Date.now() - 3_600_000);
	vi.advanceTimersByTime(60_000);
	expect(text(page.render())).toContain("3 minutes ago");
});

test("a new request reads as less than a minute old", async () => {
	preview = { ...PREVIEW, ageSeconds: 59 };
	expect(text((await open()).output)).toContain("less than a minute ago");
});

test("an open page stops offering Allow when the request expires", async () => {
	const { page } = await open();
	vi.advanceTimersByTime(169_000);
	expect(find(page.render(), allow)).toBeDefined();
	vi.advanceTimersByTime(1_000);
	const output = page.render();
	expect(find(output, allow)).toBeUndefined();
	expect(find(output, byTestId("native-authorize-invalid"))).toBeDefined();
});

test.each([
	"ageSeconds",
	"expiresInSeconds",
])("a preview without %s from an older server is not offered", async (key) => {
	preview = { ...PREVIEW, [key]: undefined };
	const page = mount(<NativeAuthorize session={session} isPending={false} />);
	const output = await page.until(
		(o) => find(o, byTestId("native-authorize-retry")) !== undefined,
	);
	expect(find(output, allow)).toBeUndefined();
});
