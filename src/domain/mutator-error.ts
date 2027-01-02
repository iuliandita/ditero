// A mutator rejection the client can classify. The code rides in the message,
// not on the instance: a server-side rejection reaches the client as a plain
// string over the Zero push response, so a subclass field would survive only
// the optimistic path. The human prefix is kept verbatim so server logs and the
// integration suite's message regexes still read.

export const MUTATOR_ERROR_CODES = [
	"denied",
	"content_limit",
	"comment_parent_missing",
	"label_name_taken",
	"workspace_last_owner",
	"workspace_personal_leave",
	"guardian_has_managed_members",
	"habit_date_invalid",
	"habit_list_required",
	"role_confirmation_required",
] as const;

export type MutatorErrorCode = (typeof MUTATOR_ERROR_CODES)[number];

export class MutatorError extends Error {
	constructor(
		readonly code: MutatorErrorCode,
		reason: string,
		relatedNames?: string[],
	) {
		super(
			`${reason}${relatedNames ? ` [names:${JSON.stringify(relatedNames)}]` : ""} [code:${code}]`,
		);
		this.name = "MutatorError";
	}
}

const CODE_RE = /\[code:([a-z_]+)\]$/;

/** The code carried by a rejection, from either the local throw or the wire. */
export function mutatorErrorCode(e: unknown): MutatorErrorCode | null {
	const message =
		e instanceof Error ? e.message : typeof e === "string" ? e : "";
	const code = message.match(CODE_RE)?.[1];
	return code && (MUTATOR_ERROR_CODES as readonly string[]).includes(code)
		? (code as MutatorErrorCode)
		: null;
}

export function mutatorErrorNames(e: unknown): string[] {
	const message =
		e instanceof Error ? e.message : typeof e === "string" ? e : "";
	const encoded = message.match(
		/\[names:(.*)\] \[code:guardian_has_managed_members\]$/,
	)?.[1];
	if (!encoded) return [];
	try {
		const names: unknown = JSON.parse(encoded);
		return Array.isArray(names) &&
			names.every((name) => typeof name === "string")
			? names
			: [];
	} catch {
		return [];
	}
}

export type ContentLimitUnit = "characters" | "items" | "bytes";

export class ContentLimitError extends MutatorError {
	constructor(
		readonly unit: ContentLimitUnit,
		readonly limit: number,
		reason = "input too large",
	) {
		super("content_limit", `${reason} [limit:${unit}:${limit}]`);
	}
}

export function mutatorContentLimit(
	error: unknown,
): { unit: ContentLimitUnit; limit: number } | null {
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	const match =
		/\[limit:(characters|items|bytes):([0-9]+)\] \[code:content_limit\]$/.exec(
			message,
		);
	if (!match) return null;
	const limit = Number(match[2]);
	return Number.isSafeInteger(limit)
		? { unit: match[1] as ContentLimitUnit, limit }
		: null;
}
