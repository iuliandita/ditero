import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CURRENT_KDF_VERSION } from "../../../domain/e2e/kdf.ts";
import {
	generateRecoveryCode,
	normaliseRecoveryCode,
	RecoveryCodeError,
} from "../../../domain/e2e/recovery-code.ts";
import { E2E_ACCOUNT_HEADER } from "../../../domain/e2e/wire.ts";
import { m } from "../../../paraglide/messages.js";
import { createDeriver } from "../../lib/e2e/derive.ts";
import { useKeyring } from "../../lib/e2e/KeyringProvider.tsx";
import { KeyringError } from "../../lib/e2e/keyring.ts";
import { readSavedIdentity } from "../../lib/e2e/offline-store.ts";
import {
	buildReplacement,
	fetchRecoveryIdentity,
	openRecoveryWrap,
	postRewrap,
	RewrapError,
} from "../../lib/e2e/rewrap.ts";
import { browserE2eRuntime } from "../../lib/e2e/runtime.ts";
import { MIN_PASSPHRASE_LENGTH } from "./EnrollmentWizard.tsx";
import { RecoveryCodeCard } from "./RecoveryCodeCard.tsx";

type Pane = "code" | "reset" | "display";
type SaveCheck =
	| "saved"
	| "returned-to-form"
	| "unverified"
	| "passphrase-changed";
type SaveStatus = Exclude<SaveCheck, "returned-to-form"> | "unchecked";
type IssuedCode = {
	display: string;
	canonical: string;
	passphraseWrapped: string;
	recoveryWrapped: string;
};

// Shell flow 3. Panes, not a dialog of its own: a user who has just failed a
// passphrase must not lose the surface they were on, so this renders inside
// the unlock dialog that offered it.
export function RecoverDialog({
	userId,
	onDismissable,
	onDone,
}: {
	userId: string;
	/**
	 * Prevents closing while replacing the wraps and until the user confirms
	 * saving the replacement code.
	 */
	onDismissable: (dismissable: boolean) => void;
	onDone: () => void;
}) {
	const { adoptPrivateKey, identity, refresh, runtime } = useKeyring();
	// This is the compare-and-set input at the time recovery was opened.
	const [identityAtOpen, setIdentityAtOpen] = useState(identity);
	const [pane, setPane] = useState<Pane>("code");
	const [code, setCode] = useState("");
	const [codeError, setCodeError] = useState<string | null>(null);
	const [passphrase, setPassphrase] = useState("");
	const [confirmPassphrase, setConfirmPassphrase] = useState("");
	const [resetError, setResetError] = useState<string | null>(null);
	const [typed, setTyped] = useState("");
	const [confirmError, setConfirmError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [canCloseDisplay, setCanCloseDisplay] = useState(false);
	const [saveStatus, setSaveStatus] = useState<SaveStatus>("saved");
	const [privateKey, setPrivateKey] = useState<Uint8Array | null>(null);
	// Captured on the pane that opened it, and used as the compare-and-set
	// token on the next pane. Re-reading it there would defeat the check: it
	// would fetch whatever the row holds now, which is what the check exists
	// to notice has changed.
	const [previousRecovery, setPreviousRecovery] = useState<string | null>(null);
	const [issued, setIssued] = useState<IssuedCode | null>(null);

	const codeId = useId();
	const passphraseId = useId();
	const confirmId = useId();
	const typedId = useId();

	const deriver = useMemo(() => createDeriver(), []);
	useEffect(() => () => deriver.dispose(), [deriver]);

	useEffect(() => {
		onDismissable(
			pane === "code" || (!busy && (pane !== "display" || canCloseDisplay)),
		);
	}, [pane, busy, canCloseDisplay, onDismissable]);

	async function verifyIssuedSave(pending: IssuedCode): Promise<SaveCheck> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15_000);
		const fetchCurrent: typeof runtime.fetcher = (input, init) =>
			runtime.fetcher(input, {
				...init,
				cache: "no-store",
				signal: controller.signal,
				...(runtime === browserE2eRuntime
					? { headers: { [E2E_ACCOUNT_HEADER]: userId } }
					: {}),
			});
		try {
			const response = await fetchCurrent("/api/e2e/identity", {
				credentials: "include",
			});
			const current = response.ok
				? readSavedIdentity(await response.json())
				: null;
			if (!current) return "unverified";
			if (current.publicKey === identityAtOpen?.publicKey) {
				const recovery = await fetchRecoveryIdentity(fetchCurrent);
				// Both wraps carry the same kind of key and have the same wire limits.
				if (
					recovery.formatVersion !== current.formatVersion ||
					!readSavedIdentity({
						...current,
						enrolled: recovery.enrolled,
						passphraseWrapped: recovery.recoveryWrapped,
						passphraseSalt: recovery.recoverySalt,
					})
				)
					return "unverified";
				if (recovery.recoveryWrapped === pending.recoveryWrapped)
					return current.passphraseWrapped === pending.passphraseWrapped
						? "saved"
						: "passphrase-changed";
				if (recovery.recoveryWrapped === previousRecovery) {
					setResetError(m.e2e_recovery_save_refused());
					setPane("reset");
				} else {
					setCodeError(m.e2e_recovery_replaced_elsewhere());
					setPrivateKey(null);
					setPane("code");
				}
			} else {
				setCodeError(m.e2e_rewrap_conflict());
				setPrivateKey(null);
				setPane("code");
			}
			setIdentityAtOpen(current);
			setIssued(null);
			setTyped("");
			setCode("");
			setCanCloseDisplay(false);
			setSaveStatus("saved");
			return "returned-to-form";
		} catch {
			return "unverified";
		} finally {
			clearTimeout(timer);
		}
	}

	async function submitCode(): Promise<void> {
		if (busy || !code) return;
		setBusy(true);
		setCodeError(null);
		try {
			// Checksum first, so a mistyped character fails in milliseconds
			// instead of paying the Argon2 derivation to say the same thing.
			const canonical = await normaliseRecoveryCode(code);
			const recoveryIdentity = await fetchRecoveryIdentity(runtime.fetcher);
			setPrivateKey(
				await openRecoveryWrap({
					userId,
					identity: recoveryIdentity,
					code: canonical,
					derive: deriver.derive,
				}),
			);
			setPreviousRecovery(recoveryIdentity.recoveryWrapped);
			setPane("reset");
		} catch (error) {
			if (error instanceof RecoveryCodeError) {
				setCodeError(
					error.reason === "checksum"
						? m.e2e_recovery_confirm_checksum()
						: m.e2e_recovery_wrong(),
				);
			} else if (error instanceof KeyringError && error.reason === "stale") {
				setCodeError(m.e2e_unlock_stale());
			} else {
				setCodeError(m.e2e_recovery_wrong());
			}
		} finally {
			setBusy(false);
		}
	}

	async function submitReset(): Promise<void> {
		if (busy || !privateKey) return;
		if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
			setResetError(m.e2e_passphrase_too_short());
			return;
		}
		if (passphrase !== confirmPassphrase) {
			setResetError(m.e2e_passphrase_mismatch());
			return;
		}
		onDismissable(false);
		setBusy(true);
		setResetError(null);
		setConfirmError(null);
		let pending: IssuedCode | null = null;
		try {
			// Both secrets are replaced, mandatorily. Someone here has just
			// demonstrated they do not know their passphrase, and the code they
			// used has passed through a text field and possibly a clipboard;
			// leaving either in place keeps one secret nobody should trust.
			const recovery = await generateRecoveryCode();
			const version = identityAtOpen?.formatVersion ?? CURRENT_KDF_VERSION;
			if (!identityAtOpen?.passphraseWrapped || !previousRecovery) {
				throw new RewrapError("failed", "recover: identity is incomplete");
			}
			const replacement = {
				passphrase: await buildReplacement({
					userId,
					privateKey,
					secret: passphrase,
					purpose: "passphrase",
					version,
					previousWrapped: identityAtOpen.passphraseWrapped,
					derive: deriver.derive,
				}),
				recovery: await buildReplacement({
					userId,
					privateKey,
					secret: recovery.canonical,
					purpose: "recovery",
					version,
					previousWrapped: previousRecovery,
					derive: deriver.derive,
				}),
				formatVersion: version,
			};
			pending = {
				display: recovery.display,
				canonical: recovery.canonical,
				passphraseWrapped: replacement.passphrase.wrapped,
				recoveryWrapped: replacement.recovery.wrapped,
			};
			setIssued(pending);
			setPane("display");
			await postRewrap(replacement, runtime.fetcher);
		} catch (error) {
			if (pending) {
				setSaveStatus("unchecked");
				void refresh();
				if (
					error instanceof RewrapError &&
					error.status &&
					error.status < 500 &&
					(await verifyIssuedSave(pending)) === "saved"
				)
					setSaveStatus("saved");
				return;
			}
			setResetError(m.e2e_rewrap_failed());
		} finally {
			setBusy(false);
		}
	}

	async function confirmIssued(): Promise<void> {
		if (busy || !issued || !privateKey) return;
		setBusy(true);
		setConfirmError(null);
		try {
			let canonical: string;
			try {
				canonical = await normaliseRecoveryCode(typed);
			} catch (error) {
				setConfirmError(
					error instanceof RecoveryCodeError && error.reason === "checksum"
						? m.e2e_recovery_confirm_checksum()
						: m.e2e_recovery_confirm_mismatch(),
				);
				return;
			}
			if (canonical !== issued.canonical) {
				setConfirmError(m.e2e_recovery_confirm_mismatch());
				return;
			}
			if (saveStatus !== "saved") {
				const result = await verifyIssuedSave(issued);
				if (result === "returned-to-form") return;
				setSaveStatus(result);
				if (result !== "saved") {
					setCanCloseDisplay(true);
					return;
				}
			}
			setCanCloseDisplay(true);
			await adoptPrivateKey(privateKey, true);
		} catch {
			setConfirmError(m.e2e_identity_unavailable());
			return;
		} finally {
			setBusy(false);
		}
		onDone();
	}

	return (
		<>
			{pane === "code" && (
				<>
					<DialogHeader>
						<DialogTitle>{m.e2e_recovery_title()}</DialogTitle>
						<DialogDescription>
							{m.e2e_recovery_description()}
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<label htmlFor={codeId} className="text-sm font-medium">
								{m.e2e_recovery_field()}
							</label>
							{/*
							  dir="ltr" for the same reason the code block carries it:
							  the group order is load-bearing and an RTL locale would
							  render a typed code back to front.
							*/}
							<Input
								id={codeId}
								data-testid="e2e-recover-code"
								dir="ltr"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={code}
								onChange={(event) => setCode(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") void submitCode();
								}}
							/>
						</div>

						{codeError && (
							<p
								role="alert"
								data-testid="e2e-recover-error"
								className="text-sm text-destructive"
							>
								{codeError}
							</p>
						)}

						<Button
							type="button"
							className="self-end"
							data-testid="e2e-recover-submit"
							disabled={busy || !code}
							onClick={() => void submitCode()}
						>
							{busy ? m.e2e_unlock_working() : m.e2e_recovery_submit()}
						</Button>
					</div>
				</>
			)}

			{pane === "reset" && (
				<>
					<DialogHeader>
						<DialogTitle>{m.e2e_recovery_reset_heading()}</DialogTitle>
						<DialogDescription>
							{m.e2e_recovery_reset_intro()}
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<label htmlFor={passphraseId} className="text-sm font-medium">
								{m.e2e_field_passphrase()}
							</label>
							<Input
								id={passphraseId}
								data-testid="e2e-recover-passphrase"
								type="password"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={passphrase}
								onChange={(event) => setPassphrase(event.target.value)}
							/>
						</div>

						<div className="flex flex-col gap-1.5">
							<label htmlFor={confirmId} className="text-sm font-medium">
								{m.e2e_field_passphrase_confirm()}
							</label>
							<Input
								id={confirmId}
								data-testid="e2e-recover-passphrase-confirm"
								type="password"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={confirmPassphrase}
								onChange={(event) => setConfirmPassphrase(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") void submitReset();
								}}
							/>
						</div>

						{resetError && (
							<p
								role="alert"
								data-testid="e2e-recover-reset-error"
								className="text-sm text-destructive"
							>
								{resetError}
							</p>
						)}

						<Button
							type="button"
							className="self-end"
							data-testid="e2e-recover-reset-submit"
							disabled={busy || !passphrase || !confirmPassphrase}
							onClick={() => void submitReset()}
						>
							{busy ? m.e2e_enroll_working() : m.e2e_recovery_reset_submit()}
						</Button>
					</div>
				</>
			)}

			{pane === "display" && issued && (
				<>
					<DialogHeader>
						<DialogTitle>{m.e2e_recovery_heading()}</DialogTitle>
						<DialogDescription>{m.e2e_recovery_intro()}</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-3">
						{saveStatus === "unchecked" && (
							<p role="status">{m.e2e_recovery_save_unconfirmed()}</p>
						)}
						{(saveStatus === "unverified" ||
							saveStatus === "passphrase-changed") && (
							<p role="alert" data-testid="e2e-recover-save-status">
								{saveStatus === "unverified"
									? m.e2e_recovery_save_unverified()
									: m.e2e_recovery_passphrase_changed()}
							</p>
						)}
						<RecoveryCodeCard display={issued.display} allowDownload />

						{!canCloseDisplay && (
							<p
								data-testid="e2e-recover-must-confirm"
								className="text-sm font-medium"
							>
								{m.e2e_recovery_must_confirm()}
							</p>
						)}

						<div className="flex flex-col gap-1.5">
							<label htmlFor={typedId} className="text-sm font-medium">
								{m.e2e_recovery_confirm_label()}
							</label>
							<Input
								id={typedId}
								data-testid="e2e-recover-confirm"
								dir="ltr"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={typed}
								onChange={(event) => setTyped(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") void confirmIssued();
								}}
							/>
						</div>

						{confirmError && (
							<p
								role="alert"
								data-testid="e2e-recover-confirm-error"
								className="text-sm text-destructive"
							>
								{confirmError}
							</p>
						)}

						<Button
							type="button"
							className="self-end"
							data-testid="e2e-recover-confirm-submit"
							disabled={busy || !typed}
							onClick={() => void confirmIssued()}
						>
							{m.e2e_recovery_confirm_submit()}
						</Button>
					</div>
				</>
			)}
		</>
	);
}
