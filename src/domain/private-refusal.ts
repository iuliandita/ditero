// A private mutator refused the edit on purpose, so sending it again cannot
// help. Zero passes on only the message and the `details` of a thrown error.
export function markRefused<E extends Error>(error: E): E {
	return Object.assign(error, { details: { refused: true } });
}

// `result` is what a mutation's `client` promise gave.
export function isRefusal(result: unknown): boolean {
	const { error } = (result ?? {}) as {
		error?: { type?: unknown; details?: { refused?: unknown } | null };
	};
	return error?.type === "app" && error.details?.refused === true;
}
