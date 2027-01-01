import { m } from "../../paraglide/messages.js";
import {
	type MutationFailure,
	type MutationOutcome,
	mutationResultFailure,
	onMutationFailure,
} from "./mutation-outcome.ts";
import { mutationErrorMessage } from "./mutator-messages.ts";

// A client-side "zero" failure means the change never applied: say so plainly
// rather than the generic failure, which reads as a refusal.
export function mutationFailureMessage(
	failure: MutationFailure,
	fallback: () => string,
): string {
	return failure.kind === "zero"
		? m.mutation_offline_not_saved()
		: mutationErrorMessage(failure.message, fallback);
}

export type { MutationFailure } from "./mutation-outcome.ts";
export { mutationResultFailure } from "./mutation-outcome.ts";

// Report client and server app errors once. The result tells a composer
// whether its optimistic write applied before it closes or clears the draft.
export async function runMutation(
	mutation: MutationOutcome,
	onError: (message: string) => void,
	fallback = m.mutation_failed,
): Promise<boolean> {
	onMutationFailure(mutation, (failure) =>
		onError(mutationFailureMessage(failure, fallback)),
	);
	return mutationResultFailure(await mutation.client) === null;
}
