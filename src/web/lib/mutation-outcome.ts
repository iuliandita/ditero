// Zero never rejects a mutation promise: its mutator proxy resolves `.client`
// and `.server` with `{ type: "error", error: { type, message } }`. Zero 1.11's
// `error.type` separates the two causes that matter here:
// - "app": a mutator threw (client run) or the server refused the write;
// - "zero": Zero's own state. On `.client` that is the client being
//   disconnected, errored or closed, so the edit was NOT applied locally; on
//   `.server` it also covers a connection drop settling every outstanding
//   mutation while the write stays queued and lands on reconnect.
export type MutationFailure = { kind: "app" | "zero"; message: string };

export function mutationResultFailure(result: unknown): MutationFailure | null {
	if (typeof result !== "object" || result === null) return null;
	const r = result as {
		type?: unknown;
		error?: { type?: unknown; message?: unknown };
	};
	if (r.type !== "error") return null;
	return {
		kind: r.error?.type === "zero" ? "zero" : "app",
		message: typeof r.error?.message === "string" ? r.error.message : "",
	};
}

// Surfaces that confirm a write the moment it is made (the completion and
// move snackbars) use this to take the confirmation back when it did not hold.
// Fires at most once.
// - `.client` failing at all means the optimistic write never applied (a
//   mutator threw, or Zero was offline/closed).
// - `.server` counts only an application refusal. A connection drop settles
//   every outstanding `.server` with a "zero" error while the write stays
//   queued and succeeds on reconnect; that is not a failure to report.
export type MutationOutcome = {
	client: Promise<unknown>;
	server?: Promise<unknown>;
};

export function onMutationFailure(
	mutation: MutationOutcome,
	onFail: (failure: MutationFailure) => void,
): void {
	let failed = false;
	const fail = (failure: MutationFailure) => {
		if (failed) return;
		failed = true;
		onFail(failure);
	};
	void mutation.client.then((result) => {
		const failure = mutationResultFailure(result);
		if (failure) fail(failure);
	});
	void mutation.server?.then((result) => {
		const failure = mutationResultFailure(result);
		if (failure?.kind === "app") fail(failure);
	});
}
