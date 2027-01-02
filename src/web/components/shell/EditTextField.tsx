import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { KeptMutator, TextField } from "../../../domain/refused-edit.ts";
import { m } from "../../../paraglide/messages.js";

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
	"dashboard.create": m.refused_edit_dashboard_create,
	"dashboard.update": m.refused_edit_dashboard_update,
	"template.save": m.refused_edit_template_save,
	"template.instantiateList": m.refused_edit_template_instantiate_list,
	"template.instantiateContent": m.refused_edit_template_instantiate_content,
	"workspace.create": m.refused_edit_workspace_create,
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
// The name of a stored edit or field can come from another version.
function label(
	labels: Record<string, () => string>,
	name: string,
	fallback: () => string,
): string {
	return Object.hasOwn(labels, name) ? labels[name]() : fallback();
}

export function editTextLabel(mutator: string, fallback: () => string): string {
	return label(EDIT_LABELS, mutator, fallback);
}

// "privateTask.create" reads like "task.create".
export const privateEditLabel = (mutator: string, fallback: () => string) =>
	editTextLabel(
		mutator.replace(/^private(.)/, (_, first: string) => first.toLowerCase()),
		fallback,
	);

export function EditTextField({
	field,
	text,
	copied,
	onCopy,
	testId,
}: {
	field: string;
	text: string;
	copied: boolean;
	onCopy: () => void;
	testId?: string;
}) {
	const fieldName = label(FIELD_LABELS, field, m.refused_field_unknown);
	return (
		<div className="rounded-md border p-2">
			<div className="flex items-center justify-between gap-2">
				<h4 className="text-xs text-muted-foreground">{fieldName}</h4>
				<Button
					variant="ghost"
					size="sm"
					className="min-h-11 md:min-h-8"
					aria-label={m.refused_edits_copy_aria({ field: fieldName })}
					onClick={onCopy}
				>
					{copied ? (
						<Check aria-hidden className="size-4" />
					) : (
						<Copy aria-hidden className="size-4" />
					)}
					{copied ? m.channel_copied() : m.channel_copy()}
				</Button>
			</div>
			<section
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to be reachable by keyboard.
				tabIndex={0}
				aria-label={fieldName}
				data-testid={testId}
				dir="auto"
				className="max-h-48 overflow-y-auto whitespace-pre-wrap text-start wrap-anywhere"
			>
				{text}
			</section>
		</div>
	);
}
