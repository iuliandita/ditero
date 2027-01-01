import type { z } from "zod";
import { CONTENT_LIMITS } from "./content-limits.ts";
import { ContentLimitError } from "./mutator-error.ts";

function inputLimit(
	issues: readonly z.core.$ZodIssue[],
	parentReason?: string,
): ContentLimitError | undefined {
	for (const issue of issues) {
		const reason =
			issue.path[0] === "panels" ? "invalid dashboard panels" : parentReason;
		// In a union, a badly shaped value can fail other options before it
		// reaches the option with the applicable string or array limit.
		if (issue.code === "invalid_union") {
			for (const branch of issue.errors) {
				const limit = inputLimit(branch, reason);
				if (limit) return limit;
			}
		}
		if (issue.code === "invalid_key" || issue.code === "invalid_element") {
			const limit = inputLimit(issue.issues, reason);
			if (limit) return limit;
		}
		if (issue.code !== "too_big") continue;
		if (issue.origin === "string")
			return new ContentLimitError("characters", Number(issue.maximum), reason);
		if (issue.origin === "array" || issue.origin === "record")
			return new ContentLimitError("items", Number(issue.maximum), reason);
	}
}

export function parseMutatorInput<Output>(
	schema: z.ZodType<Output>,
	input: unknown,
): Output {
	// Cap the combination of bounded fields too, especially template and
	// dashboard snapshots. Use the same JSON encoding as the push payload.
	const json = JSON.stringify(input);
	const limitBytes = CONTENT_LIMITS.mutationBytes;
	if (
		json &&
		(json.length > limitBytes ||
			new TextEncoder().encode(json).byteLength > limitBytes)
	)
		throw new ContentLimitError("bytes", limitBytes);

	const result = schema.safeParse(input);
	if (result.success) return result.data;
	const limit = inputLimit(result.error.issues);
	if (limit) throw limit;
	const reason =
		result.error.issues[0]?.path[0] === "panels"
			? "invalid dashboard panels"
			: "invalid mutation arguments";
	throw new Error(
		`${reason}: ${result.error.issues.map((issue) => issue.message).join(", ")}`,
	);
}
