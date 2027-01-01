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
vi.mock("../lib/sign-out.ts", () => ({}));
vi.mock("../components/ui/snackbar.tsx", () => ({
	useSnackbar: () => ({ show: vi.fn() }),
}));
vi.mock("./Login.tsx", () => ({
	AuthShell: ({ children }: { children: unknown }) => children,
	Login: () => null,
}));

import {
	byTestId,
	find,
	mount,
	text,
	visibleText,
} from "../lib/hook-renderer.test-util.ts";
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
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), {
			location: new URL(
				`https://EXAMPLE.test:443/native/authorize?grantId=${GRANT}`,
			),
		}),
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(preview)),
	);
});
afterEach(() => {
	vi.restoreAllMocks();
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
	const shown = visibleText((await open()).output);
	expect(shown).toContain("1MS M3G");
	expect(shown).toContain("https://example.test");
	expect(shown).toContain("2 minutes ago");
	expect(shown).toContain("Device name (claimed by the requester)");
	expect(shown).toContain("this same server address and code");
});

test("the missing-code exception is a closed choice that still asks for the address", async () => {
	const { output } = await open();
	const exception = find(output, (n) => n.type === "details");
	expect(exception?.props.open).toBeUndefined();
	const shown = text(exception ? [exception] : []);
	expect(shown).toContain("My app is an older version that shows no code");
	expect(shown).toContain("The server address must still match");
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

const invalid = byTestId("native-authorize-invalid");
const calls = (path: string) =>
	vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes(path));

test("a preview that arrives after its deadline never offers Allow", async () => {
	vi.mocked(fetch).mockImplementation(async () => {
		vi.advanceTimersByTime(3_000);
		return Response.json({ ...PREVIEW, expiresInSeconds: 1 });
	});
	const page = mount(<NativeAuthorize session={session} isPending={false} />);
	const output = await page.until(
		(o) => (find(o, allow) ?? find(o, invalid)) !== undefined,
	);
	expect(find(output, allow)).toBeUndefined();
});

test("a slow preview counts its delay toward the deadline", async () => {
	vi.mocked(fetch).mockImplementationOnce(async () => {
		vi.advanceTimersByTime(3_000);
		return Response.json({ ...PREVIEW, expiresInSeconds: 10 });
	});
	const { page } = await open();
	vi.advanceTimersByTime(7_000);
	expect(find(page.render(), invalid)).toBeDefined();
});

function clickAllow(output: Parameters<typeof find>[0]) {
	const button = find(output, allow);
	if (!button) throw new Error("no Allow button");
	(button.props.onClick as () => void)();
}

// Moves the clocks without firing timers, as when the browser throttles them.
function passWithoutTimers(ms: number) {
	const now = performance.now();
	vi.spyOn(performance, "now").mockReturnValue(now + ms);
	vi.setSystemTime(Date.now() + ms);
}

test("clicking Allow after the deadline sends nothing", async () => {
	const { page, output } = await open();
	passWithoutTimers(170_000);
	clickAllow(output);
	expect(find(page.render(), invalid)).toBeDefined();
	expect(calls("/approve")).toHaveLength(0);
});

test.each([
	"visibilitychange",
	"pageshow",
	"focus",
])("returning to the page checks the deadline: %s", async (event) => {
	const { page } = await open();
	passWithoutTimers(170_000);
	window.dispatchEvent(new Event(event));
	expect(find(page.render(), invalid)).toBeDefined();
});

test("waking from sleep asks the server again before anything is approved", async () => {
	const { page, output } = await open();
	// performance.now() stands still during sleep; the wall clock does not.
	vi.setSystemTime(Date.now() + 600_000);
	vi.mocked(fetch).mockImplementation(async () =>
		Response.json({ code: "invalid-grant" }, { status: 404 }),
	);
	clickAllow(output);
	await page.until((o) => find(o, invalid) !== undefined);
	expect(calls("/preview")).toHaveLength(2);
	expect(calls("/approve")).toHaveLength(0);
});

test("sleep while the preview is loading asks the server again", async () => {
	vi.mocked(fetch).mockImplementationOnce(async () => {
		vi.setSystemTime(Date.now() + 600_000);
		return Response.json(preview);
	});
	const { page, output } = await open();
	vi.mocked(fetch).mockImplementation(async () =>
		Response.json({ code: "invalid-grant" }, { status: 404 }),
	);
	clickAllow(output);
	await page.until((o) => find(o, invalid) !== undefined);
	expect(calls("/approve")).toHaveLength(0);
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
