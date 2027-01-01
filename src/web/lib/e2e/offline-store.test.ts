import { afterEach, expect, it, vi } from "vitest";
import {
	readOfflineAccount,
	recordOfflineAccount,
	setOfflineSession,
} from "./offline-store.ts";

function browserStorage() {
	const entries = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
	});
}

afterEach(() => vi.unstubAllGlobals());

it("an old tab cannot take over the current account's offline record", () => {
	browserStorage();
	recordOfflineAccount("current", 60);
	recordOfflineAccount("previous", 15);
	expect(readOfflineAccount()).toEqual({
		userId: "current",
		autoLockMinutes: 60,
	});
});

it("a background key refresh cannot restore offline eligibility after session expiry", () => {
	browserStorage();
	recordOfflineAccount("owner", 60);
	setOfflineSession("owner", false);
	recordOfflineAccount("owner", 15);
	expect(readOfflineAccount()).toBeNull();
	expect(readOfflineAccount(true)?.userId).toBe("owner");
	setOfflineSession("owner", true);
	expect(readOfflineAccount()).toEqual({
		userId: "owner",
		autoLockMinutes: 60,
	});
});
