import { connectionRetry } from "../connection-required.ts";
import type { PrivateKeyStatus } from "../unlocked-keys.ts";
import type { Keyring } from "./keyring.ts";
import { type createOfflineKeyStore, isSavedKey } from "./offline-store.ts";
import {
	type E2eFetcher,
	fetchPrivateKeys,
	isKeyAccessRefusal,
	type OwnWorkspaceKey,
	openWorkspaceKeys,
} from "./workspace-keys.ts";

const READ_TIMEOUT_MS = 20_000;

// The caller's own keys of private workspaces. Read and saved apart from the
// ordinary ones, so that neither list can remove what the other one brought.
export function createPrivateKeys({
	userId,
	keyring,
	fetcher,
	store,
	publicKey,
	offline,
	onChange,
	onStorageError,
}: {
	userId: string;
	keyring: Pick<Keyring, "state" | "privateKey" | "putWdk" | "retainWdks">;
	fetcher: E2eFetcher;
	store: Pick<
		ReturnType<typeof createOfflineKeyStore>,
		"readPrivate" | "writePrivate"
	>;
	/** The identity in use, or undefined while there is none. */
	publicKey: () => string | undefined;
	/** True while only saved keys may be used. */
	offline: () => boolean;
	onChange: () => void;
	onStorageError: () => void;
}) {
	let offered = false;
	let wraps: OwnWorkspaceKey[] | null = null;
	let opened: OwnWorkspaceKey[] = [];
	// How the last read ended, and what has been reported of it.
	let answer: PrivateKeyStatus = "pending";
	let reported: PrivateKeyStatus = "pending";
	// The unlock that the report belongs to.
	let reportedFor: Uint8Array | undefined;
	let reading: AbortController | undefined;
	let opening: symbol | undefined;
	const askedFor = new Set<string>();

	function report(next: PrivateKeyStatus) {
		reported = next;
		reportedFor = unlockedWith();
		onChange();
	}
	const unlockedWith = () =>
		keyring.state() === "ready" ? keyring.privateKey() : undefined;
	// Right after an unlock no key is open yet, which is not a missing one.
	const status = () => (reportedFor === unlockedWith() ? reported : "pending");
	const save = (owner: string, rows: OwnWorkspaceKey[]) => {
		if (!store.writePrivate(owner, rows)) onStorageError();
	};

	async function open(): Promise<void> {
		const run = Symbol();
		opening = run;
		const owner = publicKey();
		const settled = () => report(reading ? "pending" : answer);
		const openedWith = unlockedWith();
		if (!owner || !wraps || !openedWith) return settled();
		const isCurrent = () =>
			opening === run && publicKey() === owner && unlockedWith() === openedWith;
		try {
			const { loaded } = await openWorkspaceKeys(
				{
					privateKey: () => openedWith,
					putWdk(workspaceId, version, wdk) {
						if (!isCurrent())
							throw new DOMException("Key owner changed", "AbortError");
						keyring.putWdk(workspaceId, version, wdk);
					},
				},
				userId,
				owner,
				wraps,
			);
			if (!isCurrent()) return;
			opened = loaded;
			keyring.retainWdks(loaded, "private");
			settled();
		} catch {
			// A lock or another account. The next unlock opens them again.
			if (isCurrent()) report("unavailable");
		}
	}

	async function load(announce = false): Promise<void> {
		reading?.abort();
		reading = undefined;
		const owner = publicKey();
		if (!owner) return;
		if (offline()) {
			wraps ??= store.readPrivate(owner);
			answer = "unavailable";
			return open();
		}
		if (!offered) return;
		const controller = new AbortController();
		reading = controller;
		if (announce) report("pending");
		const isCurrent = () => reading === controller && publicKey() === owner;
		const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
		try {
			const rows = await fetchPrivateKeys((input, init) =>
				fetcher(input, { ...init, signal: controller.signal }),
			);
			if (!isCurrent()) return;
			const saved = store.readPrivate(owner) ?? [];
			// A row that cannot be a key for this identity replaces nothing.
			wraps = rows.flatMap((row) =>
				isSavedKey(row, owner)
					? [row]
					: saved.filter(
							(old) =>
								old.workspaceId === row.workspaceId &&
								old.keyVersion === row.keyVersion,
						),
			);
			save(owner, wraps);
			answer = "settled";
		} catch (error) {
			if (!isCurrent()) return;
			answer = "unavailable";
			if (isKeyAccessRefusal(error)) {
				// Closed for this page. The saved copy is not the server's to delete.
				wraps = null;
				opened = [];
				keyring.retainWdks([], "private");
			} else wraps ??= store.readPrivate(owner);
		} finally {
			clearTimeout(timer);
		}
		reading = undefined;
		await open();
	}

	return {
		load,
		status,
		opened: (): readonly OwnWorkspaceKey[] => opened,
		/** Whether this server has private workspaces. Nothing is asked before. */
		offer(next: boolean) {
			if (offered === next) return;
			offered = next;
			if (next) void load();
		},
		/** Call in the same turn as an unlock. */
		unlocked() {
			askedFor.clear();
			const owner = publicKey();
			// "Forget this device" ends with the next unlock.
			if (owner && wraps && answer === "settled") save(owner, wraps);
			if (answer === "unavailable" && !offline() && !reading) void load();
			void open();
		},
		/** Asks once more for a workspace that is newer than the last answer. */
		want(workspaceIds: readonly string[]) {
			if (!unlockedWith() || status() !== "settled") return;
			const missing = workspaceIds.filter(
				(id) =>
					!askedFor.has(id) && !opened.some((row) => row.workspaceId === id),
			);
			if (missing.length === 0) return;
			for (const id of missing) askedFor.add(id);
			void load(true);
		},
		/** Another tab saved a newer list. */
		adoptSaved() {
			const owner = publicKey();
			const saved = owner && store.readPrivate(owner);
			if (!saved) return;
			wraps = saved;
			answer = "settled";
			void open();
		},
		/** Drops everything with the identity it was sealed for. Not the copy. */
		retire() {
			reading?.abort();
			reading = undefined;
			opening = undefined;
			wraps = null;
			opened = [];
			askedFor.clear();
			answer = "pending";
			report("pending");
		},
	};
}

export type PrivateKeys = ReturnType<typeof createPrivateKeys>;

/** Keeps asking, ever more slowly, until the returned function is called. */
export function retryPrivateKeys(keys: PrivateKeys): () => void {
	return connectionRetry(async () => {
		if (navigator.onLine) await keys.load();
	}, window).stop;
}
