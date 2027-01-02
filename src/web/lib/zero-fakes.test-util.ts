import { randomUUID } from "node:crypto";
import { vi } from "vitest";

type LockOptions = { mode?: "shared" | "exclusive"; signal?: AbortSignal };

// The Web Locks queue, which older Node versions do not have.
export function createLocks() {
	const queues = new Map<string, { shared: boolean; start?: () => void }[]>();
	const advance = (name: string) => {
		const queue = queues.get(name) ?? [];
		for (const [index, entry] of queue.entries()) {
			if (index > 0 && !(entry.shared && queue[0].shared)) return;
			entry.start?.();
			entry.start = undefined;
		}
	};
	return {
		async query() {
			const held = [...queues].flatMap(([name, queue]) =>
				queue.map(({ shared }) => ({
					name,
					mode: shared ? "shared" : "exclusive",
				})),
			);
			return { held };
		},
		async request<T>(
			name: string,
			options: LockOptions,
			work: () => T | Promise<T>,
		): Promise<T> {
			const queue = queues.get(name) ?? [];
			queues.set(name, queue);
			const entry: (typeof queue)[number] = {
				shared: options.mode === "shared",
			};
			queue.push(entry);
			const leave = () => {
				queue.splice(queue.indexOf(entry), 1);
				advance(name);
			};
			await new Promise<void>((resolve, reject) => {
				entry.start = resolve;
				options.signal?.addEventListener("abort", () => {
					if (!entry.start) return;
					leave();
					reject(options.signal?.reason);
				});
				advance(name);
			});
			try {
				return await work();
			} finally {
				leave();
			}
		},
	};
}

type Row = [tableName: string, value: object];

export const privateWorkspaceRows = (userID: string, id: string): Row[] => [
	["workspace", { id, owner_id: userID, kind: "shared", name: "sealed" }],
	["membership", { id, workspace_id: id, user_id: userID, role: "owner" }],
];

// A server that sends these rows and never confirms an edit.
export function serveRows(rows: Row[]) {
	const pushed: string[] = [];
	const sockets: EventTarget[] = [];
	vi.stubGlobal(
		"WebSocket",
		class extends EventTarget {
			readyState = 1;
			constructor(readonly url: string) {
				super();
				sockets.push(this);
				setTimeout(() => this.#say(["connected", { wsid: "w" }]));
			}
			#say(message: unknown) {
				const data = JSON.stringify(message);
				this.dispatchEvent(Object.assign(new Event("message"), { data }));
			}
			send(data: string) {
				const [type, body] = JSON.parse(data);
				if (type === "push")
					pushed.push(
						...body.mutations.map(({ name }: { name: string }) => name),
					);
				const hashes = (body.desiredQueriesPatch ?? []).flatMap(
					({ op, hash }: { op: string; hash: string }) =>
						op === "put" ? [{ op, hash }] : [],
				);
				if (hashes.length === 0) return;
				const pokeID = randomUUID();
				this.#say(["pokeStart", { pokeID, baseCookie: null }]);
				this.#say([
					"pokePart",
					{
						pokeID,
						gotQueriesPatch: hashes,
						rowsPatch: rows.map(([tableName, value]) => ({
							op: "put",
							tableName,
							value,
						})),
					},
				]);
				this.#say(["pokeEnd", { pokeID, cookie: "00" }]);
			}
			close() {}
		},
	);
	return { pushed, sockets };
}
