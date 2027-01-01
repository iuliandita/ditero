import { Check, Copy } from "lucide-react";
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
	KeptMutator,
	RefusalReason,
	RefusedEdit,
	TextField,
} from "../../../domain/refused-edit.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { useRefusedEdits } from "../../hooks/useSyncStatus.ts";
import { copyText } from "../../lib/clipboard.ts";
import { contentLimitMessage } from "../../lib/mutator-messages.ts";

const EDIT_LABELS: Record<KeptMutator, () => string> = {
	"task.create": m.refused_edit_task_create,
	"task.update": m.refused_edit_task_update,
	"comment.add": m.refused_edit_comment_add,
	"comment.edit": m.refused_edit_comment_edit,
	"list.create": m.refused_edit_list_create,
	"list.update": m.refused_edit_list_update,
	"folder.create": m.refused_edit_folder_create,
	"folder.update": m.refused_edit_folder_update,
	"label.create": m.refused_edit_label_create,
	"label.update": m.refused_edit_label_update,
	"view.create": m.refused_edit_view_create,
	"view.update": m.refused_edit_view_update,
	"template.save": m.refused_edit_template_save,
};
const FIELD_LABELS: Record<TextField, () => string> = {
	title: m.field_title,
	notes: m.task_field_notes,
	quantity: m.tui_quantity,
	unit: m.shopping_unit_placeholder,
	category: m.refused_field_category,
	body: m.refused_field_body,
	name: m.field_name,
	content: m.refused_field_content,
};
const REASONS: Record<Exclude<RefusalReason, "content_limit">, () => string> = {
	denied: m.refused_reason_denied,
	not_found: m.refused_reason_not_found,
	label_name_taken: m.mutator_error_label_name_taken,
	unsupported: m.refused_reason_unsupported,
	other: m.refused_reason_other,
};

// The name of a stored edit or field can come from another version.
function label(
	labels: Record<string, () => string>,
	name: string,
	fallback: () => string,
): string {
	return Object.hasOwn(labels, name) ? labels[name]() : fallback();
}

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
	const name = label(EDIT_LABELS, edit.mutator, m.refused_edit_unknown);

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
			{edit.fields?.map(({ field, text }) => {
				const fieldName = label(FIELD_LABELS, field, m.refused_field_unknown);
				return (
					<div key={field} className="rounded-md border p-2">
						<div className="flex items-center justify-between gap-2">
							<h4 className="text-xs text-muted-foreground">{fieldName}</h4>
							<Button
								variant="ghost"
								size="sm"
								className="min-h-11 md:min-h-8"
								aria-label={m.refused_edits_copy_aria({ field: fieldName })}
								onClick={() => void copy(field, text)}
							>
								{copied === field ? (
									<Check aria-hidden className="size-4" />
								) : (
									<Copy aria-hidden className="size-4" />
								)}
								{copied === field ? m.channel_copied() : m.channel_copy()}
							</Button>
						</div>
						<section
							// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to be reachable by keyboard.
							tabIndex={0}
							aria-label={fieldName}
							data-testid="refused-edit-text"
							dir="auto"
							className="max-h-48 overflow-y-auto whitespace-pre-wrap text-start wrap-anywhere"
						>
							{text}
						</section>
					</div>
				);
			})}
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
		</li>
	);
}
