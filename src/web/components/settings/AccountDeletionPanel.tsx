import { useId, useRef, useState } from "react";
import { z } from "zod";
import { m } from "../../../paraglide/messages.js";
import { useKeyring } from "../../lib/e2e/KeyringProvider.tsx";
import {
	confirmationMessage,
	confirmationRefusal,
	passwordRequired,
	withRecentSignIn,
} from "../../lib/factor-confirmation.ts";
import { formatList } from "../../lib/intl-format.ts";
import { leaveWithoutAsking } from "../../lib/local-saves.ts";
import {
	carryDataKeptNotice,
	removeLocalReplicas,
} from "../../lib/sign-out.ts";
import {
	openPrivateQueues,
	retirementErrorMessage,
	retireZeroClients,
	saveAcceptedEdits,
} from "../../lib/zero-lifecycle.ts";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { ConfirmSignInFactor } from "./ConfirmSignInFactor.tsx";

const previewSchema = z.object({
	lastHolderWorkspaces: z.array(z.object({ id: z.string(), name: z.string() })),
	soleOwnerWorkspaces: z.array(z.object({ id: z.string(), name: z.string() })),
	privateWorkspacePresent: z.boolean().optional(),
});
const deletionSchema = z.object({ deleted: z.literal(true) });

type DeletionPreview = z.infer<typeof previewSchema>;

export function AccountDeletionPanel() {
	const { signOut, userId } = useKeyring();
	const [open, setOpen] = useState(false);
	const [preview, setPreview] = useState<DeletionPreview | null>(null);
	const [acknowledged, setAcknowledged] = useState(false);
	const [loading, setLoading] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const confirmButton = useRef<HTMLButtonElement>(null);
	const previewAbort = useRef<AbortController | null>(null);
	const ackId = useId();

	async function loadPreview() {
		previewAbort.current?.abort();
		const controller = new AbortController();
		previewAbort.current = controller;
		setLoading(true);
		setError(null);
		try {
			const response = await fetch("/api/account/deletion-preview", {
				credentials: "include",
				signal: controller.signal,
			});
			if (!response.ok) throw new Error(`preview failed: ${response.status}`);
			setPreview(previewSchema.parse(await response.json()));
		} catch (failure) {
			if (!controller.signal.aborted) {
				console.error(failure);
				setError(m.account_delete_failed());
			}
		} finally {
			if (!controller.signal.aborted) setLoading(false);
			if (previewAbort.current === controller) previewAbort.current = null;
		}
	}

	function showDialog() {
		setPreview(null);
		setAcknowledged(false);
		setError(null);
		setOpen(true);
		void loadPreview();
	}

	async function deleteAccount() {
		if (
			!preview ||
			preview.privateWorkspacePresent ||
			preview.soleOwnerWorkspaces.length > 0
		)
			return;
		if (preview.lastHolderWorkspaces.length > 0 && !acknowledged) return;
		setDeleting(true);
		setError(null);
		const unsaved = () =>
			openPrivateQueues(userId).filter((queue) => queue.getSnapshot().pending);
		if (unsaved().length > 0) {
			try {
				await saveAcceptedEdits();
			} catch (failure) {
				setError(retirementErrorMessage(failure));
				setDeleting(false);
				return;
			}
		}
		try {
			const { response, error: refused } = await withRecentSignIn(
				"delete-account",
				async () => {
					const response = await fetch("/api/account/delete", {
						method: "POST",
						credentials: "include",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ acknowledgeKeyLoss: acknowledged }),
					});
					return { response, error: await confirmationRefusal(response) };
				},
			);
			if (passwordRequired(refused)) {
				setConfirming(true);
				return;
			}
			const message = confirmationMessage(refused);
			if (message) {
				setError(message);
				return;
			}
			if (response.status === 409) {
				const conflict = await response.json().catch(() => undefined);
				if (conflict?.code === "private-workspace-present") {
					setPreview({ ...preview, privateWorkspacePresent: true });
					return;
				}
				await loadPreview();
				return;
			}
			if (
				!response.ok ||
				!deletionSchema.safeParse(await response.json()).success
			)
				throw new Error(`account delete failed: ${response.status}`);
			// The account and its sessions are gone: a failed sign-out changes
			// nothing, and unsynced edits have nowhere left to go.
			await signOut({ accountDeleted: true }).catch((failure: unknown) =>
				console.error("Sign-out after account deletion failed", failure),
			);
			for (const queue of unsaved()) queue.discard("all");
			await retireZeroClients().catch((failure: unknown) =>
				console.error("Closing the deleted account's data failed", failure),
			);
			const { dataKept } = await removeLocalReplicas(userId, true);
			if (dataKept) carryDataKeptNotice();
			leaveWithoutAsking();
			window.location.assign("/");
		} catch (failure) {
			console.error(failure);
			setError(m.account_delete_failed());
		} finally {
			setDeleting(false);
		}
	}

	const ownerNames = preview?.soleOwnerWorkspaces.map(({ name }) => name) ?? [];
	const lastHolderNames =
		preview?.lastHolderWorkspaces.map(({ name }) => name) ?? [];

	return (
		<section aria-labelledby="account-delete-heading">
			<h3 id="account-delete-heading" className="text-sm font-semibold">
				{m.account_delete_heading()}
			</h3>
			<p className="mt-1 max-w-prose text-sm text-muted-foreground">
				{m.account_delete_description()}
			</p>
			<Button
				className="mt-3"
				variant="destructive"
				type="button"
				data-testid="delete-account-open"
				onClick={showDialog}
			>
				{m.account_delete_action()}
			</Button>

			<AlertDialog
				open={open}
				onOpenChange={(next) => {
					if (!next && !deleting) previewAbort.current?.abort();
					if (!deleting) setOpen(next);
				}}
			>
				<AlertDialogContent data-testid="delete-account-dialog">
					<AlertDialogHeader>
						<AlertDialogTitle>
							{m.account_delete_dialog_title()}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{m.account_delete_dialog_body()}
						</AlertDialogDescription>
					</AlertDialogHeader>

					{loading ? (
						<p role="status" className="text-sm text-muted-foreground">
							{m.account_delete_loading()}
						</p>
					) : null}

					{preview?.privateWorkspacePresent ? (
						<p role="alert" className="text-sm text-destructive">
							{m.account_delete_private_workspace()}
						</p>
					) : null}

					{ownerNames.length > 0 ? (
						<div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
							<p className="font-medium">{m.account_delete_owner_title()}</p>
							<p className="mt-1 text-muted-foreground">
								{m.account_delete_owner_body({
									workspace: formatList(ownerNames),
								})}
							</p>
						</div>
					) : null}

					{lastHolderNames.length > 0 ? (
						<div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
							<p className="font-medium">{m.e2e_last_holder_title()}</p>
							<p className="mt-1 text-muted-foreground">
								{m.e2e_last_holder_body({
									workspace: formatList(lastHolderNames),
								})}
							</p>
							<div className="mt-3 flex items-start gap-2">
								<Checkbox
									id={ackId}
									className="mt-0.5"
									data-testid="delete-account-key-loss-ack"
									checked={acknowledged}
									onCheckedChange={(next) => setAcknowledged(next === true)}
								/>
								<label htmlFor={ackId}>{m.e2e_last_holder_ack()}</label>
							</div>
						</div>
					) : null}

					{error ? (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					) : null}

					<AlertDialogFooter>
						<AlertDialogCancel disabled={deleting}>
							{m.confirm_cancel()}
						</AlertDialogCancel>
						<Button
							variant="destructive"
							type="button"
							ref={confirmButton}
							data-testid="delete-account-confirm"
							disabled={
								loading ||
								deleting ||
								!preview ||
								preview.privateWorkspacePresent ||
								ownerNames.length > 0 ||
								(lastHolderNames.length > 0 && !acknowledged)
							}
							onClick={() => void deleteAccount()}
						>
							{m.account_delete_confirm()}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			{confirming && (
				<ConfirmSignInFactor
					action="delete-account"
					description={m.account_delete_confirm_password()}
					returnFocus={confirmButton}
					onClose={() => setConfirming(false)}
					onConfirmed={() => {
						setConfirming(false);
						void deleteAccount();
					}}
				/>
			)}
		</section>
	);
}
