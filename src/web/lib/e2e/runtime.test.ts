import { expect, test, vi } from "vitest";
import { browserE2eRuntime } from "./runtime.ts";

const signOut = vi.hoisted(() => vi.fn());

vi.mock("../auth-client.ts", () => ({ authClient: { signOut } }));

type SignOutOptions = {
	onSuccess: (response: { data: unknown }) => Promise<void>;
};

test.each([
	null,
	"<html>Proxy</html>",
	{ success: false },
])("browser sign-out rejects an unconfirmed response: %j", async (data) => {
	signOut.mockImplementationOnce(
		async (_body: unknown, { onSuccess }: SignOutOptions) => {
			await onSuccess({ data });
			return { data, error: null };
		},
	);
	const cleanup = vi.fn(async () => {});
	await expect(browserE2eRuntime.signOut(cleanup)).rejects.toThrow(
		"Sign-out was not confirmed",
	);
	expect(cleanup).not.toHaveBeenCalled();
});

test("browser sign-out awaits confirmed cleanup before the auth client can redirect", async () => {
	let cleaned = false;
	const cleanup = async () => {
		await Promise.resolve();
		await Promise.resolve();
		cleaned = true;
	};
	signOut.mockImplementationOnce(
		async (_body: unknown, { onSuccess }: SignOutOptions) => {
			const data = { success: true };
			await onSuccess({ data });
			expect(cleaned).toBe(true);
			return { data, error: null };
		},
	);
	await expect(browserE2eRuntime.signOut(cleanup)).resolves.toBeUndefined();
});
