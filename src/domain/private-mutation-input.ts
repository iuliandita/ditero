import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { CONTENT_LIMITS } from "./content-limits.ts";
import { privateField, privateId } from "./private-workspace.ts";
import { presetToRRule, rruleToPreset } from "./recurrence.ts";

const MAX_PRIVATE_ARGUMENT_BYTES = 256 * 1024;

export const privateContentId = z.string().refine(privateId);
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
		z.string().refine((value) => {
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
	.regex(
		/^FREQ=((DAILY|YEARLY);INTERVAL=[1-9][0-9]{0,3}|MONTHLY;INTERVAL=[1-9][0-9]{0,3};BYMONTHDAY=([1-9]|[12][0-9]|3[01])|WEEKLY;INTERVAL=[1-9][0-9]{0,3};BYDAY=(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU)){0,6})$/,
	)
	.pipe(
		z.string().refine((value) => {
			const preset = rruleToPreset(value);
			return preset !== null && presetToRRule(preset) === value;
		}),
	);

const reference = {
	workspaceId: privateContentId,
	id: privateContentId,
	keyVersion: privateKeyVersion,
};
const taskFields = {
	notes: z.string().nullish(),
	quantity: z.string().nullish(),
	unit: z.string().nullish(),
	category: z.string().nullish(),
	dueAt: z
		.number()
		.int()
		.min(-210_866_803_200_000)
		.max(8_640_000_000_000_000)
		.nullish(),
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
		([field, value]) => !Object.hasOwn(reference, field) && value !== undefined,
	);

export const privateMutationInputs = {
	"privateList.create": z
		.strictObject({
			...reference,
			title: z.string(),
			kind: z.enum(["tasks", "shopping", "checklist", "project", "habits"]),
			sortKey,
		})
		.refine(listFieldsMatch),
	"privateList.update": z
		.strictObject({
			...reference,
			title: z.string().optional(),
			completedDisplay: z.enum(["sink", "keep", "hide"]).optional(),
			sortKey: sortKey.optional(),
		})
		.refine(hasPatch)
		.refine(listFieldsMatch),
	"privateTask.create": z
		.strictObject({
			...reference,
			...taskFields,
			listId: privateContentId,
			title: z.string(),
			sortKey,
			parentId: privateContentId.nullish(),
		})
		.refine(taskFieldsMatch),
	"privateTask.update": z
		.strictObject({
			...reference,
			...taskFields,
			title: z.string().optional(),
			sortKey: sortKey.optional(),
			done: z.literal(false).optional(),
			rrule: privateRule.nullish(),
			recurrenceRelative: z.boolean().optional(),
		})
		.refine(hasPatch)
		.refine(taskFieldsMatch),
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

type PrivateEdit<Name extends PrivateTextMutator> = z.infer<
	(typeof privateMutationInputs)[Name]
>;

// The push has already been decoded as JSON. Bound that argument before
// validating envelopes, and keep parser issues out of refusals and logs.
export function parsePrivateEdit<Name extends PrivateTextMutator>(
	name: Name,
	input: unknown,
): PrivateEdit<Name> | null;
export function parsePrivateEdit(
	name: PrivateTextMutator,
	input: unknown,
): PrivateEdit<PrivateTextMutator> | null {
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
