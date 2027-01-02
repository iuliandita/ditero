export class ConnectionRequiredError extends Error {}

const SESSION_CHECK_TIMEOUT_MS = 15_000;

async function fetchSession(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const controller = new AbortController();
	const caller =
		init?.signal ?? (input instanceof Request ? input.signal : null);
	const forwardAbort = () => controller.abort(caller?.reason);
	if (caller?.aborted) forwardAbort();
	else caller?.addEventListener("abort", forwardAbort, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		if (controller.signal.aborted) return;
		timedOut = true;
		controller.abort();
	}, SESSION_CHECK_TIMEOUT_MS);
	try {
		const response = await fetch(input, { ...init, signal: controller.signal });
		// Better Auth reads the body after this function returns. Buffer the small
		// session response within the deadline while preserving its HTTP metadata.
		if (response.body) await response.clone().arrayBuffer();
		return response;
	} catch (error) {
		if (!timedOut && caller?.aborted) throw caller.reason ?? error;
		throw new ConnectionRequiredError("Server connection unavailable", {
			cause: error,
		});
	} finally {
		clearTimeout(timer);
		caller?.removeEventListener("abort", forwardAbort);
	}
}

export async function fetchWithConnectionCheck(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	try {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		if (new URL(url, "http://localhost").pathname === "/api/auth/get-session")
			return fetchSession(input, init);
		return await fetch(input, init);
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		throw new ConnectionRequiredError("Server connection unavailable", {
			cause: error,
		});
	}
}

// The connection can still break off inside the body. Invalid JSON is an answer.
export async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		if (error instanceof SyntaxError) throw error;
		throw new ConnectionRequiredError("Server connection unavailable", {
			cause: error,
		});
	}
}

export function isConnectionFailure(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if ("status" in error && typeof error.status === "number")
		return error.status === 0;
	return error instanceof ConnectionRequiredError;
}

export function connectionRetry(
	attempt: () => Promise<unknown>,
	signals: EventTarget,
) {
	let stopped = false;
	let pending = false;
	let failures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	function schedule() {
		if (stopped) return;
		timer = setTimeout(
			() => void retry(),
			Math.min(1000 * 2 ** Math.min(failures++, 5), 30_000),
		);
	}
	async function retry() {
		if (stopped || pending) return;
		clearTimeout(timer);
		pending = true;
		try {
			await attempt();
		} finally {
			pending = false;
			schedule();
		}
	}
	const online = () => void retry();
	signals.addEventListener("online", online);
	schedule();
	return {
		retry,
		stop() {
			stopped = true;
			clearTimeout(timer);
			signals.removeEventListener("online", online);
		},
	};
}
