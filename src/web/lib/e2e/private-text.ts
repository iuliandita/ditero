import { EnvelopeOpenError } from "../../../domain/e2e/envelope.ts";
import {
	deriveTextKey,
	openText,
	parseSealedText,
	type SealedTextField,
	type TextKey,
} from "../../../domain/e2e/text.ts";
import type { PrivateRecovery } from "../../../domain/refused-edit.ts";
import type { OpenKeys, PrivateKeyStatus } from "../unlocked-keys.ts";

// One sealed field of one row, with the value as it is stored right now.
export type PrivateFieldRef = {
	workspaceId: string;
	rowId: string;
	field: SealedTextField;
	value: string | null | undefined;
};

// Only `ready` carries text, so nothing else can be shown or edited by mistake.
export type PrivateTextState =
	| { status: "ready"; text: string }
	| {
			status:
				| "loading"
				| "locked"
				| "absent"
				| "missing-key"
				| "key-unavailable"
				| "key-unverified"
				| "unsupported"
				| "malformed"
				| "failed-authentication";
	  };

const LOADING: PrivateTextState = { status: "loading" };
const LOCKED: PrivateTextState = { status: "locked" };
const ABSENT: PrivateTextState = { status: "absent" };
const MISSING_KEY: PrivateTextState = { status: "missing-key" };
const KEY_UNAVAILABLE: PrivateTextState = { status: "key-unavailable" };
const KEY_UNVERIFIED: PrivateTextState = { status: "key-unverified" };
const UNSUPPORTED: PrivateTextState = { status: "unsupported" };
const MALFORMED: PrivateTextState = { status: "malformed" };
const FAILED: PrivateTextState = { status: "failed-authentication" };

const WITHOUT_KEY: Record<PrivateKeyStatus, PrivateTextState> = {
	pending: LOADING,
	unavailable: KEY_UNAVAILABLE,
	unverified: KEY_UNVERIFIED,
	settled: MISSING_KEY,
};

const REQUIRED: ReadonlySet<SealedTextField> = new Set([
	"workspace.name",
	"list.title",
	"task.title",
]);

// Names the kind of failure only. The error itself goes nowhere.
function failureOf(error: unknown): PrivateTextState {
	if (!(error instanceof EnvelopeOpenError)) return FAILED;
	if (error.reason === "unsupported-version") return UNSUPPORTED;
	return error.reason === "malformed" ? MALFORMED : FAILED;
}

type Entry = {
	ref: PrivateFieldRef & { value: string };
	state: PrivateTextState;
	// Who shows it, and whether it is on screen for them.
	watchers: Map<symbol, { changed: () => void; visible: boolean }>;
	// The attempt in progress. Dropping the entry or locking ends it.
	run?: symbol;
	// The workspace key it was opened with.
	keyId?: string;
};

const FLUSH_MS = 16;

// Opens sealed fields and holds the text in memory, for one account, while its
// keyring is unlocked. Nothing in here may be logged or stored.
export function createPrivateText({
	userId,
	keys,
	maxEntries = 20_000,
	maxCharacters = 8_000_000,
	concurrency = 8,
	open = openText,
}: {
	userId: string;
	keys: () => OpenKeys | undefined;
	// Bounds for what is kept. Text on screen is never given up.
	maxEntries?: number;
	maxCharacters?: number;
	concurrency?: number;
	// Test seam.
	open?: typeof openText;
}) {
	// By row and field, then by the exact sealed value.
	const slots = new Map<string, Map<string, Entry>>();
	// Entries that hold text, least recently shown first.
	const opened = new Set<Entry>();
	const onScreen = new Set<Entry>();
	const offScreen = new Set<Entry>();
	// Each with the keyring's own copy of the workspace key it comes from.
	const textKeys = new Map<
		string,
		{
			workspaceId: string;
			keyVersion: number;
			wdk: Uint8Array;
			key: Promise<TextKey>;
		}
	>();
	const changed = new Set<() => void>();
	let characters = 0;
	let active = 0;
	let generation: number | undefined;
	let flushing: ReturnType<typeof setTimeout> | undefined;

	const slotOf = ({ workspaceId, rowId, field }: PrivateFieldRef) =>
		`${workspaceId}|${rowId}|${field}`;
	const find = (ref: PrivateFieldRef) =>
		typeof ref.value === "string"
			? slots.get(slotOf(ref))?.get(ref.value)
			: undefined;
	const isVisible = ({ watchers }: Entry) =>
		[...watchers.values()].some(({ visible }) => visible);

	function flush() {
		clearTimeout(flushing);
		flushing = undefined;
		const listeners = [...changed];
		changed.clear();
		for (const listener of listeners) listener();
	}
	function announce({ watchers }: Entry) {
		for (const watcher of watchers.values()) changed.add(watcher.changed);
		// Opening many rows must not render once for each of them.
		flushing ??= setTimeout(flush, FLUSH_MS);
	}

	// Takes the text out of memory. The entry itself may still be watched.
	function close(entry: Entry) {
		if (opened.delete(entry) && entry.state.status === "ready")
			characters -= entry.state.text.length;
		entry.run = undefined;
		entry.keyId = undefined;
		entry.state = LOADING;
		onScreen.delete(entry);
		offScreen.delete(entry);
	}
	function drop(entry: Entry) {
		close(entry);
		const slot = slotOf(entry.ref);
		const values = slots.get(slot);
		if (values?.get(entry.ref.value) !== entry) return;
		values.delete(entry.ref.value);
		if (values.size === 0) slots.delete(slot);
	}
	const all = () =>
		[...slots.values()].flatMap((values) => [...values.values()]);

	// Everything, or only what was opened with these workspace keys.
	function forget(keyIds?: ReadonlySet<string>) {
		if (keyIds) for (const id of keyIds) textKeys.delete(id);
		else textKeys.clear();
		for (const entry of all()) {
			if (keyIds && !(entry.keyId && keyIds.has(entry.keyId))) continue;
			if (entry.watchers.size === 0) drop(entry);
			else {
				close(entry);
				announce(entry);
			}
		}
		// Runs for a read as well, which can be in the middle of a render.
		if (flushing !== undefined) queueMicrotask(flush);
	}

	// The open keyring, after clearing whatever an earlier unlock or a workspace
	// key that is no longer held left behind.
	function unlocked(): OpenKeys | undefined {
		const found = keys();
		const current = found?.userId === userId ? found.generation() : undefined;
		if (current !== generation) {
			generation = current;
			forget();
		}
		if (!found || current === undefined) return undefined;
		const gone = new Set<string>();
		// The keyring hands out the same bytes for as long as it holds a key.
		for (const [id, { workspaceId, keyVersion, wdk }] of textKeys)
			if (found.key(workspaceId, keyVersion) !== wdk) gone.add(id);
		if (gone.size > 0) forget(gone);
		return found;
	}

	function enqueue(entry: Entry) {
		if (entry.run || !Object.values(WITHOUT_KEY).includes(entry.state)) return;
		const visible = isVisible(entry);
		(visible ? onScreen : offScreen).add(entry);
		(visible ? offScreen : onScreen).delete(entry);
	}

	const isFull = () => opened.size >= maxEntries || characters >= maxCharacters;

	function settle(entry: Entry, state: PrivateTextState) {
		entry.run = undefined;
		if (entry.state !== state) announce(entry);
		entry.state = state;
		if (entry.watchers.size === 0 && state.status !== "ready") drop(entry);
		if (state.status === "ready") {
			opened.add(entry);
			characters += state.text.length;
			while (opened.size > maxEntries || characters > maxCharacters) {
				let oldest: Entry | undefined;
				for (const candidate of opened)
					if (!isVisible(candidate)) {
						oldest = candidate;
						break;
					}
				if (!oldest) break;
				if (oldest.watchers.size === 0) drop(oldest);
				else {
					close(oldest);
					announce(oldest);
				}
			}
		}
	}

	async function start(entry: Entry, held: OpenKeys) {
		const run = Symbol();
		entry.run = run;
		// True while this attempt still belongs to the current unlock and to a
		// value that is still stored. Ask again after every wait.
		const isCurrent = () => unlocked() !== undefined && entry.run === run;
		const { workspaceId, rowId, field, value } = entry.ref;
		active++;
		try {
			const { keyVersion } = parseSealedText(value);
			const id = `${workspaceId}|${keyVersion}`;
			let textKey = textKeys.get(id);
			if (!textKey) {
				const wdk = held.key(workspaceId, keyVersion);
				if (!wdk) {
					settle(entry, WITHOUT_KEY[held.privateKeys.status(workspaceId)]);
					return;
				}
				textKey = {
					workspaceId,
					keyVersion,
					wdk,
					key: deriveTextKey(wdk, workspaceId, keyVersion),
				};
				textKeys.set(id, textKey);
			}
			entry.keyId = id;
			const key = await textKey.key;
			if (!isCurrent()) return;
			const text = await open(value, key, field, rowId);
			if (isCurrent()) settle(entry, { status: "ready", text });
		} catch (error) {
			if (isCurrent()) settle(entry, failureOf(error));
		} finally {
			active--;
			// Not at once: a field that fails without waiting would recurse.
			queueMicrotask(pump);
		}
	}

	function pump() {
		const held = unlocked();
		while (held && active < concurrency) {
			const entry =
				onScreen.values().next().value ??
				(isFull() ? undefined : offScreen.values().next().value);
			if (!entry) return;
			onScreen.delete(entry);
			offScreen.delete(entry);
			void start(entry, held);
		}
	}

	return {
		// What can be shown right now. Never starts any work.
		read(ref: PrivateFieldRef): PrivateTextState {
			if (ref.value === null || ref.value === undefined)
				return REQUIRED.has(ref.field) ? MALFORMED : ABSENT;
			if (!unlocked()) return LOCKED;
			return find(ref)?.state ?? LOADING;
		},
		// Opens the field, those on screen first, and reports every change.
		watch(
			ref: PrivateFieldRef,
			listener: () => void,
			visible = true,
		): () => void {
			const { value } = ref;
			if (typeof value !== "string") return () => {};
			unlocked();
			let entry = find(ref);
			if (!entry) {
				entry = { ref: { ...ref, value }, state: LOADING, watchers: new Map() };
				const slot = slotOf(ref);
				const values = slots.get(slot) ?? new Map<string, Entry>();
				slots.set(slot, values.set(value, entry));
			}
			const watched = entry;
			const id = Symbol();
			watched.watchers.set(id, { changed: listener, visible });
			if (opened.delete(watched)) opened.add(watched);
			enqueue(watched);
			pump();
			return () => {
				watched.watchers.delete(id);
				changed.delete(listener);
				if (watched.watchers.size > 0) return;
				// Text stays for the next time, within the bounds. Work that has
				// not started is no longer wanted.
				if (!watched.run && watched.state.status !== "ready") drop(watched);
				else {
					onScreen.delete(watched);
					offScreen.delete(watched);
				}
			};
		},
		// Call when the keyring changed: a lock clears everything, a lost key
		// clears what it opened, and one that was missing may be there now.
		refresh() {
			unlocked();
			for (const entry of all()) if (entry.watchers.size > 0) enqueue(entry);
			pump();
			flush();
		},
		// Drops the text of rows that were removed and of values that were
		// replaced, also if it is still being opened.
		retain(isStored: (ref: PrivateFieldRef) => boolean) {
			for (const entry of all()) {
				if (isStored(entry.ref)) continue;
				drop(entry);
				announce(entry);
			}
			pump();
		},
		clear() {
			for (const entry of all()) drop(entry);
			textKeys.clear();
			changed.clear();
			clearTimeout(flushing);
			flushing = undefined;
		},
		// Safe to log: no text.
		size: () => ({
			entries: opened.size,
			characters,
			active,
			waiting: onScreen.size + offScreen.size,
		}),
	};
}

export type PrivateText = ReturnType<typeof createPrivateText>;

// Whether one of these edits still has exactly this value.
export const writtenIn =
	(edits: readonly (PrivateRecovery | null | undefined)[]) =>
	({ workspaceId, rowId, field, value }: PrivateFieldRef): boolean =>
		edits.some((edit) => {
			if (edit?.id !== rowId || edit.workspaceId !== workspaceId) return false;
			const fields: Partial<Record<SealedTextField, string>> = edit.fields;
			return fields[field] === value;
		});

export class PrivateTextUnreadableError extends Error {
	constructor(readonly column: string) {
		super(`private text cannot be read: ${column}`);
		this.name = "PrivateTextUnreadableError";
	}
}

// The text columns an edit may send: those the user changed. One that could not
// be read is never replaced, and an editor left as it was sends nothing.
export function changedPrivateText<Column extends string>(
	shown: Readonly<Record<Column, PrivateTextState>>,
	edited: Partial<Readonly<Record<Column, string | null>>>,
): Partial<Record<Column, string | null>> {
	const changes: Partial<Record<Column, string | null>> = {};
	for (const column of Object.keys(edited) as Column[]) {
		const text = edited[column];
		if (text === undefined) continue;
		const state = shown[column];
		if (state.status !== "ready" && state.status !== "absent")
			throw new PrivateTextUnreadableError(column);
		const before = state.status === "ready" ? state.text : "";
		if ((text ?? "") !== before) changes[column] = text || null;
	}
	return changes;
}
