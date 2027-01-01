import { authClient } from "./auth-client.ts";

export async function signOutBrowser(
	afterConfirmed?: () => Promise<void>,
): Promise<void> {
	const result = await authClient.signOut(undefined, {
		// Better Auth may navigate to the provider after this hook.
		async onSuccess({ data }) {
			if (data?.success === true) await afterConfirmed?.();
		},
	});
	if (result.error) throw result.error;
	if (result.data?.success !== true)
		throw new Error("Sign-out was not confirmed");
}
