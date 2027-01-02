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
	PRIVATE_TASK_TEXT_COLUMNS,
	type PrivateMutationName,
	parsePrivateEdit,
	privateMutationInputs,
} from "../../domain/private-mutation-input.ts";
import { isRefusal } from "../../domain/private-refusal.ts";
import { isValidQuantity } from "../../domain/quantity.ts";
import { mutators } from "../../zero/mutators.ts";
import { mutationSucceeded } from "./pref-mutation.ts";

type TextColumn = (typeof PRIVATE_TASK_TEXT_COLUMNS)[number];
type PrivateInput<Name extends PrivateMutationName> = z.infer<
	(typeof privateMutationInputs)[Name]
>;

// What the queue adds to an edit. `actedAt` is only there if the mutation takes it.
type Stamp = { keyVersion: number; actedAt?: number };

// `args` goes to the server as it is. `text` holds the readable values, which
// only ever leave this module sealed.
export type PrivateEdit<
	Name extends PrivateMutationName = PrivateMutationName,
> = {
	[N in Name]: {
		name: N;
		args: Omit<PrivateInput<N>, TextColumn | keyof Stamp>;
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
	// This device or server cannot be trusted to keep the edit.
	| "unavailable"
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
	// The list or task. For a habit's log it is the habit.
	id: string;
	// "refused" is final: only a discard goes on. The others can be retried.
	reason: "seal" | "local" | "refused";
};

// Safe to log: no text.
export type PrivateQueueSnapshot = {
	// Accepted, but not in Zero yet, so Zero and the sync status do not count them.
	pending: number;
	// Those not handed to Zero yet. Zero tracks the others.
	unsent: number;
	failed: PrivateEditFailure | null;
	frozen: boolean;
};

type Entry = {
	edit: PrivateEdit;
	stamp: Stamp;
	// Gone once the edit is sealed, or when deriving it failed.
	key?: Promise<TextKey>;
	// The sealed arguments. A retry sends the same bytes.
	wire?: object;
	// Zero has the edit and has not answered yet.
	sent: boolean;
	promises: Mutation;
	resolve: (result: { client: unknown; server: unknown }) => void;
};

// How long leaving waits for edits that are still being sealed.
const SEAL_DEADLINE_MS = 10_000;

// A seal of the smallest size. Stands in for text that is not sealed yet, so
// every other argument can be checked before the edit is accepted.
const UNSEALED = encodeBytes(new Uint8Array(12 + 64 + 16));

const entriesOf = (text: PrivateEdit["text"]) =>
	Object.entries(text ?? {}) as [TextColumn, string | null | undefined][];
const hasText = (edit: PrivateEdit) =>
	entriesOf(edit.text).some(([, value]) => typeof value === "string");

const copyOf = ({ name, args, text }: PrivateEdit) =>
	({ name, args: structuredClone(args), text: { ...text } }) as PrivateEdit;

const rowIdOf = ({ args }: PrivateEdit) =>
	"habitId" in args ? args.habitId : args.id;

// "privateTask.update" seals into the "task" fields.
const fieldOf = (name: PrivateMutationName, column: TextColumn) =>
	`${name.slice("private".length, name.indexOf(".")).toLowerCase()}.${column}` as SealedTextField;

function assertValid(edit: PrivateEdit, stamp: Stamp): void {
	const text = entriesOf(edit.text);
	// `args` is never sealed, so text there is refused whatever it looks like.
	if (
		"actedAt" in edit.args ||
		PRIVATE_TASK_TEXT_COLUMNS.some((column) => column in edit.args) ||
		text.some(([column]) => !PRIVATE_TASK_TEXT_COLUMNS.includes(column))
	)
		throw new PrivateEditRefusedError("invalid");
	const wire = {
		...edit.args,
		...Object.fromEntries(
			text.map(([column, value]) => [
				column,
				typeof value === "string"
					? `${SEALED_TEXT_PREFIX}${stamp.keyVersion}.${UNSEALED}`
					: value,
			]),
		),
		...stamp,
	};
	if (!parsePrivateEdit(edit.name, wire))
		throw new PrivateEditRefusedError("invalid");
	for (const [column, value] of text) {
		if (typeof value !== "string") continue;
		// UTF-8 has no lone surrogates: encoding would silently change the text.
		// The server cannot see a blank title or a bad quantity either.
		if (
			/\p{Surrogate}/u.test(value) ||
			(column === "title" && !value.trim()) ||
			(column === "quantity" && !isValidQuantity(value))
		)
			throw new PrivateEditRefusedError("invalid");
		try {
			assertTextFits(value, fieldOf(edit.name, column));
		} catch {
			throw new PrivateEditRefusedError("too-long");
		}
	}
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

// One queue per account and Zero client, across all private workspaces.
// Sealing takes longer for longer text, so edits are sealed and handed to Zero
// strictly one at a time; otherwise a move could overtake the create before it.
export function createPrivateQueue({
	userId,
	mutate,
	isStored,
	mark,
	seal = sealText,
}: {
	userId: string;
	// Hands the request to this account's client, at most once per call.
	mutate: (request: unknown) => Mutation;
	// Whether that client committed a mutation with this very args object. It can
	// have, even if `.client` reports an error.
	isStored: (args: object) => boolean;
	// Notes on this device that private edits may wait here. Without that note a
	// later start could send them to a server that refuses them.
	mark: () => boolean;
	// Test seam.
	seal?: typeof sealText;
}) {
	const entries: Entry[] = [];
	const holds = new Set<symbol>();
	// The holds that also keep accepted edits from Zero.
	const stops = new Set<symbol>();
	let wake = () => {};
	const listeners = new Set<() => void>();
	let failed: PrivateEditFailure | null = null;
	let running: Promise<void> | undefined;
	let snapshot: PrivateQueueSnapshot = {
		pending: 0,
		unsent: 0,
		failed: null,
		frozen: false,
	};

	function publish() {
		snapshot = {
			pending: entries.length,
			unsent: entries.length - (entries[0]?.sent ? 1 : 0),
			failed,
			frozen: holds.size > 0,
		};
		// A broken view must not stop the queue. Its error may quote the text.
		const report = () => console.error("Private edit listener failed");
		for (const listener of [...listeners]) {
			try {
				void Promise.resolve(listener() as unknown).catch(report);
			} catch {
				report();
			}
		}
	}

	// Must run before anything is awaited: the import copies the key's bytes at
	// once, and the keyring wipes them on lock.
	function captureKey(entry: Entry, wdk: Uint8Array) {
		const { workspaceId } = entry.edit.args;
		entry.key = deriveTextKey(wdk, workspaceId, entry.stamp.keyVersion);
		entry.key.catch(() => {
			entry.key = undefined;
		});
	}

	async function sealEntry({ edit, stamp, key }: Entry) {
		if (!key && hasText(edit)) throw new Error("no key to seal with");
		const sealed = await Promise.all(
			entriesOf(edit.text).map(async ([column, value]) => [
				column,
				typeof value === "string" && key
					? await seal(
							value,
							await key,
							fieldOf(edit.name, column),
							rowIdOf(edit),
						)
					: value,
			]),
		);
		// Last check before the edit leaves: every text must be sealed by now.
		const wire = parsePrivateEdit(edit.name, {
			...edit.args,
			...Object.fromEntries(sealed),
			...stamp,
		});
		if (!wire) throw new PrivateEditRefusedError("invalid");
		return Object.freeze(wire);
	}

	// Undefined once Zero holds the edit, or the user discarded it.
	async function save(
		entry: Entry,
	): Promise<PrivateEditFailure["reason"] | undefined> {
		if (!entry.wire) {
			try {
				const wire = await Promise.race([
					sealEntry(entry),
					// Before the edit is sent, only a discard settles this.
					entry.promises.client.then(() => undefined),
				]);
				if (!wire || entries[0] !== entry) return undefined;
				entry.wire = wire;
				entry.key = undefined;
			} catch {
				return "seal";
			}
		}
		while (stops.size > 0 && entries[0] === entry)
			await Promise.race([
				new Promise<void>((resolve) => {
					wake = resolve;
				}),
				// Before the edit is sent, only a discard settles this.
				entry.promises.client,
			]);
		// Nothing may be awaited between this check and sending.
		if (entries[0] !== entry) return undefined;
		const request = mustGetMutator(mutators, entry.edit.name) as unknown as (
			args: object,
		) => unknown;
		entry.sent = true;
		let mutation: Mutation | undefined;
		let result: unknown;
		try {
			mutation = mutate(request(entry.wire));
			publish();
			result = await mutation.client;
		} catch {
			// Zero's own record decides.
		}
		if (!mutationSucceeded(result)) {
			if (!isStored(entry.wire)) {
				entry.sent = false;
				return isRefusal(result) ? "refused" : "local";
			}
			result = { type: "success" };
		}
		// Never awaited: offline, the server answers much later or not at all.
		entry.resolve({ client: result, server: mutation?.server });
		return undefined;
	}

	async function run() {
		for (let entry = entries[0]; entry; entry = entries[0]) {
			const reason = await save(entry);
			if (entries[0] !== entry) continue;
			if (reason) {
				const { workspaceId } = entry.edit.args;
				failed = { workspaceId, id: rowIdOf(entry.edit), reason };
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

	// Sends the failed edit again, then the ones behind it. If its key could not
	// be derived, `keys` supplies a new one. Returns false when there is nothing
	// to retry, that key is missing, or the edit was refused. The edits behind a
	// refused one may build on it, so they wait until the user discards it.
	function retry(keys?: UnlockedKeys): boolean {
		const entry = entries[0];
		if (!failed || failed.reason === "refused" || !entry) return false;
		if (!entry.wire && !entry.key && hasText(entry.edit)) {
			const unlocked =
				keys?.userId === userId
					? keys.activeKey(entry.edit.args.workspaceId)
					: undefined;
			if (!unlocked) return false;
			// Nothing was sealed yet, so the active version replaces the old one.
			entry.stamp.keyVersion = unlocked.keyVersion;
			captureKey(entry, unlocked.wdk);
		}
		failed = null;
		start();
		publish();
		return true;
	}

	function drop(dropped: Entry[]): number {
		if (dropped.length === 0) return 0;
		failed = null;
		const result = {
			type: "error",
			error: { type: "zero", message: "Private edit discarded" },
		};
		for (const entry of dropped)
			entry.resolve({ client: result, server: result });
		start();
		publish();
		return dropped.length;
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
			// The caller may reuse its objects while this edit waits.
			const copy = copyOf(edit);
			const unlocked = keys.activeKey(copy.args.workspaceId);
			if (!unlocked) throw new PrivateEditRefusedError("locked");
			const { keyVersion, wdk } = unlocked;
			// When the user acted, not when the edit is sealed or sent.
			const stamp: Stamp =
				"actedAt" in privateMutationInputs[copy.name].shape
					? { keyVersion, actedAt: Date.now() }
					: { keyVersion };
			assertValid(copy, stamp);
			if (!mark()) throw new PrivateEditRefusedError("unavailable");
			const entry: Entry = {
				edit: copy,
				stamp,
				sent: false,
				...openMutation(),
			};
			if (hasText(copy)) captureKey(entry, wdk);
			entries.push(entry);
			start();
			publish();
			return entry.promises;
		},
		// Refuses new edits until every hold is released. Accepted ones go on,
		// unless `stopSending` keeps those that Zero does not have yet here.
		freeze({ stopSending = false } = {}): { resume: () => void } {
			const hold = Symbol();
			holds.add(hold);
			if (stopSending) stops.add(hold);
			publish();
			return {
				resume() {
					if (stops.delete(hold)) wake();
					if (holds.delete(hold)) publish();
				},
			};
		},
		// Settles once Zero holds every accepted edit. Rejects when one failed, or
		// when sealing takes too long. Freeze first, or new edits keep it waiting.
		async drain({ retryFailed = false } = {}): Promise<void> {
			if (retryFailed) retry();
			let late = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					late = true;
					resolve();
				}, SEAL_DEADLINE_MS);
			});
			try {
				while (running && !(late && !entries[0]?.sent))
					// An edit Zero already has is waited for, like any other.
					await Promise.race([
						running,
						late ? entries[0]?.promises.client : deadline,
					]);
			} finally {
				clearTimeout(timer);
			}
			if (entries.length > 0)
				throw new PrivateEditsUnsavedError(entries.length);
		},
		retry,
		// Copies of the accepted edits Zero does not hold yet, readable. Not in
		// the snapshot, which may be logged. Hide them when the workspace locks.
		unsaved: (): PrivateEdit[] => entries.map(({ edit }) => copyOf(edit)),
		// Only on the user's explicit choice: drops the first unsaved edit, or all
		// of them. One that Zero already has stays. Returns how many were dropped.
		discard(scope: "first" | "all"): number {
			const from = entries[0]?.sent ? 1 : 0;
			const count = scope === "all" ? entries.length : 1 - from;
			return drop(entries.splice(from, count));
		},
		// For a client that is gone for good: drops every edit, also one that it
		// took but will never answer, and refuses new ones.
		close(): void {
			holds.add(Symbol());
			drop(entries.splice(0));
		},
	};
}

export type PrivateQueue = ReturnType<typeof createPrivateQueue>;
