import { m } from "../../../paraglide/messages.js";
import type { PrivateTextState } from "../../lib/e2e/private-text.ts";

type Problem = Exclude<
	PrivateTextState["status"],
	"ready" | "loading" | "locked" | "absent"
>;

const PROBLEMS: Record<Problem, () => string> = {
	"missing-key": m.private_text_missing_key,
	"key-unavailable": m.private_text_key_unavailable,
	"key-unverified": m.private_text_key_unverified,
	unsupported: m.private_text_unsupported,
	malformed: m.private_text_malformed,
	"failed-authentication": m.private_text_not_verified,
};

// Why a field cannot be read. Never an empty field.
export const privateTextProblem = (status: Problem): string =>
	PROBLEMS[status]();
