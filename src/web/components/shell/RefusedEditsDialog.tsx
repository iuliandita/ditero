import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import type {
	RefusalReason,
	RefusedEdit,
} from "../../../domain/refused-edit.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { useRefusedEdits } from "../../hooks/useSyncStatus.ts";
import { copyText } from "../../lib/clipboard.ts";
import { contentLimitMessage } from "../../lib/mutator-messages.ts";
import { EditTextField, editTextLabel } from "./EditTextField.tsx";

const REASONS: Record<Exclude<RefusalReason, "content_limit">, () => string> = {
	denied: m.refused_reason_denied,
	not_found: m.refused_reason_not_found,
	label_name_taken: m.mutator_error_label_name_taken,
	unsupported: m.refused_reason_unsupported,
	other: m.refused_reason_other,
};

function reasonText({ reason, limit }: RefusedEdit): string {
	if (reason !== "content_limit") return REASONS[reason]();
	return limit
		? contentLimitMessage(limit.unit, limit.count)
		: m.refused_reason_other();
}

export function RefusedEditsDialog({
	open,
	onOpenChange,
	onClosed,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onClosed: () => void;
}) {
	const { store, edits, failed } = useRefusedEdits();
	const [status, setStatus] = useState("");
	const list = useRef<HTMLUListElement>(null);
	const title = useRef<HTMLHeadingElement>(null);

	useEffect(() => {
		if (!open) return;
		setStatus("");
		void store?.load();
	}, [open, store]);

	// The dismissed row takes the focused button with it.
	function dismissed(index: number) {
		setStatus(m.refused_edits_dismissed());
		requestAnimationFrame(() => {
			const buttons = list.current?.querySelectorAll<HTMLElement>(
				"[data-refused-dismiss]",
			);
			const next = buttons?.[Math.min(index, buttons.length - 1)];
			(next ?? title.current)?.focus();
		});
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-testid="refused-edits"
				className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-lg"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					onClosed();
				}}
			>
				<DialogHeader className="pe-8">
					<DialogTitle ref={title} tabIndex={-1} className="outline-none">
						{m.refused_edits_title()}
					</DialogTitle>
					<DialogDescription>{m.refused_edits_intro()}</DialogDescription>
				</DialogHeader>
				<p role="status" className="sr-only">
					{status}
				</p>
				{failed && (
					<div role="alert" className="flex flex-col items-start gap-2">
						<p className="text-destructive">{m.refused_edits_load_failed()}</p>
						<Button
							variant="outline"
							className="min-h-11 md:min-h-8"
							onClick={() => void store?.load()}
						>
							{m.action_retry()}
						</Button>
					</div>
				)}
				{!edits && !failed && (
					<p className="text-muted-foreground">{m.app_loading()}</p>
				)}
				{edits?.length === 0 && !failed && (
					<p className="text-muted-foreground">{m.refused_edits_empty()}</p>
				)}
				{edits && edits.length > 0 && (
					<ul ref={list} className="flex flex-col divide-y">
						{edits.map((edit, index) => (
							<RefusedEditRow
								key={edit.id}
								edit={edit}
								onCopied={() => setStatus(m.channel_copied_announcement())}
								dismiss={async () => {
									await store?.dismiss(edit.id);
									dismissed(index);
								}}
							/>
						))}
					</ul>
				)}
			</DialogContent>
		</Dialog>
	);
}

function RefusedEditRow({
	edit,
	onCopied,
	dismiss,
}: {
	edit: RefusedEdit;
	onCopied: () => void;
	dismiss: () => Promise<void>;
}) {
	const [copied, setCopied] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const name = editTextLabel(edit.mutator, m.refused_edit_unknown);

	async function copy(field: string, text: string) {
		setError(null);
		if (await copyText(text)) {
			setCopied(field);
			onCopied();
		} else {
			setCopied(null);
			setError(m.refused_edits_copy_failed());
		}
	}

	async function remove() {
		setBusy(true);
		setError(null);
		try {
			await dismiss();
		} catch (caught) {
			console.error("Dismissing a refused edit failed", caught);
			setError(m.refused_edits_dismiss_failed());
			setBusy(false);
		}
	}

	return (
		<li
			data-testid="refused-edit"
			className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0"
		>
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="font-medium">{name}</h3>
					<time
						dateTime={new Date(edit.createdAt).toISOString()}
						className="text-xs text-muted-foreground"
					>
						{new Intl.DateTimeFormat(getLocale(), {
							dateStyle: "medium",
							timeStyle: "short",
						}).format(edit.createdAt)}
					</time>
				</div>
				<Button
					variant="outline"
					size="sm"
					className="min-h-11 shrink-0 md:min-h-8"
					data-refused-dismiss=""
					aria-label={m.refused_edits_dismiss_aria({ edit: name })}
					aria-disabled={busy}
					onClick={() => {
						if (!busy) void remove();
					}}
				>
					{m.refused_edits_dismiss()}
				</Button>
			</div>
			<p>{reasonText(edit)}</p>
			{edit.fields === null && (
				<p className="text-muted-foreground">
					{m.refused_edits_text_dropped()}
				</p>
			)}
			{edit.fields?.map(({ field, text }) => (
				<EditTextField
					key={field}
					field={field}
					text={text}
					copied={copied === field}
					onCopy={() => void copy(field, text)}
					testId="refused-edit-text"
				/>
			))}
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
		</li>
	);
}
