import { afterEach, expect, test, vi } from "vitest";
import {
	ConnectionRequiredError,
	connectionRetry,
	fetchWithConnectionCheck,
	isConnectionFailure,
} from "./connection-required.ts";
import { browserZeroRuntime } from "./zero-runtime.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const operations = [
	[
		"session transport",
		() => fetchWithConnectionCheck("/api/auth/get-session"),
	],
	["bootstrap", () => browserZeroRuntime.bootstrap()],
	["config", () => browserZeroRuntime.fetchConfig()],
	["token", () => browserZeroRuntime.getAuth("user")],
] as const;

test.each(
	operations,
)("%s requires a connection only for transport failure", async (_name, run) => {
	const fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
	vi.stubGlobal("fetch", fetch);
	vi.stubGlobal("navigator", { onLine: true });
	await expect(run()).rejects.toBeInstanceOf(ConnectionRequiredError);
	for (const status of [401, 403, 500, 503]) {
		// An offline event after the response must not rewrite HTTP semantics.
		vi.stubGlobal("navigator", { onLine: false });
		const response = new Response(null, { status });
		fetch.mockResolvedValue(response);
		try {
			await run();
		} catch (error) {
			expect(isConnectionFailure(error)).toBe(false);
		}
	}
});

test.each(
	operations.slice(2),
)("%s requires a connection when its answer breaks off, not when it is invalid", async (_name, run) => {
	const body = new ReadableStream({
		start: (controller) => controller.error(new TypeError("network error")),
	});
	const fetch = vi.fn().mockResolvedValue(new Response(body));
	vi.stubGlobal("fetch", fetch);
	await expect(run()).rejects.toBeInstanceOf(ConnectionRequiredError);
	fetch.mockResolvedValue(new Response("<html>"));
	await expect(run()).rejects.toBeInstanceOf(SyntaxError);
});

test("session decisions preserve HTTP errors and response parsing errors even when offline", () => {
	vi.stubGlobal("navigator", { onLine: false });
	for (const status of [401, 403, 500, 503])
		expect(isConnectionFailure({ status, message: "refused" })).toBe(false);
	expect(isConnectionFailure(new SyntaxError("bad response"))).toBe(false);
	expect(isConnectionFailure(new TypeError("bad response"))).toBe(false);
	expect(isConnectionFailure(null)).toBe(false);
	expect(isConnectionFailure({ status: 0 })).toBe(true);
	expect(isConnectionFailure(new ConnectionRequiredError())).toBe(true);
});

test("session checks work without AbortSignal.any or AbortSignal.timeout", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("AbortSignal", { any: undefined, timeout: undefined });
	const caller = new AbortController();
	const remove = vi.spyOn(caller.signal, "removeEventListener");
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(Response.json({ user: "signed in" })),
	);

	const response = await fetchWithConnectionCheck("/api/auth/get-session", {
		signal: caller.signal,
	});
	expect(await response.json()).toEqual({ user: "signed in" });
	expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	"headers",
	"body",
] as const)("a session deadline while waiting for %s counts as a lost connection", async (phase) => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", (_input: RequestInfo | URL, init: RequestInit) => {
		const error = new DOMException("Aborted", "AbortError");
		if (phase === "headers") {
			return new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(error));
			});
		}
		return Promise.resolve(
			new Response(
				new ReadableStream({
					start(controller) {
						init.signal?.addEventListener("abort", () =>
							controller.error(error),
						);
					},
				}),
			),
		);
	});

	const pending = fetchWithConnectionCheck("/api/auth/get-session");
	const failure = expect(pending).rejects.toBeInstanceOf(
		ConnectionRequiredError,
	);
	await vi.advanceTimersByTimeAsync(15_000);
	await failure;
	expect(vi.getTimerCount()).toBe(0);
});

test("aborting the caller stays an abort and cancels the session timer", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", (_input: RequestInfo | URL, init: RequestInit) =>
		Promise.resolve(
			new Response(
				new ReadableStream({
					start(controller) {
						init.signal?.addEventListener("abort", () =>
							controller.error(init.signal?.reason),
						);
					},
				}),
			),
		),
	);
	const caller = new AbortController();
	const reason = new DOMException("Superseded", "AbortError");
	const remove = vi.spyOn(caller.signal, "removeEventListener");
	const pending = fetchWithConnectionCheck("/api/auth/get-session", {
		signal: caller.signal,
	});
	const failure = expect(pending).rejects.toBe(reason);
	await vi.advanceTimersByTimeAsync(1);
	caller.abort(reason);
	await failure;
	expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
	expect(vi.getTimerCount()).toBe(0);
});

test("retries online and manually, coalesces pending attempts, caps backoff and stops on disposal", async () => {
	vi.useFakeTimers();
	const signals = new EventTarget();
	const attempt = vi.fn(async () => {});
	const owner = connectionRetry(attempt, signals);
	let count = 0;
	for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
		await vi.advanceTimersByTimeAsync(delay - 1);
		expect(attempt).toHaveBeenCalledTimes(count);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempt).toHaveBeenCalledTimes(++count);
	}
	let release!: () => void;
	attempt.mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	signals.dispatchEvent(new Event("online"));
	signals.dispatchEvent(new Event("online"));
	await owner.retry();
	expect(attempt).toHaveBeenCalledTimes(++count);
	owner.stop();
	release();
	await vi.advanceTimersByTimeAsync(120_000);
	signals.dispatchEvent(new Event("online"));
	await owner.retry();
	expect(attempt).toHaveBeenCalledTimes(count);
	expect(vi.getTimerCount()).toBe(0);
});
