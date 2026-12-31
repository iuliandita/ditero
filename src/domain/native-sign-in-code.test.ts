import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { nativeSignInCode } from "./native-sign-in-code.ts";

test("the code is stable for one grant and differs between grants", async () => {
	const id = randomBytes(32).toString("base64url");
	expect(await nativeSignInCode(id)).toBe(await nativeSignInCode(id));
	const codes = await Promise.all(
		Array.from({ length: 200 }, () =>
			nativeSignInCode(randomBytes(32).toString("base64url")),
		),
	);
	for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
	// One collision in 200 draws of 30 bits is a 1 in 50000 event; allow it.
	expect(new Set(codes).size).toBeGreaterThanOrEqual(199);
});
