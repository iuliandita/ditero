import { MutatorError } from "./mutator-error.ts";
import type { FilterField } from "./view-filter.ts";

// One namespace for private workspace IDs and IDs of their content.
// Keep it ASCII and free of SQL LIKE metacharacters.
export const PRIVATE_ID_PREFIX = "dpriv1-";
export const PRIVATE_ID_PATTERN = `${PRIVATE_ID_PREFIX}%`;

// Typed so that a new filter field has to be classified here.
const FILTER_VALUE_IS_ID: Record<FilterField, boolean> = {
	done: false,
	due: false,
	priority: false,
	kind: false,
	list: true,
	folder: true,
	label: true,
	assignee: true,
};

export function isPrivateId(value: unknown): boolean {
	return typeof value === "string" && value.startsWith(PRIVATE_ID_PREFIX);
}

export function isPrivateViewRef(value: unknown) {
	return (
		typeof value === "string" &&
		(isPrivateId(value) || isPrivateId(value.replace(/^dashboard:/, "")))
	);
}

// Inspect the raw JSON so a malformed argument cannot hide an ID from the
// refusal recorder. For known calls, ordinary text can start with the prefix.
// Unknown calls have no declared ID fields, so look anywhere in any string.
export function hasPrivateMutationId(args: unknown, unknownMutator = false) {
	const pending = [{ value: args, id: false, viewRef: false }];
	for (let entry = pending.pop(); entry; entry = pending.pop()) {
		const { value, id, viewRef } = entry;
		if (typeof value === "string") {
			if (
				(id && isPrivateId(value)) ||
				(viewRef && isPrivateViewRef(value)) ||
				(unknownMutator && value.includes(PRIVATE_ID_PREFIX))
			)
				return true;
		} else if (Array.isArray(value)) {
			for (const item of value) pending.push({ value: item, id, viewRef });
		} else if (value !== null && typeof value === "object") {
			const fields = value as Record<string, unknown>;
			for (const [key, child] of Object.entries(fields)) {
				if (unknownMutator && key.includes(PRIVATE_ID_PREFIX)) return true;
				// Keymap is a user-defined string map with no content references.
				if (key === "keymap" && !id && !unknownMutator) continue;
				pending.push({
					value: child,
					id:
						id ||
						/^(id|ids)$|(?:Id|Ids|_id|_ids)$/.test(key) ||
						(key === "value" &&
							typeof fields.field === "string" &&
							Object.hasOwn(FILTER_VALUE_IS_ID, fields.field) &&
							FILTER_VALUE_IS_ID[fields.field as FilterField]) ||
						(key === "selected" && Object.hasOwn(fields, "documents")),
					viewRef: viewRef || key === "homeViewRef" || key === "pinnedViews",
				});
			}
		}
	}
	return false;
}

export function rejectPrivateMutationId(args: unknown, unknownMutator = false) {
	if (hasPrivateMutationId(args, unknownMutator))
		throw new MutatorError("denied", "access denied: reserved ID");
}
