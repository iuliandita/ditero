import { beforeEach, describe, expect, test, vi } from "vitest";
import { authClient } from "./auth-client.ts";
import {
	confirmationMessage,
	confirmationRefusal,
	withRecentSignIn,
} from "./factor-confirmation.ts";

vi.mock("./auth-client.ts", () => ({ authClient: { $fetch: vi.fn() } }));
const confirm = vi.mocked(authClient.$fetch);

beforeEach(() => confirm.mockReset());

const refused = { error: { code: "SIGN_IN_CONFIRMATION_REQUIRED" } };

describe("withRecentSignIn", () => {
	test("confirms with the recent sign-in and repeats the action once", async () => {
		confirm.mockResolvedValue({ data: { status: true }, error: null });
		const done = { error: undefined };
		const run = vi
			.fn<() => Promise<{ error?: unknown }>>()
			.mockResolvedValueOnce(refused)
			.mockResolvedValueOnce(done);
		expect(await withRecentSignIn("approve-device", run, "grant")).toBe(done);
		expect(confirm).toHaveBeenCalledWith("/confirm-sign-in-factor", {
			method: "POST",
			body: {
				action: "approve-device",
				password: undefined,
				grantId: "grant",
			},
		});
		expect(run).toHaveBeenCalledTimes(2);
	});

	test("reports why the sign-in could not confirm and does not repeat", async () => {
		const error = { code: "PASSWORD_CONFIRMATION_REQUIRED", status: 403 };
		confirm.mockResolvedValue({ data: null, error });
		const run = vi.fn().mockResolvedValue(refused);
		expect(await withRecentSignIn("approve-device", run)).toEqual({ error });
		expect(run).toHaveBeenCalledTimes(1);
	});

	test("leaving during channel confirmation prevents a retry", async () => {
		const controller = new AbortController();
		confirm.mockImplementation(async () => {
			controller.abort();
			return { data: { status: true }, error: null };
		});
		const run = vi.fn().mockResolvedValue(refused);
		expect(
			await withRecentSignIn(
				"change-notification-channel",
				run,
				undefined,
				controller.signal,
			),
		).toBe(refused);
		expect(run).toHaveBeenCalledTimes(1);
	});

	test("leaves other errors to the caller", async () => {
		const other = { error: { code: "token-limit" } };
		expect(
			await withRecentSignIn("create-access-token", async () => other),
		).toBe(other);
		expect(confirm).not.toHaveBeenCalled();
	});
});

test.each([
	[{ code: "SESSION_NOT_FRESH" }, "Sign in again to confirm this change."],
	[
		{ code: "SIGN_IN_CONFIRMATION_REQUIRED" },
		"Confirm this change using your recent sign-in.",
	],
	[{ status: 429 }, "Too many attempts. Wait a few minutes and try again."],
	[{ code: "token-limit", status: 409 }, null],
	[new Error("offline"), null],
	[undefined, null],
])("names a refused confirmation %#", (error, text) => {
	expect(confirmationMessage(error)).toBe(text);
});

test.each([
	[403, { code: "PASSWORD_CONFIRMATION_REQUIRED" }, true],
	[403, "Forbidden", false],
	[409, { code: "key-loss-ack-required" }, false],
])("reads a refusal only from a coded 403 %#", async (status, body, read) => {
	const response = Response.json(body, { status });
	expect(await confirmationRefusal(response)).toEqual(read ? body : undefined);
	expect(await response.json()).toEqual(body);
});
