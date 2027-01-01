import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { CONTENT_LIMITS } from "./content-limits.ts";
import { PUBLIC_API_ID, PublicApiError } from "./public-api.ts";
import {
	type ApiList,
	publicApiResourceSchemas,
} from "./public-api-resources.ts";

const validText = (value: string) =>
	!value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
const validSortKey = (value: string) => {
	if (
		value.length < 2 ||
		value.length > CONTENT_LIMITS.sortKey ||
		!/^[A-Za-z][A-Za-z0-9]+$/.test(value)
	)
		return false;
	try {
		generateKeyBetween(value, null);
		return true;
	} catch {
		return false;
	}
};
const stateToken = z.string().regex(/^[a-f0-9]{64}$/);
export const apiListObservationSchema = z
	.object({
		snapshot: publicApiResourceSchemas.lists,
		stateToken,
	})
	.strict();
export const apiListUpdateAckSchema = z
	.object({
		kind: z.literal("list-update-ack"),
		snapshot: publicApiResourceSchemas.lists,
	})
	.strict();
export const apiListUpdateSchema = z
	.object({
		workspaceId: PUBLIC_API_ID.refine(validText),
		expectedState: stateToken,
		patch: z
			.object({
				title: z
					.string()
					.trim()
					.min(1)
					.max(CONTENT_LIMITS.title)
					.refine(validText)
					.optional(),
				icon: z
					.string()
					.max(CONTENT_LIMITS.listIcon)
					.refine(validText)
					.nullable()
					.optional(),
				completedDisplay: z.enum(["sink", "keep", "hide"]).optional(),
				folderId: PUBLIC_API_ID.refine(validText).nullable().optional(),
				sortKey: z
					.string()
					.min(2)
					.max(CONTENT_LIMITS.sortKey)
					.regex(/^[A-Za-z][A-Za-z0-9]+$/)
					.refine(validSortKey)
					.optional(),
			})
			.strict()
			.refine(
				(value) => Object.values(value).some((field) => field !== undefined),
				"A list patch is required",
			),
	})
	.strict();
export type ApiListUpdate = z.infer<typeof apiListUpdateSchema>;

function ownFields(
	value: unknown,
	allowed: readonly string[],
): value is Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.getOwnPropertySymbols(value).length
	)
		return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Object.entries(Object.getOwnPropertyDescriptors(value)).every(
		([key, descriptor]) =>
			allowed.includes(key) &&
			descriptor.enumerable &&
			"value" in descriptor &&
			descriptor.value !== undefined,
	);
}
export function parseApiListUpdate(value: unknown): ApiListUpdate {
	if (
		!ownFields(value, ["workspaceId", "expectedState", "patch"]) ||
		!ownFields(value.patch, [
			"title",
			"icon",
			"completedDisplay",
			"folderId",
			"sortKey",
		])
	)
		throw new PublicApiError(400, "invalid-list", "Invalid list update fields");
	const parsed = apiListUpdateSchema.safeParse(value);
	if (!parsed.success)
		throw new PublicApiError(400, "invalid-list", "Invalid list update fields");
	return parsed.data;
}
export function canonicalApiListUpdate(
	listId: string,
	value: ApiListUpdate,
): string {
	const input = parseApiListUpdate(value);
	return JSON.stringify({
		operation: "list.update.v1",
		listId,
		workspaceId: input.workspaceId,
		expectedState: input.expectedState,
		patch: input.patch,
	});
}
export function canonicalApiListSnapshot(value: ApiList): string {
	return JSON.stringify({
		version: 1,
		snapshot: publicApiResourceSchemas.lists.parse(value),
	});
}
