import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { m } from "../../../paraglide/messages.js";
import { usePrivateText } from "../../hooks/usePrivateField.ts";
import { copyText } from "../../lib/clipboard.ts";
import { FilePickerCancelledError } from "../../lib/e2e/download.ts";
import { type PrivateText, writtenIn } from "../../lib/e2e/private-text.ts";
import type { AttachmentRuntime } from "../../lib/e2e/runtime.ts";
import {
	type EarlierEditRecovery,
	earlierEditRecoveryJson,
	exportableEdits,
} from "../../lib/earlier-edit-recovery.ts";
import { downloadLocalTextFile } from "../../lib/local-file-download.ts";
import { EditTextField, privateEditLabel } from "./EditTextField.tsx";
import { PrivateEditFields, UnlockToRead } from "./PrivateEditText.tsx";

type RecoveryActions = {
	userId: string;
	load: (signal: AbortSignal) => Promise<EarlierEditRecovery>;
	canDownload: boolean;
	pickFile?: AttachmentRuntime["pickFile"];
	isCurrent: () => boolean;
};

export function EarlierEditsDialog(actions: RecoveryActions) {
	const [open, setOpen] = useState(false);
	const title = useRef<HTMLHeadingElement>(null);
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>
				<Button variant="outline" size="sm" className="min-h-11 md:min-h-8">
					{m.sync_earlier_recovery_open()}
				</Button>
			</DialogTrigger>
			<DialogContent
				className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-lg"
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					title.current?.focus();
				}}
			>
				<DialogHeader className="pe-8">
					<DialogTitle ref={title} tabIndex={-1} className="outline-none">
						{m.sync_earlier_edits_title()}
					</DialogTitle>
					<DialogDescription>
						{m.sync_earlier_recovery_intro()}
					</DialogDescription>
				</DialogHeader>
				{open && <EarlierEditsContent {...actions} />}
			</DialogContent>
		</Dialog>
	);
}

function EarlierEditsContent({
	userId,
	load,
	canDownload,
	pickFile,
	isCurrent,
}: RecoveryActions) {
	const [recovery, setRecovery] = useState<EarlierEditRecovery>();
	const [revision, setRevision] = useState(0);
	const [status, setStatus] = useState("");
	const [saveFailed, setSaveFailed] = useState(false);
	const [saving, setSaving] = useState(false);
	const save = useRef<AbortController | null>(null);
	const text = usePrivateText(userId);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Refresh rereads the same local databases.
	useEffect(() => {
		const controller = new AbortController();
		void load(controller.signal).then(
			(result) => {
				if (!controller.signal.aborted && isCurrent()) setRecovery(result);
			},
			() => {
				if (!controller.signal.aborted && isCurrent())
					setRecovery({ edits: [], incomplete: true });
			},
		);
		return () => controller.abort();
	}, [load, revision, isCurrent]);
	useEffect(() => () => save.current?.abort(), []);
	// A refresh can find fewer edits. The text of the others goes.
	useEffect(() => {
		text.retain(writtenIn(recovery?.edits.map((edit) => edit.sealed) ?? []));
	}, [text, recovery]);

	async function download() {
		if (!recovery || !downloadable || save.current || !isCurrent()) return;
		const controller = new AbortController();
		save.current = controller;
		setSaving(true);
		setSaveFailed(false);
		setStatus("");
		try {
			await downloadLocalTextFile(
				{
					filename: "ditero-unsynced-edits.json",
					text: earlierEditRecoveryJson(recovery),
					type: "application/json",
				},
				controller.signal,
				pickFile,
			);
			if (!controller.signal.aborted && isCurrent())
				setStatus(
					pickFile
						? m.sync_earlier_recovery_saved()
						: m.portability_download_requested(),
				);
		} catch (error) {
			if (
				!controller.signal.aborted &&
				isCurrent() &&
				!(error instanceof FilePickerCancelledError)
			)
				setSaveFailed(true);
		} finally {
			save.current = null;
			if (!controller.signal.aborted) setSaving(false);
		}
	}

	const waiting = !recovery || saving;
	const exported = recovery ? exportableEdits(recovery).length : 0;
	const downloadable = canDownload && exported > 0;
	const sealed = recovery?.edits.some((edit) => edit.sealed);
	return (
		<>
			<div className="flex flex-wrap gap-2">
				<Button
					variant="outline"
					className="min-h-11 md:min-h-8"
					aria-disabled={waiting}
					onClick={() => {
						if (waiting || !isCurrent()) return;
						setRecovery(undefined);
						setSaveFailed(false);
						setStatus("");
						setRevision((value) => value + 1);
					}}
				>
					{m.sync_earlier_recovery_refresh()}
				</Button>
				{downloadable && (
					<Button
						variant="outline"
						className="min-h-11 md:min-h-8"
						aria-describedby="earlier-edits-download-privacy"
						aria-disabled={saving}
						onClick={() => void download()}
					>
						{m.portability_download()}
					</Button>
				)}
			</div>
			{downloadable && (
				<p
					id="earlier-edits-download-privacy"
					className="text-muted-foreground"
				>
					{m.sync_earlier_recovery_plaintext()}
					{recovery && exported < recovery.edits.length && (
						<> {m.sync_earlier_recovery_private_left_out()}</>
					)}
				</p>
			)}
			{sealed && (
				<UnlockToRead userId={userId} message={m.private_edits_locked()} />
			)}
			{saveFailed && (
				<p role="alert" className="text-destructive">
					{m.attachment_error_download_failed()}
				</p>
			)}
			<p
				role="status"
				className={recovery ? "sr-only" : "text-muted-foreground"}
			>
				{recovery ? status : m.app_loading()}
			</p>
			{recovery?.incomplete && (
				<p role="status" className="text-muted-foreground">
					{m.sync_earlier_recovery_incomplete()}
				</p>
			)}
			{recovery?.edits.length === 0 && !recovery.incomplete && (
				<p role="status" className="text-muted-foreground">
					{m.sync_earlier_recovery_empty()}
				</p>
			)}
			{!!recovery?.edits.length && (
				<ol className="list-decimal divide-y ps-5">
					{recovery.edits.map((edit, index) => (
						<EarlierEditRow
							// biome-ignore lint/suspicious/noArrayIndexKey: The chain position identifies this row within the snapshot.
							key={index}
							edit={edit}
							privateText={text}
							isCurrent={isCurrent}
							onCopied={() => setStatus(m.channel_copied_announcement())}
						/>
					))}
				</ol>
			)}
		</>
	);
}

function EarlierEditRow({
	edit,
	privateText,
	isCurrent,
	onCopied,
}: {
	edit: EarlierEditRecovery["edits"][number];
	privateText: PrivateText;
	isCurrent: () => boolean;
	onCopied: () => void;
}) {
	const [copied, setCopied] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	async function copy(field: string, text: string) {
		if (!isCurrent()) return;
		const ok = await copyText(text);
		if (!isCurrent()) return;
		setCopied(ok ? field : null);
		setFailed(!ok);
		if (ok) onCopied();
	}

	return (
		<li className="py-3 first:pt-0 last:pb-0" data-testid="earlier-edit">
			<div className="flex min-w-0 flex-col gap-2">
				<h3 className="font-medium">
					{edit.mutator
						? privateEditLabel(edit.mutator, m.sync_earlier_recovery_no_text)
						: m.sync_earlier_recovery_unsupported()}
				</h3>
				{edit.fields.map(({ field, text }) => (
					<EditTextField
						key={field}
						field={field}
						text={text}
						copied={copied === field}
						onCopy={() => void copy(field, text)}
						testId="earlier-edit-text"
					/>
				))}
				{edit.sealed && (
					<PrivateEditFields
						text={privateText}
						recovery={edit.sealed}
						isCurrent={isCurrent}
						onCopied={onCopied}
						testId="earlier-edit-text"
					/>
				)}
				{failed && (
					<p role="alert" className="text-destructive">
						{m.refused_edits_copy_failed()}
					</p>
				)}
			</div>
		</li>
	);
}
