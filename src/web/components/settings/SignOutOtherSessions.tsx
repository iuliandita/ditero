import { useState } from "react";
import { Button } from "@/components/ui/button";
import { m } from "../../../paraglide/messages.js";
import { authClient } from "../../lib/auth-client.ts";

export function SignOutOtherSessions({
	disabled,
	onBusyChange,
}: {
	disabled?: boolean;
	onBusyChange?: (busy: boolean) => void;
}) {
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<"signed-out" | "sign-in" | "error">();

	async function signOutOthers() {
		setBusy(true);
		onBusyChange?.(true);
		setResult(undefined);
		try {
			const { error } = await authClient.revokeOtherSessions();
			setResult(
				error?.code === "SESSION_REVOCATION_REAUTH_REQUIRED"
					? "sign-in"
					: error
						? "error"
						: "signed-out",
			);
		} catch {
			setResult("error");
		} finally {
			setBusy(false);
			onBusyChange?.(false);
		}
	}

	return (
		<div className="space-y-2">
			{result !== "signed-out" && (
				<Button
					type="button"
					variant="outline"
					disabled={busy || disabled}
					onClick={() => void signOutOthers()}
				>
					{m.security_confirm_factor_revoke_others()}
				</Button>
			)}
			{result && (
				<p role="status" className="text-sm">
					{result === "signed-out"
						? m.security_confirm_factor_revoked()
						: result === "sign-in"
							? m.security_confirm_factor_revoke_reauth()
							: m.security_confirm_factor_revoke_error()}
				</p>
			)}
		</div>
	);
}
