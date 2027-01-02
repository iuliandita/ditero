import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { CONTENT_LIMITS } from "./content-limits.ts";
import { maxSealedTextLength, type SealedTextField } from "./e2e/text.ts";
import { PRIVATE_ID_PREFIX } from "./private-id.ts";
import { privateField, privateId } from "./private-workspace.ts";
import { presetToRRule, rruleToPreset } from "./recurrence.ts";

const MAX_PRIVATE_ARGUMENT_BYTES = 256 * 1024;

const PRIVATE_ID_LENGTH = PRIVATE_ID_PREFIX.length + 36;
export const privateContentId = z
	.string()
	.length(PRIVATE_ID_LENGTH)
	.refine(privateId);
export const privateKeyVersion = z.number().int().min(1).max(2_147_483_647);

export const PRIVATE_TASK_TEXT_COLUMNS = [
	"title",
	"notes",
	"quantity",
	"unit",
	"category",
] as const;

const sortKey = z
	.string()
	.max(CONTENT_LIMITS.sortKey)
	.regex(/^[A-Za-z][A-Za-z0-9]+$/)
	.pipe(
		z
			.string()
			.max(CONTENT_LIMITS.sortKey)
			.refine((value) => {
				try {
					generateKeyBetween(value, null);
					return true;
				} catch {
					return false;
				}
			}),
	);

const privateRule = z
	.string()
	.max(CONTENT_LIMITS.recurrenceRule)
	.regex(
		/^FREQ=((DAILY|YEARLY);INTERVAL=[1-9][0-9]{0,3}|MONTHLY;INTERVAL=[1-9][0-9]{0,3};BYMONTHDAY=([1-9]|[12][0-9]|3[01])|WEEKLY;INTERVAL=[1-9][0-9]{0,3};BYDAY=(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU)){0,6})$/,
	)
	.pipe(
		z
			.string()
			.max(CONTENT_LIMITS.recurrenceRule)
			.refine((value) => {
				try {
					const preset = rruleToPreset(value);
					return preset !== null && presetToRRule(preset) === value;
				} catch {
					return false;
				}
			}),
	);

const sealed = (field: SealedTextField) =>
	z.string().max(maxSealedTextLength(field));

const scope = {
	workspaceId: privateContentId,
	keyVersion: privateKeyVersion,
};
const reference = { ...scope, id: privateContentId };
// Use absolute bounds so old queued edits never expire on replay.
const actionTime = {
	actedAt: z.number().int().min(0).max(253_402_300_799_999),
};
const timedReference = { ...reference, ...actionTime };
const habitOccurrence = {
	...scope,
	...actionTime,
	habitId: privateContentId,
	date: z
		.string()
		.length(10)
		.refine(
			(value) =>
				!value.startsWith("0000") && z.iso.date().safeParse(value).success,
		),
};
const storedTime = z
	.number()
	.int()
	.min(-210_866_803_200_000)
	.max(8_640_000_000_000_000);
const occurrence = z.strictObject({
	consumed: z.number().int().min(0).max(2_147_483_647),
	start: storedTime.nullable(),
});
const taskFields = {
	notes: sealed("task.notes").nullish(),
	quantity: sealed("task.quantity").nullish(),
	unit: sealed("task.unit").nullish(),
	category: sealed("task.category").nullish(),
	dueAt: storedTime.nullish(),
	dueAllDay: z.boolean().optional(),
	priority: z.number().int().min(0).max(3).optional(),
};
const listFieldsMatch = ({
	keyVersion,
	title,
}: {
	keyVersion: number;
	title?: string;
}) => title === undefined || privateField("list.title", title, keyVersion);
const taskFieldsMatch = (
	input: { keyVersion: number } & Partial<
		Record<(typeof PRIVATE_TASK_TEXT_COLUMNS)[number], string | null>
	>,
) =>
	PRIVATE_TASK_TEXT_COLUMNS.every((column) => {
		const value = input[column];
		return (
			value == null || privateField(`task.${column}`, value, input.keyVersion)
		);
	});
const hasPatch = (input: Record<string, unknown>) =>
	Object.entries(input).some(
		([field, value]) =>
			!Object.hasOwn(timedReference, field) && value !== undefined,
	);

export const privateMutationInputs = {
	"privateList.create": z
		.strictObject({
			...reference,
			title: sealed("list.title"),
			kind: z.enum(["tasks", "shopping", "checklist", "project", "habits"]),
			sortKey,
		})
		.refine(listFieldsMatch),
	"privateList.update": z
		.strictObject({
			...reference,
			title: sealed("list.title").optional(),
			completedDisplay: z.enum(["sink", "keep", "hide"]).optional(),
			sortKey: sortKey.optional(),
		})
		.refine(hasPatch)
		.refine(listFieldsMatch),
	"privateList.delete": z.strictObject(reference),
	"privateTask.create": z
		.strictObject({
			...timedReference,
			...taskFields,
			listId: privateContentId,
			title: sealed("task.title"),
			sortKey,
			parentId: privateContentId.nullish(),
		})
		.refine(taskFieldsMatch),
	"privateTask.update": z
		.strictObject({
			...timedReference,
			...taskFields,
			title: sealed("task.title").optional(),
			sortKey: sortKey.optional(),
			done: z.literal(false).optional(),
			rrule: privateRule.nullish(),
			recurrenceRelative: z.boolean().optional(),
		})
		.refine(hasPatch)
		.refine(taskFieldsMatch),
	"privateTask.move": z.strictObject({
		...reference,
		listId: privateContentId,
		sortKey,
	}),
	"privateTask.delete": z.strictObject(reference),
	"privateTask.complete": z.strictObject({
		...timedReference,
		occurrence: occurrence.nullable(),
	}),
	"privateTask.skipOccurrence": z.strictObject({
		...timedReference,
		occurrence,
	}),
	"privateHabit.log": z.strictObject({
		...habitOccurrence,
		status: z.enum(["done", "skipped"]),
	}),
	"privateHabit.unlog": z.strictObject(habitOccurrence),
};

export const PRIVATE_TEXT_MUTATORS = [
	"privateList.create",
	"privateList.update",
	"privateTask.create",
	"privateTask.update",
] as const satisfies readonly (keyof typeof privateMutationInputs)[];
export type PrivateTextMutator = (typeof PRIVATE_TEXT_MUTATORS)[number];

export function isPrivateTextMutator(name: string): name is PrivateTextMutator {
	const allowed: readonly string[] = PRIVATE_TEXT_MUTATORS;
	return allowed.includes(name);
}

export function isPrivateMutator(name: string): name is PrivateMutationName {
	return Object.hasOwn(privateMutationInputs, name);
}

export type PrivateMutationName = keyof typeof privateMutationInputs;
type PrivateEdit<Name extends PrivateMutationName> = z.infer<
	(typeof privateMutationInputs)[Name]
>;

// The push has already been decoded as JSON. Bound that argument before
// validating envelopes, and keep parser issues out of refusals and logs.
export function parsePrivateEdit<Name extends PrivateMutationName>(
	name: Name,
	input: unknown,
): PrivateEdit<Name> | null;
export function parsePrivateEdit(
	name: PrivateMutationName,
	input: unknown,
): PrivateEdit<PrivateMutationName> | null {
	let json: string | undefined;
	try {
		json = JSON.stringify(input);
	} catch {
		return null;
	}
	if (
		!json ||
		json.length > MAX_PRIVATE_ARGUMENT_BYTES ||
		new TextEncoder().encode(json).byteLength > MAX_PRIVATE_ARGUMENT_BYTES
	)
		return null;

	const result = privateMutationInputs[name].safeParse(input);
	return result.success ? result.data : null;
}
