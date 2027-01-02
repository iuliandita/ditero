import {
	type FormEvent,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { FactorAction } from "../../../domain/factor-action.ts";
import { m } from "../../../paraglide/messages.js";
import { authErrorMessage } from "../../lib/auth-messages.ts";
import { confirmSignInFactor } from "../../lib/factor-confirmation.ts";
import { SignOutOtherSessions } from "./SignOutOtherSessions.tsx";

export function ConfirmSignInFactor({
	action,
	grantId,
	disabled = false,
	description,
	returnFocus,
	onClose,
	onConfirmed,
}: {
	action: FactorAction;
	grantId?: string;
	disabled?: boolean;
	description?: string;
	// For a trigger that is disabled while its request runs and so loses focus.
	returnFocus?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onConfirmed: () => void;
}) {
	const id = useId();
	const [trigger] = useState(() => document.activeElement);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [limited, setLimited] = useState(false);
	const shown = useRef(false);
	useEffect(() => {
		shown.current = true;
		return () => {
			shown.current = false;
		};
	}, []);

	async function confirm(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || disabled) return;
		setBusy(true);
		setError(null);
		setLimited(false);
		try {
			const { data, error } = await confirmSignInFactor(
				action,
				password,
				grantId,
			);
			// Leaving the page while the password is checked ends the action.
			if (!shown.current) return;
			if (data?.status === true && !error) {
				onConfirmed();
				return;
			}
			setLimited(error?.status === 429);
			setError(
				error?.status === 429
					? m.security_confirm_factor_rate_limit()
					: authErrorMessage(
							{
								code:
									error && "code" in error && typeof error.code === "string"
										? error.code
										: undefined,
								status: error?.status,
							},
							m.security_confirm_factor_error,
						),
			);
		} catch {
			setError(m.security_confirm_factor_error());
		} finally {
			setBusy(false);
			setPassword("");
		}
	}

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent
				showCloseButton={false}
				onCloseAutoFocus={(event) => {
					const target = returnFocus?.current ?? trigger;
					if (target instanceof HTMLElement && target.isConnected) {
						event.preventDefault();
						target.focus();
					}
				}}
			>
				<DialogHeader>
					<DialogTitle>{m.security_confirm_factor_title()}</DialogTitle>
					<DialogDescription>
						{description ?? m.security_confirm_factor_description()}
					</DialogDescription>
				</DialogHeader>
				{disabled && (
					<p role="status" className="text-sm text-muted-foreground">
						{m.auth_session_checking()}
					</p>
				)}
				<form className="grid gap-4" onSubmit={(event) => void confirm(event)}>
					<div className="grid gap-1">
						<label htmlFor={id}>{m.security_password_placeholder()}</label>
						<Input
							id={id}
							type="password"
							autoComplete="current-password"
							required
							readOnly={busy}
							aria-invalid={error !== null}
							aria-describedby={error ? `${id}-error` : undefined}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
						/>
						{error && (
							<p id={`${id}-error`} role="alert" className="text-destructive">
								{error}
							</p>
						)}
					</div>
					{limited && (
						<SignOutOtherSessions
							disabled={busy || disabled}
							onBusyChange={setBusy}
						/>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={onClose}
						>
							{m.action_close()}
						</Button>
						<Button type="submit" disabled={busy || disabled}>
							{m.action_continue()}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
