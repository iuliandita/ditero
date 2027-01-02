import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { OfflinePrivateWorkspace } from "./OfflinePrivateWorkspace.tsx";

const device = vi.hoisted(() => ({
	keyring: {},
	account: null as object | null,
}));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: () => device.keyring,
}));
vi.mock("../../lib/e2e/offline-store.ts", () => ({
	readOfflineAccount: () => device.account,
}));
vi.mock("../../lib/zero-offline.tsx", () => ({
	OfflineZeroProvider: () => "saved lists",
}));

const account = { kind: "active", userId: "a" };
it.each([
	["saved private keys are open", true, account, true],
	["they are locked, or there are none", false, account, false],
	["the last answer was that nobody is signed in", true, null, false],
	["another account used this device", true, { userId: "b" }, false],
])("when %s, opens the saved lists: %s", (_, privateOffline, last, opens) => {
	device.keyring = { userId: "a", privateOffline };
	device.account = last;
	expect(
		renderToStaticMarkup(<OfflinePrivateWorkspace />).includes("saved lists"),
	).toBe(opens);
});
