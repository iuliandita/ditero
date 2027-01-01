import { privateWorkspacePolicy } from "../config/private-workspaces.ts";
import { MutatorError } from "../domain/mutator-error.ts";

// Registered names that only a browser session may call. A private query or
// mutator missing here would be open to native clients.
export const PRIVATE_QUERIES: ReadonlySet<string> = new Set([
	"privateWorkspaces.mine",
	"privateMemberships.mine",
	"privateLists.mine",
	"privateTasks.mine",
	"privateHabitLogs.mine",
	"privateKarmaEvents.mine",
	"privateTaskCompletionEvents.latest",
	"privateTaskCompletionEvents.page",
]);
export const PRIVATE_MUTATORS: ReadonlySet<string> = new Set();

// `registered` is the resolved function's own name. Zero also resolves
// "group|name" to the query "group.name", so the submitted name can differ.
export function assertPrivateCall(
	privateNames: ReadonlySet<string>,
	registered: string,
	submitted: string,
	kind: "browser" | "native",
): void {
	if (!privateNames.has(registered)) return;
	if (
		submitted !== registered ||
		kind !== "browser" ||
		!privateWorkspacePolicy().open
	)
		throw new MutatorError("denied", "access denied");
}
