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

const sameVersion = (a: OwnWorkspaceKey) => (b: OwnWorkspaceKey) =>
	a.workspaceId === b.workspaceId && a.keyVersion === b.keyVersion;
const sameWrap = (a: OwnWorkspaceKey, b: OwnWorkspaceKey) =>
	a.enc === b.enc &&
	a.ciphertext === b.ciphertext &&
	a.commitment === b.commitment;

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
		"readPrivate" | "writePrivate" | "privateRevision"
	>;
	/** The identity in use, or undefined while there is none. */
	publicKey: () => string | undefined;
	/** True while only saved keys may be used. */
	offline: () => boolean;
	onChange: () => void;
	onStorageError: () => void;
}) {
	let offered = false;
	// Up to two rows for one key: a new one that was not opened yet, and after it
	// the one it would replace.
	let wraps: OwnWorkspaceKey[] | null = null;
	// The saved copy as this tab last saw or wrote it.
	let revision: string | null = null;
	// Workspaces whose grant was received but is not a key for this identity.
	let unusable: string[] = [];
	let unverified: ReadonlySet<string> = new Set();
	let opened: OwnWorkspaceKey[] = [];
	// The unlock they were opened with. They are still listed after a lock.
	let openedFor: Uint8Array | undefined;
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
		revision = store.privateRevision();
	};

	// Takes over a list. Whether a row opens is only known once it did, so it
	// stands beside the one this device already has until then.
	function merge(owner: string, rows: OwnWorkspaceKey[]): OwnWorkspaceKey[] {
		const known = [opened, store.readPrivate(owner) ?? [], wraps ?? []];
		return rows
			.filter((row, index) => rows.findIndex(sameVersion(row)) === index)
			.flatMap((row) => {
				const old = known
					.map((list) => list.filter(sameVersion(row)).at(-1))
					.find((found) => found !== undefined);
				const kept = old ? [{ ...old, active: row.active }] : [];
				if (!isSavedKey(row, owner)) return kept;
				return old && !sameWrap(old, row) ? [row, ...kept] : [row];
			});
	}

	function take(rows: OwnWorkspaceKey[]) {
		wraps = rows;
		// While locked nothing else forgets a key that is no longer listed.
		opened = opened.filter((row) => rows.some(sameVersion(row)));
	}

	/** Takes over what another tab saved since this one last looked. */
	function catchUp(owner: string) {
		const now = store.privateRevision();
		if (now === revision) return;
		revision = now;
		const saved = wraps && store.readPrivate(owner);
		if (saved) take(merge(owner, saved));
	}

	async function open(): Promise<void> {
		const run = Symbol();
		opening = run;
		const owner = publicKey();
		const settled = () => report(reading ? "pending" : answer);
		const openedWith = unlockedWith();
		const rows = wraps;
		if (!owner || !rows || !openedWith) return settled();
		const isCurrent = () =>
			opening === run && publicKey() === owner && unlockedWith() === openedWith;
		const openRows = async (some: OwnWorkspaceKey[]) =>
			(
				await openWorkspaceKeys(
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
					some,
				)
			).loaded;
		try {
			const newest = rows.filter(
				(row, index) => rows.findIndex(sameVersion(row)) === index,
			);
			const loaded = await openRows(newest);
			loaded.push(
				...(await openRows(
					rows.filter(
						(row) => !newest.includes(row) && !loaded.some(sameVersion(row)),
					),
				)),
			);
			if (!isCurrent()) return;
			opened = loaded;
			openedFor = openedWith;
			keyring.retainWdks(loaded, "private");
			// A key that opened settles which of its rows is kept.
			const kept = rows.filter(
				(row) => loaded.includes(row) || !loaded.some(sameVersion(row)),
			);
			unverified = new Set([
				...unusable,
				...kept
					.filter((row) => !loaded.includes(row))
					.map((row) => row.workspaceId),
			]);
			wraps = kept;
			if (kept.length < rows.length && store.privateRevision() === revision)
				save(owner, kept);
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
		catchUp(owner);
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
			// Another tab saved a list meanwhile, which may be newer than this one.
			// Each turn takes a save of another tab, so two tabs cannot go on.
			if (store.privateRevision() !== revision) return load(announce);
			const merged = merge(owner, rows);
			take(merged);
			unusable = rows
				.filter((row) => !merged.some(sameVersion(row)))
				.map((row) => row.workspaceId);
			save(owner, merged);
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
		/** What a missing key of this workspace means. */
		statusOf: (workspaceId: string): PrivateKeyStatus => {
			const now = status();
			return now === "settled" && unverified.has(workspaceId)
				? "unverified"
				: now;
		},
		opened: (): readonly OwnWorkspaceKey[] => opened,
		/** How many of them are open since the current unlock. */
		openCount: () =>
			openedFor && openedFor === unlockedWith() ? opened.length : 0,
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
			if (owner && wraps && answer === "settled") {
				const now = store.privateRevision();
				if (now === null || now === revision) save(owner, wraps);
				else catchUp(owner);
			}
			if (answer === "unavailable" && !offline() && !reading) void load();
			void open();
		},
		/** Asks once more for a workspace that is newer than the last answer. */
		want(workspaceIds: readonly string[]) {
			if (!unlockedWith() || status() !== "settled") return;
			const missing = workspaceIds.filter(
				(id) =>
					!askedFor.has(id) &&
					!unverified.has(id) &&
					!opened.some((row) => row.workspaceId === id),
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
			revision = store.privateRevision();
			take(merge(owner, saved));
			unusable = [];
			// An answer on its way may be older than this list.
			if (reading) void load();
			else answer = "settled";
			void open();
		},
		/** Drops everything with the identity it was sealed for. Not the copy. */
		retire() {
			reading?.abort();
			reading = undefined;
			opening = undefined;
			wraps = null;
			opened = [];
			unusable = [];
			unverified = new Set();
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
