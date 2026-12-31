import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const locale = vi.hoisted(() => ({ value: "en" }));
vi.mock("../../paraglide/runtime.js", async (original) => ({
	...(await original<typeof import("../../paraglide/runtime.js")>()),
	getLocale: () => locale.value,
}));
vi.mock("../lib/auth-client.ts", () => ({ authClient: {} }));
vi.mock("../lib/zero-lifecycle.ts", () => ({}));
vi.mock("./Login.tsx", () => ({ AuthShell: () => null, Login: () => null }));

import {
	parsePreview,
	RequestDetails,
	requestAge,
} from "./NativeAuthorize.tsx";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const PREVIEW = {
	deviceLabel: "Maya's desktop",
	expiresAt: "2030-01-01T00:03:00Z",
	state: "pending",
	code: "QVXFG2",
	ageSeconds: 130,
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	locale.value = "en";
});
afterEach(() => vi.useRealTimers());

function render() {
	const view = parsePreview(PREVIEW);
	if (view.kind !== "pending") throw new Error("expected a pending request");
	return renderToStaticMarkup(
		<RequestDetails
			request={view}
			name="Maya Chen"
			email="maya@example.test"
			server="todo.example.test"
		/>,
	);
}

test("consent shows the code, its age and who named the device", () => {
	const html = render();
	expect(html).toContain("QVX FG2");
	expect(html).toContain("2 minutes ago");
	expect(html).toContain("Device name (claimed by the requester)");
	expect(html).toContain("is showing this same code");
	expect(html).toContain("Older versions don&#x27;t show one");
});

test("the code stays left to right and is read by character in Arabic", () => {
	locale.value = "ar";
	const html = render();
	expect(html).toMatch(/<span dir="ltr"[^>]*><span aria-hidden="true"/);
	expect(html).toContain('<span class="sr-only">Q, V, X, F, G, 2</span>');
	expect(html).toContain("رمز المطابقة");
});

test.each([
	[0, "less than a minute ago"],
	[59, "less than a minute ago"],
	[60, "1 minute ago"],
	[119, "1 minute ago"],
	[240, "4 minutes ago"],
	[-30, "less than a minute ago"],
])("a request %i seconds old reads %s", (seconds, text) => {
	expect(requestAge(NOW - seconds * 1000, NOW)).toBe(text);
});

test.each(["code", "ageSeconds"])("a preview without %s is an error", (key) => {
	expect(parsePreview({ ...PREVIEW, [key]: undefined })).toEqual({
		kind: "error",
	});
});
