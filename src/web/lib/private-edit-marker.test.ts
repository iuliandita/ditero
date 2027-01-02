import { afterEach, expect, it, vi } from "vitest";
import { markPrivateEdits, privateEditsMarked } from "./private-edit-marker.ts";

afterEach(() => vi.unstubAllGlobals());

it("notes private edits for one account, and says when it cannot", () => {
	const stored = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => stored.set(key, value),
	});
	expect(privateEditsMarked("a")).toBe(false);
	expect(markPrivateEdits("a")).toBe(true);
	expect(privateEditsMarked("a")).toBe(true);
	expect(privateEditsMarked("b")).toBe(false);

	const refuse = () => {
		throw new DOMException("denied", "SecurityError");
	};
	vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse });
	expect(markPrivateEdits("a")).toBe(false);
	expect(privateEditsMarked("a")).toBe(undefined);
});
