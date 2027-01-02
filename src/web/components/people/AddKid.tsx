import { Copy } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	DISPLAY_NAME_MAX_LENGTH,
	normalizeDisplayName,
} from "../../../auth/display-name.ts";
import { m } from "../../../paraglide/messages.js";
import { copyText } from "../../lib/clipboard.ts";
import {
	confirmationMessage,
	confirmationRefusal,
	passwordRequired,
	withRecentSignIn,
} from "../../lib/factor-confirmation.ts";
import { httpErrorMessage } from "../../lib/http-error.ts";
import { mutationErrorMessage } from "../../lib/mutator-messages.ts";
import { ConfirmSignInFactor } from "../settings/ConfirmSignInFactor.tsx";
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from "./role-labels.ts";

// A kid is only ever granted member/viewer in the shared workspace (mirrors the
// server MANAGED_ROLES gate in auth/managed-account.ts).
type ManagedRole = "member" | "viewer";

export function AddKid({
	workspaceId,
	open,
	onOpenChange,
}: {
	workspaceId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [role, setRole] = useState<ManagedRole>("member");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [handle, setHandle] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	// The attempt that asked for the password.
	const [confirming, setConfirming] = useState<AbortSignal | null>(null);
	const submitButton = useRef<HTMLButtonElement>(null);
	const attempt = useRef<AbortController | null>(null);
	const nameId = useId();
	const passwordId = useId();

	function reset() {
		attempt.current?.abort();
		setBusy(false);
		setConfirming(null);
		setDisplayName("");
		setPassword("");
		setRole("member");
		setError(null);
		setHandle(null);
		setCopied(false);
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: closing the dialog in any way or showing another workspace ends the attempt.
	useEffect(() => reset, [open, workspaceId]);

	async function submit() {
		if (busy) return;
		let name: string;
		try {
			name = normalizeDisplayName(displayName);
		} catch {
			setError(m.account_name_invalid());
			return;
		}
		const controller = new AbortController();
		attempt.current = controller;
		const { signal } = controller;
		setBusy(true);
		setError(null);
		try {
			const { response: res, error: refused } = await withRecentSignIn(
				"create-managed-account",
				async () => {
					const response = await fetch("/api/account/managed", {
						method: "POST",
						credentials: "include",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							workspaceId,
							displayName: name,
							password,
							role,
						}),
					});
					return { response, error: await confirmationRefusal(response) };
				},
				undefined,
				signal,
			);
			if (signal.aborted) return;
			if (passwordRequired(refused)) {
				setConfirming(signal);
				return;
			}
			const refusal = confirmationMessage(refused);
			if (refusal) {
				setError(refusal);
				return;
			}
			if (!res.ok) {
				const message = await httpErrorMessage(
					res,
					m.add_kid_failed_status({ status: res.status }),
					true,
				);
				if (!signal.aborted) setError(message);
				return;
			}
			const data = (await res.json()) as { userId: string; email: string };
			if (!signal.aborted) setHandle(data.email);
		} catch (e) {
			const message = mutationErrorMessage(e, m.add_kid_failed);
			if (!signal.aborted) setError(message);
		} finally {
			if (!signal.aborted) setBusy(false);
		}
	}

	async function copyHandle() {
		if (!handle) return;
		if (await copyText(handle)) setCopied(true);
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(o) => {
				if (!o) reset();
				onOpenChange(o);
			}}
		>
			<DialogContent data-testid="add-kid-dialog">
				<DialogHeader>
					<DialogTitle>{m.add_kid_dialog_title()}</DialogTitle>
					<DialogDescription>{m.add_kid_description()}</DialogDescription>
				</DialogHeader>

				{handle ? (
					<div className="flex flex-col gap-2">
						<span className="text-sm text-muted-foreground">
							{m.add_kid_handle_hint()}
						</span>
						<div className="flex items-center gap-2">
							<Input
								data-testid="add-kid-handle"
								readOnly
								value={handle}
								aria-label={m.add_kid_handle_aria()}
								onFocus={(e) => e.currentTarget.select()}
							/>
							<Button
								type="button"
								variant="outline"
								size="icon"
								aria-label={m.add_kid_copy_handle_aria()}
								data-testid="add-kid-copy"
								onClick={() => void copyHandle()}
							>
								<Copy />
							</Button>
						</div>
						{copied && (
							<span role="status" className="text-sm text-muted-foreground">
								{m.copied_to_clipboard()}
							</span>
						)}
						<Button
							type="button"
							variant="outline"
							className="self-end"
							onClick={reset}
						>
							{m.add_kid_another()}
						</Button>
					</div>
				) : (
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<label htmlFor={nameId} className="text-sm font-medium">
								{m.field_name()}
							</label>
							<Input
								id={nameId}
								data-testid="add-kid-name"
								maxLength={DISPLAY_NAME_MAX_LENGTH}
								value={displayName}
								placeholder={m.add_kid_name_placeholder()}
								onChange={(e) => setDisplayName(e.target.value)}
							/>
						</div>

						<div className="flex flex-col gap-1.5">
							<label htmlFor={passwordId} className="text-sm font-medium">
								{m.field_password()}
							</label>
							<Input
								id={passwordId}
								data-testid="add-kid-password"
								type="password"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
							/>
						</div>

						<div className="flex flex-col gap-1.5">
							<span className="text-sm font-medium">{m.field_role()}</span>
							<Select
								value={role}
								onValueChange={(v) => setRole(v as ManagedRole)}
							>
								<SelectTrigger
									aria-label={m.field_role()}
									data-testid="add-kid-role"
									className="w-full"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="member">{ROLE_LABELS.member()}</SelectItem>
									<SelectItem value="viewer">{ROLE_LABELS.viewer()}</SelectItem>
								</SelectContent>
							</Select>
							<p className="text-sm text-muted-foreground">
								{ROLE_DESCRIPTIONS[role]()}
							</p>
						</div>

						{error && (
							<p role="alert" className="text-sm text-destructive">
								{error}
							</p>
						)}

						<Button
							type="button"
							ref={submitButton}
							data-testid="add-kid-submit"
							disabled={busy || !displayName.trim() || !password}
							className="self-end"
							onClick={() => void submit()}
						>
							{m.add_kid_submit()}
						</Button>
					</div>
				)}
			</DialogContent>
			{confirming && (
				<ConfirmSignInFactor
					action="create-managed-account"
					returnFocus={submitButton}
					onClose={() => setConfirming(null)}
					onConfirmed={() => {
						// The password can be accepted after the dialog was closed.
						if (confirming.aborted) return;
						setConfirming(null);
						void submit();
					}}
				/>
			)}
		</Dialog>
	);
}
