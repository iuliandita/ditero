import { afterEach, describe, expect, it, vi } from "vitest";
import {
	hadPrivateFiles,
	isPublicNavigation,
	keepPrivateFiles,
	navigationResponse,
} from "../service-worker.ts";
import {
	activatePwaUpdate,
	canRegisterPwa,
	keepPrivateUiOffline,
} from "./pwa.ts";

describe("public PWA shell", () => {
	it("never substitutes cached HTML for API, consent, queries, or HTTP failures", async () => {
		const shell = vi.fn(async () => new Response("static shell"));
		for (const path of [
			"/api/auth/get-session",
			"/api/zero/query",
			"/native/authorize",
			"/accept",
			"/?token=private",
		]) {
			const request = new Request(`https://example.com${path}`);
			expect(isPublicNavigation(new URL(request.url))).toBe(false);
			await expect(
				navigationResponse(
					request,
					async () => {
						throw new Error("offline");
					},
					shell,
				),
			).rejects.toThrow("offline");
		}
		const response = new Response("unauthorized", { status: 401 });
		expect(
			await navigationResponse(
				new Request("https://example.com/"),
				async () => response,
				shell,
			),
		).toBe(response);
		expect(shell).not.toHaveBeenCalled();
		expect(
			await (
				await navigationResponse(
					new Request("https://example.com/"),
					async () => {
						throw new Error("offline");
					},
					shell,
				)
			).text(),
		).toBe("static shell");
	});
	it("allows production self-hosted browser origins while refusing native and development registration", () => {
		for (const hostname of [
			"localhost",
			"127.0.0.1",
			"[::1]",
			"example.com",
			"192.0.2.1",
		]) {
			expect(
				canRegisterPwa({ protocol: "https:", hostname }, false, true),
			).toBe(true);
			expect(canRegisterPwa({ protocol: "https:", hostname }, true, true)).toBe(
				false,
			);
		}
		for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
			expect(canRegisterPwa({ protocol: "http:", hostname }, false, true)).toBe(
				true,
			);
			expect(canRegisterPwa({ protocol: "http:", hostname }, true, true)).toBe(
				false,
			);
			for (const protocol of ["http:", "https:"])
				expect(canRegisterPwa({ protocol, hostname }, false, false)).toBe(
					false,
				);
		}
		for (const hostname of [
			"example.com",
			"192.0.2.1",
			"app.localhost",
			"tauri.localhost",
		])
			expect(canRegisterPwa({ protocol: "http:", hostname }, false, true)).toBe(
				false,
			);
		expect(
			canRegisterPwa(
				{ protocol: "tauri:", hostname: "localhost" },
				false,
				true,
			),
		).toBe(false);
	});
	it("waits for durable retirement and does not activate after storage failure", async () => {
		const postMessage = vi.fn();
		const events = Object.assign(new EventTarget(), {
			controller: null as ServiceWorker | null,
		});
		const reload = vi.fn();
		await expect(
			activatePwaUpdate(
				{ postMessage, state: "installed" },
				async () => {
					throw new Error("disk full");
				},
				events,
				reload,
			),
		).rejects.toThrow("disk full");
		expect(postMessage).not.toHaveBeenCalled();
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const update = activatePwaUpdate(
			{ postMessage, state: "installed" },
			() => pending,
			events,
			reload,
		);
		expect(postMessage).not.toHaveBeenCalled();
		finish();
		await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
		expect(reload).not.toHaveBeenCalled();
		events.dispatchEvent(new Event("controllerchange"));
		await update;
		expect(reload).toHaveBeenCalledOnce();
	});
	it("remembers concurrent activation but reloads only after deferred retirement", async () => {
		const events = Object.assign(new EventTarget(), {
			controller: null as ServiceWorker | null,
		});
		const removed = vi.spyOn(events, "removeEventListener");
		const postMessage = vi.fn();
		const reload = vi.fn();
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const update = activatePwaUpdate(
			{ postMessage, state: "installed" },
			() => pending,
			events,
			reload,
		);
		events.dispatchEvent(new Event("controllerchange"));
		expect(reload).not.toHaveBeenCalled();
		finish();
		await update;
		expect(reload).toHaveBeenCalledOnce();
		expect(postMessage).not.toHaveBeenCalled();
		expect(removed).toHaveBeenCalledWith(
			"controllerchange",
			expect.any(Function),
		);
	});
	it("reloads an already-active notice after retirement without waiting for another activation", async () => {
		const events = Object.assign(new EventTarget(), {
			controller: null as ServiceWorker | null,
		});
		const postMessage = vi.fn();
		const reload = vi.fn();
		const retire = vi.fn(async () => {
			expect(reload).not.toHaveBeenCalled();
		});
		await activatePwaUpdate(
			{ postMessage, state: "activated" },
			retire,
			events,
			reload,
		);
		expect(retire).toHaveBeenCalledOnce();
		expect(reload).toHaveBeenCalledOnce();
		expect(postMessage).not.toHaveBeenCalled();
	});
	it("removes activation observers and refuses reload when concurrent retirement fails", async () => {
		const events = Object.assign(new EventTarget(), {
			controller: null as ServiceWorker | null,
		});
		const removed = vi.spyOn(events, "removeEventListener");
		const postMessage = vi.fn();
		const reload = vi.fn();
		await expect(
			activatePwaUpdate(
				{ postMessage, state: "activated" },
				async () => {
					events.dispatchEvent(new Event("controllerchange"));
					throw new Error("disk full");
				},
				events,
				reload,
			),
		).rejects.toThrow("disk full");
		expect(reload).not.toHaveBeenCalled();
		expect(postMessage).not.toHaveBeenCalled();
		expect(removed).toHaveBeenCalledWith(
			"controllerchange",
			expect.any(Function),
		);
	});
});

it("asks about drafts before a PWA update retires the client", async () => {
	const events = Object.assign(new EventTarget(), {
		controller: null as ServiceWorker | null,
	});
	const retire = vi.fn(async () => {});
	const postMessage = vi.fn();
	const reload = vi.fn();
	const worker = { postMessage, state: "activated" } as const;
	await activatePwaUpdate(worker, retire, events, reload, async () => null);
	expect(retire).not.toHaveBeenCalled();
	expect(postMessage).not.toHaveBeenCalled();
	expect(reload).not.toHaveBeenCalled();

	const confirm = vi.fn(async () => (navigate: () => void) => navigate());
	await activatePwaUpdate(worker, retire, events, reload, confirm);
	expect(confirm).toHaveBeenCalledBefore(retire);
	expect(retire).toHaveBeenCalledBefore(reload);
});

describe("the private part of the app offline", () => {
	afterEach(() => vi.unstubAllGlobals());

	function browserCaches(initial: Record<string, string[]>) {
		const stores = new Map(
			Object.entries(initial).map(([name, paths]) => [name, new Set(paths)]),
		);
		vi.stubGlobal("caches", {
			keys: async () => [...stores.keys()],
			delete: async (name: string) => stores.delete(name),
			open: async (name: string) => {
				const paths = stores.get(name) ?? new Set<string>();
				stores.set(name, paths);
				return {
					keys: async () =>
						[...paths].map((path) => ({ url: `https://example.com${path}` })),
					match: async (path: string) =>
						paths.has(path) ? new Response() : undefined,
					put: async (path: string) => void paths.add(path),
				};
			},
		});
		const fetched = vi.fn(async () => new Response("code"));
		vi.stubGlobal("fetch", fetched);
		return { stores, fetched };
	}
	const chunk = "/assets/private-ui-abcdefgh.js";

	it("is kept once, and not at all if the server answers with a page", async () => {
		const { stores, fetched } = browserCaches({});
		await keepPrivateFiles("shell", [chunk]);
		await keepPrivateFiles("shell", [chunk]);
		expect(fetched).toHaveBeenCalledOnce();
		expect([...(stores.get("shell") ?? [])]).toEqual([chunk]);

		fetched.mockResolvedValueOnce(
			new Response("", { headers: { "content-type": "text/html" } }),
		);
		const next = "/assets/private-ui-ijklmnop.js";
		await expect(keepPrivateFiles("shell", [next])).rejects.toThrow();
		expect([...(stores.get("shell") ?? [])]).toEqual([chunk]);
	});

	it("is recognized in an earlier version, whatever its hash", async () => {
		browserCaches({ "ditero-public-shell-1": ["/assets/index-abcdefgh.js"] });
		expect(await hadPrivateFiles()).toBe(false);
		browserCaches({ "ditero-public-shell-1": [chunk] });
		expect(await hadPrivateFiles()).toBe(true);
		browserCaches({ "another-app": [chunk] });
		expect(await hadPrivateFiles()).toBe(false);
	});

	async function install(files: string[], privateFiles: string[]) {
		const handlers = new Map<string, (event: object) => void>();
		vi.stubGlobal("skipWaiting", () => {});
		vi.stubGlobal(
			"addEventListener",
			(type: string, handler: (event: object) => void) =>
				handlers.set(type, handler),
		);
		vi.stubGlobal("__PWA_FILES__", files);
		vi.stubGlobal("__PWA_PRIVATE_FILES__", privateFiles);
		vi.stubGlobal("__PWA_VERSION__", "2");
		vi.resetModules();
		await import("../service-worker.ts");
		let done: unknown;
		handlers.get("install")?.({
			waitUntil: (work: unknown) => {
				done = work;
			},
		});
		await done;
	}
	const shell = "/assets/index-abcdefgh.js";
	const nextChunk = "/assets/private-ui-ijklmnop.js";

	it("is carried over by an update, only where it was kept", async () => {
		const { stores } = browserCaches({ "ditero-public-shell-1": [chunk] });
		await install([shell], [nextChunk]);
		expect([...(stores.get("ditero-public-shell-2") ?? [])]).toEqual([
			shell,
			nextChunk,
		]);

		const without = browserCaches({ "ditero-public-shell-1": [shell] });
		await install([shell], [nextChunk]);
		expect([...(without.stores.get("ditero-public-shell-2") ?? [])]).toEqual([
			shell,
		]);
	});

	it("stops an update that cannot bring it along, and keeps the old version", async () => {
		const { stores, fetched } = browserCaches({
			"ditero-public-shell-1": [chunk],
		});
		fetched
			.mockResolvedValueOnce(new Response("code"))
			.mockRejectedValueOnce(new TypeError("offline"));
		await expect(install([shell], [nextChunk])).rejects.toThrow("offline");
		expect([...stores].map(([name, paths]) => [name, [...paths]])).toEqual([
			["ditero-public-shell-1", [chunk]],
		]);
	});

	it("is asked for through the worker, where there is one", async () => {
		const postMessage = vi.fn();
		vi.stubGlobal("navigator", {});
		keepPrivateUiOffline();
		vi.stubGlobal("navigator", {
			serviceWorker: { ready: Promise.resolve({ active: { postMessage } }) },
		});
		keepPrivateUiOffline();
		await vi.waitFor(() =>
			expect(postMessage).toHaveBeenCalledExactlyOnceWith({
				type: "KEEP_PRIVATE_UI",
			}),
		);
	});
});
