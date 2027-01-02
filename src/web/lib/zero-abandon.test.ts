import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { createSchema, string, table, Zero } from "@rocicorp/zero";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const schema = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
	enableLegacyMutators: true,
});

const sockets = vi.fn();
beforeEach(() => {
	sockets.mockClear();
	vi.stubGlobal(
		"WebSocket",
		class {
			constructor(url: string) {
				sockets(url);
			}
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

// Holds every request to open a matching database until `release`.
function holdOpens(matches: (name: string) => boolean) {
	const held: (() => void)[] = [];
	const open = indexedDB.open.bind(indexedDB);
	const spy = vi
		.spyOn(indexedDB, "open")
		.mockImplementation((name, version) => {
			if (!matches(name)) return open(name, version);
			const request = {} as IDBOpenDBRequest;
			held.push(() => {
				const real = open(name, version);
				const forward = (type: "upgradeneeded" | "success" | "error") => {
					real.addEventListener(type, (event) => {
						Object.defineProperties(request, {
							result: { configurable: true, get: () => real.result },
							error: { configurable: true, get: () => real.error },
							transaction: { configurable: true, get: () => real.transaction },
						});
						request[`on${type}`]?.(event as IDBVersionChangeEvent);
					});
				};
				forward("upgradeneeded");
				forward("success");
				forward("error");
			});
			return request;
		});
	return {
		count: () => held.length,
		release() {
			spy.mockRestore();
			for (const go of held.splice(0)) go();
		},
	};
}

const openZero = (userID: string) =>
	// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
	new Zero<typeof schema>({
		userID,
		cacheURL: "http://127.0.0.1:9",
		schema,
		logSink: { log() {} },
	});

async function recordsIn(name: string): Promise<number> {
	const names = (await indexedDB.databases()).map((db) => db.name);
	if (!names.includes(name)) return 0;
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(name);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	const rows = db.transaction("chunks").objectStore("chunks").count();
	await new Promise((resolve) => {
		rows.onsuccess = resolve;
	});
	db.close();
	return rows.result;
}

const later = () => new Promise((resolve) => setTimeout(resolve, 300));

it.each([
	["the registry", () => true],
	["its own database", (name: string) => name.startsWith("rep:zero-")],
])("neither stores nor sends an abandoned client's edit when %s opens late", async (_, matches) => {
	const userID = randomUUID();
	const opens = holdOpens(matches);
	const zero = openZero(userID);
	expect(zero.storeState).toBe("opening");
	void zero.mutate.item.insert({ id: "a" });
	const closing = zero.close();
	await later();
	expect(opens.count()).toBeGreaterThan(0);
	zero.abandon();
	await closing;
	expect(zero.closed).toBe(true);
	await zero.close();

	opens.release();
	await later();
	expect(await recordsIn(zero.idbName)).toBe(0);
	expect(sockets).not.toHaveBeenCalled();
	expect(zero.storeState).not.toBe("open");

	// The next client of the account does not wait for the abandoned one.
	const next = openZero(userID);
	expect(next.idbName).toBe(zero.idbName);
	expect(await next.pendingMutations()).toBe(0);
	expect(next.storeState).toBe("open");
	await next.close();
});

it("drops what an open client has not stored yet", async () => {
	const userID = randomUUID();
	const zero = openZero(userID);
	expect(await zero.pendingMutations()).toBe(0);
	await zero.mutate.item.insert({ id: "a" });
	zero.abandon();
	zero.abandon();
	await zero.close();
	await later();
	const next = openZero(userID);
	expect(await next.pendingMutations()).toBe(0);
	await next.close();
});
