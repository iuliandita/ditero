import {
	type RefusedEdit,
	refusedEditListSchema,
} from "../../domain/refused-edit.ts";

const ENDPOINT = "/api/refused-edits";
const TIMEOUT_MS = 15_000;
// A page that comes back into view asks again only after this long.
const FRESH_MS = 10_000;
// A failed load is repeated this often, then waits for the next reason to load.
const RETRY_MS = [5_000, 30_000, 120_000];

export type RefusedEditSource = {
	// Null when the list is still the one `known` names.
	load(
		known: string | null,
	): Promise<{ version: string | null; edits: RefusedEdit[] } | null>;
	dismiss(id: string): Promise<void>;
};

export function browserRefusedEdits(userID: string): RefusedEditSource {
	return {
		async load(known) {
			const response = await fetch(ENDPOINT, {
				credentials: "same-origin",
				cache: "no-store",
				headers: known ? { "if-none-match": known } : {},
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (known && response.status === 304) return null;
			if (!response.ok)
				throw new Error(`refused edits: load failed: ${response.status}`);
			const list = refusedEditListSchema.parse(await response.json());
			// Another tab can have signed in to a different account.
			if (list.owner !== userID)
				throw new Error("refused edits: the session changed accounts");
			return { version: response.headers.get("etag"), edits: list.edits };
		},
		async dismiss(id) {
			const response = await fetch(`${ENDPOINT}/dismiss`, {
				method: "POST",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id }),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (!response.ok)
				throw new Error(`refused edits: dismiss failed: ${response.status}`);
		},
	};
}

export type RefusedEditsSnapshot = {
	// Null until a load has succeeded: not known is not the same as none.
	edits: readonly RefusedEdit[] | null;
	failed: boolean;
};

export const NO_REFUSED_EDITS: RefusedEditsSnapshot = {
	edits: null,
	failed: false,
};

export function createRefusedEdits(source: RefusedEditSource) {
	let snapshot = NO_REFUSED_EDITS;
	let version: string | null = null;
	let running: Promise<void> | undefined;
	let again = false;
	let stopped = false;
	let loadedAt = Number.NEGATIVE_INFINITY;
	let failures = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const dismissed = new Set<string>();
	const listeners = new Set<() => void>();

	function publish(next: RefusedEditsSnapshot) {
		if (stopped) return;
		snapshot = next;
		for (const listener of listeners) listener();
	}

	async function run() {
		clearTimeout(retry);
		do {
			again = false;
			try {
				const loaded = await source.load(version);
				if (loaded) version = loaded.version;
				loadedAt = Date.now();
				failures = 0;
				publish({
					// A dismissal can finish while an older list is on its way.
					edits: (loaded?.edits ?? snapshot.edits ?? []).filter(
						(edit) => !dismissed.has(edit.id),
					),
					failed: false,
				});
			} catch (error) {
				console.error("Loading refused edits failed", error);
				publish({ ...snapshot, failed: true });
				const delay = RETRY_MS[failures++];
				if (delay !== undefined && !stopped)
					retry = setTimeout(() => void load(), delay);
			}
		} while (again && !stopped);
		running = undefined;
	}

	// Resolves once a load that started after this call has finished.
	function load(): Promise<void> {
		if (stopped) return Promise.resolve();
		if (running) again = true;
		else running = run();
		return running;
	}

	return {
		load,
		loadIfStale() {
			if (Date.now() - loadedAt >= FRESH_MS) void load();
		},
		async dismiss(id: string) {
			await source.dismiss(id);
			dismissed.add(id);
			publish({
				...snapshot,
				edits: snapshot.edits?.filter((edit) => edit.id !== id) ?? null,
			});
		},
		stop() {
			stopped = true;
			clearTimeout(retry);
			listeners.clear();
		},
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSnapshot: () => snapshot,
	};
}

export type RefusedEdits = ReturnType<typeof createRefusedEdits>;
