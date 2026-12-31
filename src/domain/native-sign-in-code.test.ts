import { expect, test } from "vitest";
import { nativeSignInCode } from "./native-sign-in-code.ts";

const GRANT = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

// Computed outside this code base from the format in the runbook.
test.each([
	["https://example.test", "1MSM3G"],
	["https://other.test", "DHQXRQ"],
	["https://example.test:8443", "46AS83"],
])("one grant id gives each server its own code: %s", async (origin, code) => {
	expect(await nativeSignInCode(origin, GRANT)).toBe(code);
});

test("codes differ between grants on one server", async () => {
	const other = "CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg";
	expect(await nativeSignInCode("https://example.test", other)).not.toBe(
		"1MSM3G",
	);
});
