import { mustGetMutator } from "@rocicorp/zero";
import type { z } from "zod";
import {
	assertTextFits,
	deriveTextKey,
	SEALED_TEXT_PREFIX,
	type SealedTextField,
	sealText,
	type TextKey,
} from "../../domain/e2e/text.ts";
import { encodeBytes } from "../../domain/e2e/wire.ts";
import {
	type PRIVATE_TASK_TEXT_COLUMNS,
	type PrivateMutationName,
	parsePrivateEdit,
	type privateMutationInputs,
} from "../../domain/private-mutation-input.ts";
import { mutators } from "../../zero/mutators.ts";
import { mutationResultFailure } from "./mutation-outcome.ts";
import { mutationSucceeded } from "./pref-mutation.ts";

type TextColumn = (typeof PRIVATE_TASK_TEXT_COLUMNS)[number];
type PrivateInput<Name extends PrivateMutationName> = z.infer<
	(typeof privateMutationInputs)[Name]
>;

// `args` goes to the server as it is. `text` holds the readable values, which
// only ever leave this module sealed.
export type PrivateEdit<
	Name extends PrivateMutationName = PrivateMutationName,
> = {
	[N in Name]: {
		name: N;
		args: Omit<PrivateInput<N>, TextColumn | "keyVersion">;
		text?: Pick<PrivateInput<N>, TextColumn & keyof PrivateInput<N>>;
	};
}[Name];

// Read synchronously at admission, so a lock can never slip in between.
export type UnlockedKeys = {
	userId: string;
	// The workspace's active key, or undefined while locked.
	activeKey: (
		workspaceId: string,
	) => { keyVersion: number; wdk: Uint8Array } | undefined;
};

export type Mutation = { client: Promise<unknown>; server: Promise<unknown> };

export type PrivateEditRefusal =
	| "frozen"
	| "locked"
	| "wrong-account"
	| "invalid"
	| "too-long";

// The edit was never accepted: the caller still holds the only copy.
export class PrivateEditRefusedError extends Error {
	constructor(readonly reason: PrivateEditRefusal) {
		super(`private edit refused: ${reason}`);
		this.name = "PrivateEditRefusedError";
	}
}

// Accepted edits that did not reach Zero. They stay in memory.
export class PrivateEditsUnsavedError extends Error {
	constructor(readonly count: number) {
		super(`private edits not saved: ${count}`);
		this.name = "PrivateEditsUnsavedError";
	}
}

export type PrivateEditFailure = {
	workspaceId: string;
	id: string;
	// "uncertain": Zero may hold the edit already, so sending it again could
	// apply it twice. It can only be discarded.
	reason: "seal" | "local" | "uncertain";
};

// Safe to log: no text.
export type PrivateQueueSnapshot = {
	// Accepted, but not in Zero yet, so Zero and the sync status do not count them.
	pending: number;
	failed: PrivateEditFailure | null;
	frozen: boolean;
};

type Entry = {
	edit: PrivateEdit;
	keyVersion: number;
	key: Promise<TextKey> | undefined;
	// Kept once sealed, so a retry sends the same bytes.
	request?: unknown;
	promises: Mutation;
	resolve: (result: { client: unknown; server: unknown }) => void;
};

// A seal of the smallest size. Stands in for text that is not sealed yet, so
// every other argument can be checked before the edit is accepted.
const UNSEALED = encodeBytes(new Uint8Array(12 + 64 + 16));

const entriesOf = (text: PrivateEdit["text"]) =>
	Object.entries(text ?? {}) as [TextColumn, string | null | undefined][];

// "privateTask.update" seals into the "task" fields.
const fieldOf = (name: PrivateMutationName, column: TextColumn) =>
	`${name.slice("private".length, name.indexOf(".")).toLowerCase()}.${column}` as SealedTextField;

function assertValid(edit: PrivateEdit, keyVersion: number): void {
	const text = entriesOf(edit.text);
	const wire = {
		...edit.args,
		...Object.fromEntries(
			text.map(([column, value]) => [
				column,
				typeof value === "string"
					? `${SEALED_TEXT_PREFIX}${keyVersion}.${UNSEALED}`
					: value,
			]),
		),
		keyVersion,
	};
	// Readable text in `args` fails here because it is not sealed. Text given in
	// both places is refused too, since one of the two would be lost.
	if (
		text.some(([column]) => Object.hasOwn(edit.args, column)) ||
		!parsePrivateEdit(edit.name, wire)
	)
		throw new PrivateEditRefusedError("invalid");
	for (const [column, value] of text) {
		if (typeof value !== "string") continue;
		// UTF-8 has no lone surrogates: encoding would silently change the text.
		// The server cannot see a blank title, so this is the only check.
		if (/\p{Surrogate}/u.test(value) || (column === "title" && !value.trim()))
			throw new PrivateEditRefusedError("invalid");
		try {
			assertTextFits(value, fieldOf(edit.name, column));
		} catch {
			throw new PrivateEditRefusedError("too-long");
		}
	}
}

// The keyring wipes its copy on lock. An accepted edit must still be sealed
// after that, so it keeps its own key, which cannot be exported.
function captureTextKey(
	wdk: Uint8Array,
	workspaceId: string,
	keyVersion: number,
): Promise<TextKey> {
	const copy = wdk.slice();
	const key = deriveTextKey(copy, workspaceId, keyVersion).finally(() =>
		copy.fill(0),
	);
	key.catch(() => {}); // Reported when the edit is sealed.
	return key;
}

function openMutation(): Pick<Entry, "promises" | "resolve"> {
	let client!: (value: unknown) => void;
	let server!: (value: unknown) => void;
	return {
		promises: {
			client: new Promise((resolve) => {
				client = resolve;
			}),
			server: new Promise((resolve) => {
				server = resolve;
			}),
		},
		resolve(result) {
			client(result.client);
			server(result.server);
		},
	};
}

// Whether a mutation whose `.client` did not succeed certainly left nothing in
// Zero. Zero settles `.server` first when a mutation fails before it is stored.
// An open `.server` means something broke after that.
async function neverStored(
	clientResult: unknown,
	server: Promise<unknown>,
): Promise<boolean> {
	const client = mutationResultFailure(clientResult);
	if (!client) return false;
	const answer = mutationResultFailure(
		await Promise.race([
			server.catch(() => undefined),
			new Promise((resolve) => setTimeout(resolve, 0)),
		]),
	);
	// A lost connection also settles `.server`, as a "zero" failure.
	return answer !== null && (client.kind === "zero" || answer.kind === "app");
}

// One queue per account and Zero client, across all private workspaces.
// Sealing takes longer for longer text, so edits are sealed and handed to Zero
// strictly one at a time; otherwise a move could overtake the create before it.
export function createPrivateQueue({
	userId,
	mutate,
	seal = sealText,
}: {
	userId: string;
	// Hands the request to this account's client, at most once per call.
	mutate: (request: unknown) => Mutation;
	// Test seam.
	seal?: typeof sealText;
}) {
	const entries: Entry[] = [];
	const holds = new Set<symbol>();
	const listeners = new Set<() => void>();
	let failed: PrivateEditFailure | null = null;
	let running: Promise<void> | undefined;
	let snapshot: PrivateQueueSnapshot = {
		pending: 0,
		failed: null,
		frozen: false,
	};

	function publish() {
		snapshot = { pending: entries.length, failed, frozen: holds.size > 0 };
		for (const listener of [...listeners]) {
			try {
				listener();
			} catch (error) {
				// A broken view must not stop the edits behind this one.
				console.error("Private edit listener failed", error);
			}
		}
	}

	async function sealEntry({ edit, keyVersion, key }: Entry) {
		const sealed = await Promise.all(
			entriesOf(edit.text).map(async ([column, value]) => [
				column,
				typeof value === "string" && key
					? await seal(
							value,
							await key,
							fieldOf(edit.name, column),
							edit.args.id,
						)
					: value,
			]),
		);
		// Last check before the edit leaves: every text must be sealed by now.
		const wire = parsePrivateEdit(edit.name, {
			...edit.args,
			...Object.fromEntries(sealed),
			keyVersion,
		});
		if (!wire) throw new PrivateEditRefusedError("invalid");
		const request = mustGetMutator(mutators, edit.name) as unknown as (
			args: unknown,
		) => unknown;
		return request(Object.freeze(wire));
	}

	// Undefined once Zero holds the edit.
	async function save(
		entry: Entry,
	): Promise<PrivateEditFailure["reason"] | undefined> {
		try {
			entry.request ??= await sealEntry(entry);
		} catch {
			return "seal";
		}
		try {
			const { client, server } = mutate(entry.request);
			const result = await client;
			if (!mutationSucceeded(result))
				return (await neverStored(result, server)) ? "local" : "uncertain";
			// Never awaited: offline, the server answers much later or not at all.
			entry.resolve({ client: result, server });
			return undefined;
		} catch {
			return "uncertain";
		}
	}

	async function run() {
		for (let entry = entries[0]; entry; entry = entries[0]) {
			const reason = await save(entry);
			if (reason) {
				const { workspaceId, id } = entry.edit.args;
				failed = { workspaceId, id, reason };
				break;
			}
			entries.shift();
			publish();
		}
		// Not in a `finally` callback: an edit accepted before it ran would wait
		// for a run that has already ended.
		running = undefined;
		publish();
	}

	function start() {
		if (running || failed || entries.length === 0) return;
		// Set before `run` begins: a retry reaches `mutate` without waiting, and
		// its listeners may call back into the queue.
		running = Promise.resolve().then(run);
	}

	function retry(): boolean {
		if (!failed || failed.reason === "uncertain") return false;
		failed = null;
		start();
		publish();
		return true;
	}

	return {
		getSnapshot: () => snapshot,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		// Accepts the edit before returning or throws PrivateEditRefusedError.
		// `client` stays open while the edit can still be retried; `server` is
		// Zero's own answer.
		enqueue(edit: PrivateEdit, keys: UnlockedKeys): Mutation {
			if (holds.size > 0) throw new PrivateEditRefusedError("frozen");
			if (keys.userId !== userId)
				throw new PrivateEditRefusedError("wrong-account");
			const { workspaceId } = edit.args;
			const unlocked = keys.activeKey(workspaceId);
			if (!unlocked) throw new PrivateEditRefusedError("locked");
			const { keyVersion, wdk } = unlocked;
			// The caller may reuse its objects while this edit waits.
			const copy = {
				name: edit.name,
				args: { ...edit.args },
				text: { ...edit.text },
			} as PrivateEdit;
			assertValid(copy, keyVersion);
			const entry: Entry = {
				edit: copy,
				keyVersion,
				key: entriesOf(copy.text).some(([, value]) => typeof value === "string")
					? captureTextKey(wdk, workspaceId, keyVersion)
					: undefined,
				...openMutation(),
			};
			entries.push(entry);
			start();
			publish();
			return entry.promises;
		},
		// Refuses new edits until every hold is released. Accepted ones go on.
		freeze(): { resume: () => void } {
			const hold = Symbol();
			holds.add(hold);
			publish();
			return {
				resume() {
					if (holds.delete(hold)) publish();
				},
			};
		},
		// Settles once Zero holds every accepted edit, or rejects when one
		// failed. Freeze first, or new edits keep it waiting.
		async drain({ retryFailed = false } = {}): Promise<void> {
			if (retryFailed) retry();
			while (running) await running;
			if (failed) throw new PrivateEditsUnsavedError(entries.length);
		},
		// Sends the failed edit again, then the ones behind it. Returns false if
		// there is none, or if it may have been stored already.
		retry,
		// The failed edit and the ones behind it, readable. Not in the snapshot,
		// which may be logged. Hide the result when the workspace locks.
		unsaved: (): readonly PrivateEdit[] =>
			failed ? entries.map(({ edit }) => edit) : [],
		// Only on the user's explicit choice. "failed" drops one edit and goes on
		// with the rest.
		discard(scope: "failed" | "all"): void {
			if (!failed) return;
			const dropped = entries.splice(0, scope === "all" ? entries.length : 1);
			failed = null;
			const result = {
				type: "error",
				error: { type: "zero", message: "Private edit discarded" },
			};
			for (const entry of dropped)
				entry.resolve({ client: result, server: result });
			start();
			publish();
		},
	};
}

export type PrivateQueue = ReturnType<typeof createPrivateQueue>;
