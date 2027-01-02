import { privateWorkspacePolicy } from "../config/private-workspaces.ts";
import { MutatorError } from "../domain/mutator-error.ts";
import { ConcurrentChangeError } from "../zero/concurrent-change.ts";
import { PrivateWriteError } from "../zero/private-authority.ts";
import {
	databaseFailure,
	isTransientDatabaseError,
} from "./retry-mutations.ts";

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
export const PRIVATE_MUTATORS: ReadonlySet<string> = new Set([
	"privateList.create",
	"privateList.update",
	"privateList.delete",
	"privateTask.create",
	"privateTask.update",
	"privateTask.move",
	"privateTask.delete",
	"privateTask.complete",
	"privateTask.skipOccurrence",
	"privateHabit.log",
	"privateHabit.unlog",
]);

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

export async function executePrivateMutation(
	mutator: string,
	argCount: number,
	execute: () => Promise<void>,
): Promise<void> {
	if (argCount !== 1) throw new PrivateWriteError("input");
	try {
		await execute();
	} catch (error) {
		if (error instanceof PrivateWriteError || error instanceof MutatorError)
			throw error;
		// PostgreSQL errors can contain submitted values. Preserve retry behavior
		// without passing their messages, details or causes to Zero.
		console.warn("private write failed", {
			mutator,
			...databaseFailure(error),
		});
		if (isTransientDatabaseError(error))
			throw new ConcurrentChangeError("private write needs retry");
		throw new Error("private write failed");
	}
}
