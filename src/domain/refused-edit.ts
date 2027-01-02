import { z } from "zod";
import {
	isPrivateTextMutator,
	PRIVATE_TASK_TEXT_COLUMNS,
	PRIVATE_TEXT_MUTATORS,
	type PrivateTextMutator,
	parsePrivateEdit,
	privateContentId,
	privateKeyVersion,
} from "./private-mutation-input.ts";
import { privateField } from "./private-workspace.ts";

// What the server keeps of an edit it refused, and what its author gets back.

export const REFUSED_EDIT_LIMITS = {
	rowBytes: 256 * 1024,
	// Rows that still hold text, and how much they may hold together.
	rows: 100,
	userBytes: 4 * 1024 * 1024,
	// Rows of any kind. Past this nothing more is recorded for the user.
	totalRows: 1000,
	// Refused role changes. They hold no text and do not count above.
	roleRows: 20,
	days: 30,
} as const;

export const REFUSAL_REASONS = [
	"denied",
	"not_found",
	"content_limit",
	"label_name_taken",
	"unsupported",
	"role_confirmation_required",
	"other",
] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

const TASK_FIELDS = ["title", "notes", "quantity", "unit", "category"] as const;
export const TEXT_FIELDS = {
	"task.create": TASK_FIELDS,
	"task.update": TASK_FIELDS,
	"comment.add": ["body"],
	"comment.edit": ["body"],
	"list.create": ["title"],
	"list.update": ["title"],
	"folder.create": ["name"],
	"folder.update": ["name"],
	"label.create": ["name"],
	"label.update": ["name"],
	"view.create": ["name"],
	"view.update": ["name"],
	"dashboard.create": ["name"],
	"dashboard.update": ["name"],
	"template.save": ["name", "content"],
	"template.instantiateList": ["name"],
	"template.instantiateContent": ["name", "content"],
	"workspace.create": ["name"],
} as const satisfies Record<string, readonly string[]>;
export type KeptMutator = keyof typeof TEXT_FIELDS;
export type TextField = (typeof TEXT_FIELDS)[KeptMutator][number];

const ALL_FIELDS: readonly TextField[] = [
	...new Set(Object.values(TEXT_FIELDS).flat()),
];

export function isKeptMutator(name: string): name is KeptMutator {
	return Object.hasOwn(TEXT_FIELDS, name);
}

type Json = Record<string, unknown>;
function isRecord(value: unknown): value is Json {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}
function text(value: unknown): string {
	return typeof value === "string" && value.trim() ? value : "";
}

function outline(task: unknown, indent = ""): string[] {
	if (!isRecord(task)) return [];
	const amount = [text(task.quantity), text(task.unit)]
		.filter(Boolean)
		.join(" ");
	const head = [
		text(task.title),
		amount && `(${amount})`,
		text(task.category) && `[${text(task.category)}]`,
	]
		.filter(Boolean)
		.join(" ");
	const inner = `${indent}  `;
	return [
		...(head ? [`${indent}- ${head}`] : []),
		...(text(task.notes)
			? text(task.notes)
					.split("\n")
					.map((line) => inner + line)
			: []),
		...(!indent && Array.isArray(task.subtasks)
			? task.subtasks.flatMap((subtask) => outline(subtask, inner))
			: []),
	];
}

function templateText(content: unknown): string {
	if (!isRecord(content)) return "";
	const tasks = Array.isArray(content.tasks) ? content.tasks : [content.task];
	return tasks.flatMap((task) => outline(task)).join("\n");
}

function keptTemplateTask(task: unknown, root = true): Json {
	if (!isRecord(task)) return {};
	const kept = Object.fromEntries(
		TASK_FIELDS.filter(
			(field) => Object.hasOwn(task, field) && typeof task[field] === "string",
		).map((field) => [field, task[field]]),
	);
	if (root && Array.isArray(task.subtasks))
		kept.subtasks = task.subtasks.map((subtask) =>
			keptTemplateTask(subtask, false),
		);
	return kept;
}

function keptTemplateContent(content: unknown): Json {
	if (!isRecord(content)) return {};
	if (Array.isArray(content.tasks))
		return { tasks: content.tasks.map((task) => keptTemplateTask(task)) };
	return { task: keptTemplateTask(content.task) };
}

// The text a person wrote in this edit; empty for one that carries none. The
// arguments were refused, so nothing about their shape can be relied on. A name
// this version does not know is searched for every field we know.
export function authoredText(
	mutator: string,
	args: unknown,
): { field: TextField; text: string }[] {
	if (!isRecord(args)) return [];
	const fields: readonly TextField[] = isKeptMutator(mutator)
		? TEXT_FIELDS[mutator]
		: ALL_FIELDS;
	return fields.flatMap((field) => {
		const value = field === "content" ? templateText(args[field]) : args[field];
		return text(value) ? [{ field, text: text(value) }] : [];
	});
}

// Keep the outline shape so older servers can still display stored templates.
export function keptArgs(mutator: string, args: unknown): Json {
	if (!isRecord(args)) return {};
	const known = isKeptMutator(mutator);
	const fields: readonly TextField[] = known
		? TEXT_FIELDS[mutator]
		: ALL_FIELDS;
	const kept: Json = {};
	for (const field of fields) {
		if (!Object.hasOwn(args, field)) continue;
		const value = args[field];
		if (field === "content") {
			if (known && isRecord(value)) kept[field] = keptTemplateContent(value);
		} else if (typeof value === "string") kept[field] = value;
	}
	return kept;
}

const privateRecoverySchema = z.strictObject({
	workspaceId: privateContentId,
	id: privateContentId,
	keyVersion: privateKeyVersion,
	fields: z.strictObject({
		"list.title": z.string().optional(),
		"task.title": z.string().optional(),
		"task.notes": z.string().optional(),
		"task.quantity": z.string().optional(),
		"task.unit": z.string().optional(),
		"task.category": z.string().optional(),
	}),
});
export type PrivateRecovery = z.infer<typeof privateRecoverySchema>;

export function privateRefusal(
	mutator: PrivateTextMutator,
	input: unknown,
): PrivateRecovery | null {
	const parsed = parsePrivateEdit(mutator, input);
	if (!parsed) return null;
	const { workspaceId, id, keyVersion } = parsed;
	const fields: PrivateRecovery["fields"] = {};
	if (mutator.startsWith("privateList.")) {
		if (parsed.title !== undefined) fields["list.title"] = parsed.title;
	} else {
		const text: Partial<
			Record<(typeof PRIVATE_TASK_TEXT_COLUMNS)[number], string | null>
		> = parsed;
		for (const column of PRIVATE_TASK_TEXT_COLUMNS) {
			const value = text[column];
			if (value != null) fields[`task.${column}`] = value;
		}
	}
	return Object.keys(fields).length
		? { workspaceId, id, keyVersion, fields }
		: null;
}

function validRecovery(
	mutator: PrivateTextMutator,
	{ keyVersion, fields }: PrivateRecovery,
) {
	const prefix = mutator.startsWith("privateList.") ? "list." : "task.";
	const names = Object.keys(fields) as (keyof PrivateRecovery["fields"])[];
	return (
		names.length > 0 &&
		(!mutator.endsWith(".create") || fields[`${prefix}title`] !== undefined) &&
		names.every(
			(field) =>
				field.startsWith(prefix) &&
				privateField(field, fields[field], keyVersion),
		)
	);
}

export function parsePrivateRecovery(
	mutator: string,
	value: unknown,
): PrivateRecovery | null {
	if (!isPrivateTextMutator(mutator)) return null;
	const result = privateRecoverySchema.safeParse(value);
	return result.success && validRecovery(mutator, result.data)
		? result.data
		: null;
}

// Open strings where a newer server may send a value this page does not know.
const refusedEditSchema = z.object({
	id: z.string(),
	mutator: z.string(),
	reason: z.enum(REFUSAL_REASONS).catch("other"),
	limit: z
		.object({
			unit: z.enum(["characters", "items", "bytes"]),
			count: z.number(),
		})
		.nullable()
		.catch(null),
	// Null when the text was over a storage limit and was not kept.
	fields: z.array(z.object({ field: z.string(), text: z.string() })).nullable(),
	createdAt: z.number(),
});
export const refusedEditListSchema = z.object({
	owner: z.string(),
	edits: z.array(refusedEditSchema),
});
export type RefusedEditList = z.infer<typeof refusedEditListSchema>;
export type RefusedEdit = RefusedEditList["edits"][number];

export const privateRefusedEditListSchema = z.object({
	owner: z.string(),
	edits: z.array(
		refusedEditSchema
			.omit({ fields: true })
			.extend({
				mutator: z.enum(PRIVATE_TEXT_MUTATORS),
				recovery: z.unknown(),
			})
			.transform((edit) => ({
				...edit,
				recovery: parsePrivateRecovery(edit.mutator, edit.recovery),
			})),
	),
});
export type PrivateRefusedEditList = z.infer<
	typeof privateRefusedEditListSchema
>;
