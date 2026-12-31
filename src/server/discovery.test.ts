import { describe, expect, test } from "vitest";
import { resolveDiscoveryMode } from "./discovery.ts";

describe("discovery configuration", () => {
	test("defaults to email and accepts each supported mode", () => {
		expect(resolveDiscoveryMode({})).toBe("email");
		expect(resolveDiscoveryMode({ DITERO_DISCOVERY: "" })).toBe("email");
		for (const mode of ["email", "directory", "private"] as const) {
			expect(resolveDiscoveryMode({ DITERO_DISCOVERY: mode })).toBe(mode);
		}
	});
	test("rejects unknown values", () => {
		for (const value of ["privat", " "]) {
			expect(() => resolveDiscoveryMode({ DITERO_DISCOVERY: value })).toThrow(
				"DITERO_DISCOVERY",
			);
		}
	});
});
