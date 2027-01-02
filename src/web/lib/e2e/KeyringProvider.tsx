import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { autoLockMaxAgeMs } from "../../../domain/e2e/auto-lock.ts";
import { identityPublicKey } from "../../../domain/e2e/hpke.ts";
import { E2E_ACCOUNT_HEADER, encodeBytes } from "../../../domain/e2e/wire.ts";
import {
	ConnectionRequiredError,
	connectionRetry,
	isConnectionFailure,
} from "../connection-required.ts";
import type { UnlockedKeys } from "../private-edit-queue.ts";
import { type OpenKeys, provideUnlockedKeys } from "../unlocked-keys.ts";
import { recoverCiphertextStages } from "./ciphertext-staging.ts";
import { createDeriver } from "./derive.ts";
import { deviceId } from "./device-id.ts";
import { createDeviceStore } from "./device-store.ts";
import { watchDeadline, watchIdleActivity } from "./idle-activity.ts";
import { startKeyPoll } from "./key-poll.ts";
import { createKeyring, KeyringError, type KeyringState } from "./keyring.ts";
import {
	clearOfflineAccount,
	createOfflineKeyStore,
	OFFLINE_ACCOUNT_KEY,
	readOfflineAccount,
	readSavedIdentity,
	recordOfflineAccount,
	type SavedIdentity,
	sameIdentity,
	setOfflineSession,
} from "./offline-store.ts";
import { createPrivateKeys, retryPrivateKeys } from "./private-keys.ts";
import { browserE2eRuntime, type E2eRuntime } from "./runtime.ts";
import { createSession, type IdentityResponse } from "./session.ts";
import {
	type E2eFetcher,
	fetchOwnWorkspaceKeys,
	finishWorkspaceKeyReconciliation,
	fulfilPendingGrants,
	isKeyAccessRefusal,
	type OwnWorkspaceKey,
	openWorkspaceKeys,
	reconcileWorkspaceKeys,
} from "./workspace-keys.ts";

export type WorkspaceKeyMaterial = {
	workspaceId: string;
	keyVersion: number;
	commitment: string;
	wdk: Uint8Array;
};

export type KeyringContextValue = {
	userId: string;
	runtime: E2eRuntime;
	state: KeyringState | "unavailable";
	/** False until the first identity fetch settles, so callers do not flash. */
	ready: boolean;
	/** False when the deployment has the feature off (the route 404s). */
	available: boolean;
	identity: IdentityResponse | null;
	/** True when the last transition to `locked` was the timeout. */
	lockedByTimeout: boolean;
	offline: boolean;
	offlineKeyCount: number;
	/** True while a private key saved on this device is open without a server. */
	privateOffline?: boolean;
	workspaceKeysUnavailable?: boolean;
	hasSavedCopy?: boolean;
	storageUnavailable: boolean;
	forgetDevice?: () => Promise<void>;
	unlock: (secret: string, remember: boolean) => Promise<void>;
	lockNow: () => void;
	signOut: (options?: { accountDeleted?: boolean }) => Promise<void>;
	/**
	 * Re-reads the identity and takes an already-unwrapped private key
	 * against it. Enrollment has one; so does a recovery reset, which ends
	 * holding the key it just re-wrapped. Named for what it does rather than
	 * for the first caller, which is what it was called until the second
	 * arrived.
	 */
	adoptPrivateKey: (privateKey: Uint8Array, remember: boolean) => Promise<void>;
	/** Applies the wrap from this tab's successful compare-and-set. */
	applyPassphraseRewrap?: (
		previous: IdentityResponse,
		replacement: Pick<SavedIdentity, "passphraseWrapped" | "passphraseSalt">,
	) => void;
	/** Re-opens and commitment-checks the caller's durable WDK wraps. */
	refreshWorkspaceKeys: () => Promise<void>;
	/** The active, verified key for invite/file encryption, or null while absent. */
	workspaceKey: (
		workspaceId: string,
		keyVersion?: number,
	) => Promise<WorkspaceKeyMaterial | null>;
	/** The same key without waiting, or undefined unless it is open right now. */
	activeKey: UnlockedKeys["activeKey"];
	/** Fast-invite handoff after its fragment has passed the commitment check. */
	cacheWorkspaceKey: (
		workspaceId: string,
		keyVersion: number,
		wdk: Uint8Array,
	) => void;
	/** Needed only to seal a fast-invite WDK to this user's own identity. */
	privateKey: () => Uint8Array;
	refresh: () => Promise<void>;
};

const KeyringContext = createContext<KeyringContextValue | null>(null);

// The keyring's expiry is evaluated on READ, deliberately (a timer that never
// fires in a backgrounded tab would leave a key readable past its max age).
// Nothing re-renders on its own: a timer checks at the deadline, and this poll
// covers a tab whose timers were throttled or asleep then.
const STATE_POLL_MS = 15_000;
// Members request grants while the granter is already open, and no synced row
// announces it, so an unlocked granter checks on the state poll's cadence.
const GRANT_POLL_MAX_MS = 5 * 60_000;
// workspaceKey waits on an in-flight pass, so a stalled request must not hold
// a file pick for longer than this.
const GRANT_PASS_TIMEOUT_MS = 20_000;
const CLOCK_ROLLBACK_TOLERANCE_MS = 5_000;

type WorkspaceKeyRead =
	| "pending"
	| "ready"
	| "offline"
	| "unavailable"
	| "reconciliation-failed";

export function KeyringProvider({
	userId,
	autoLockMinutes,
	storageScope,
	runtime = browserE2eRuntime,
	offlineOnly = false,
	privateWorkspaces = false,
	children,
}: {
	userId: string;
	autoLockMinutes: number | null;
	/** Server and verified account scope; changing it requires a keyed remount. */
	storageScope?: string;
	runtime?: E2eRuntime;
	/** Unlock-only surface while the browser is waiting for its live session. */
	offlineOnly?: boolean;
	/** True once the server said that it offers private workspaces. */
	privateWorkspaces?: boolean;
	children: ReactNode;
}) {
	// Declared before the session that closes over it: the closure is only
	// CALLED on unlock, so a later declaration happens to work, but it reads as
	// a use-before-define and the next edit to either is where that stops being
	// true.
	useEffect(() => {
		void recoverCiphertextStages(storageScope).catch((error) => {
			console.error("attachments: staging recovery failed", error);
		});
	}, [storageScope]);

	const browser = runtime === browserE2eRuntime;
	const browserAccount = browser ? userId : undefined;
	const scopeStore = useMemo(
		() => createDeviceStore(storageScope, browserAccount),
		[browserAccount, storageScope],
	);
	const offlineStore = useMemo(
		() => (browser ? createOfflineKeyStore(userId) : null),
		[browser, userId],
	);
	const [storageUnavailable, setStorageUnavailable] = useState(false);
	const [offlineKeyCount, setOfflineKeyCount] = useState(0);
	const offlinePref = useRef(autoLockMinutes);
	offlinePref.current = autoLockMinutes;
	const fetcher = useMemo<E2eFetcher>(
		() =>
			!browser
				? runtime.fetcher
				: async (input, init) => {
						const headers = new Headers(init?.headers);
						headers.set(E2E_ACCOUNT_HEADER, userId);
						try {
							return await runtime.fetcher(input, { ...init, headers });
						} catch (error) {
							if (error instanceof TypeError || isConnectionFailure(error)) {
								throw new ConnectionRequiredError(
									"Encryption server unavailable",
									{ cause: error },
								);
							}
							throw error;
						}
					},
		[browser, runtime, userId],
	);
	const deriver = useMemo(() => createDeriver(), []);
	useEffect(() => () => deriver.dispose(), [deriver]);

	const [heldKeys, setHeldKeys] = useState(0);
	// Built once. `autoLockMinutes` is applied through setAutoLockMinutes below
	// rather than by rebuilding on change: a rebuild drops the unlocked key, so
	// choosing a LONGER timeout would lock the user out -- the opposite of the
	// request. The initial max age is therefore the domain default and the
	// effect corrects it on the first commit.
	const keyring = useMemo(
		() =>
			createKeyring({
				now: () => Date.now(),
				maxAgeMs: autoLockMaxAgeMs(null),
				clockRollbackToleranceMs: browser
					? CLOCK_ROLLBACK_TOLERANCE_MS
					: undefined,
				clearDeviceStore: scopeStore.clearDeviceKey,
				onKeysChanged: () => setHeldKeys((count) => count + 1),
				derive: (secret, salt, version) =>
					deriver.derive(secret, salt, "passphrase", version),
			}),
		[browser, deriver, scopeStore],
	);
	const session = useMemo(
		() =>
			createSession(
				keyring,
				() => deviceId(undefined, storageScope),
				scopeStore,
				browserAccount !== undefined
					? {
							verify: async (bytes, identity) =>
								encodeBytes(await identityPublicKey(bytes)) ===
								identity.publicKey,
							canRemember: () => {
								const account = readOfflineAccount(true);
								return (
									!account ||
									(account.userId === browserAccount && !account.inactive)
								);
							},
							onStorageError: () => setStorageUnavailable(true),
						}
					: undefined,
			),
		[browserAccount, keyring, storageScope, scopeStore],
	);

	const [state, setState] = useState<KeyringState>("unenrolled");
	const [generation, setGeneration] = useState<number>();
	const [identity, setIdentity] = useState<IdentityResponse | null>(null);
	const [ready, setReady] = useState(false);
	const [available, setAvailable] = useState(true);
	const [lockedByTimeout, setLockedByTimeout] = useState(false);
	const [identityMode, setIdentityMode] = useState<
		"online" | "offline" | "unavailable"
	>(browser ? "unavailable" : "online");
	const [workspaceRead, setWorkspaceRead] = useState<WorkspaceKeyRead>(
		browser ? "pending" : "ready",
	);
	const keyRead = useRef(workspaceRead);
	const updateKeyRead = useCallback((read: WorkspaceKeyRead) => {
		keyRead.current = read;
		setWorkspaceRead(read);
	}, []);
	const [hasSavedCopy, setHasSavedCopy] = useState(false);
	const browserIdentity = useRef<SavedIdentity | null>(null);
	const offlineIdentity = useRef(false);
	const awaitingServer = useRef(false);
	const skipDeviceRestore = useRef(false);
	const ownWraps = useRef<OwnWorkspaceKey[] | null>(null);
	const offlineHydrated = useRef(false);
	const retired = useRef(false);
	const workspaceKeys = useRef<OwnWorkspaceKey[]>([]);
	const hydration = useRef<Promise<void> | null>(null);
	const hydrationAbort = useRef<AbortController | null>(null);
	const refreshAbort = useRef<AbortController | null>(null);
	const fulfilment = useRef<Promise<unknown> | null>(null);
	const fulfilmentAbort = useRef<AbortController | null>(null);
	const mounted = useRef(true);
	const [privateChanges, setPrivateChanges] = useState(0);
	const privateKeys = useMemo(
		() =>
			offlineStore &&
			createPrivateKeys({
				userId,
				keyring,
				fetcher,
				store: offlineStore,
				publicKey: () =>
					retired.current ? undefined : browserIdentity.current?.publicKey,
				offline: () => offlineIdentity.current,
				onChange: () => setPrivateChanges((count) => count + 1),
				onStorageError: () => setStorageUnavailable(true),
			}),
		[fetcher, keyring, offlineStore, userId],
	);
	useEffect(() => {
		const abortReads = () => {
			hydrationAbort.current?.abort();
			refreshAbort.current?.abort();
			fulfilmentAbort.current?.abort();
		};
		mounted.current = true;
		window.addEventListener("beforeunload", abortReads);
		window.addEventListener("pagehide", abortReads);
		return () => {
			mounted.current = false;
			abortReads();
			window.removeEventListener("beforeunload", abortReads);
			window.removeEventListener("pagehide", abortReads);
		};
	}, []);
	// Read in the poll, which must not re-subscribe every time the state moves.
	const previous = useRef<KeyringState>("unenrolled");
	const userLocked = useRef(false);

	const sync = useCallback(() => {
		const next = session.state();
		if (next !== previous.current) {
			// Ready -> locked with no lock-now in between is the max age firing.
			// The reason is stated where the user meets it rather than as a toast
			// they may have missed.
			if (previous.current === "ready" && next === "locked") {
				setLockedByTimeout(!userLocked.current);
				skipDeviceRestore.current = true;
			}
			if (next === "ready") setLockedByTimeout(false);
			userLocked.current = false;
			previous.current = next;
		}
		setState(next);
		setGeneration(keyring.generation());
	}, [keyring, session]);

	// Dropping an identity retires every operation started with its private key.
	const retireWorkspaceKeys = useCallback(() => {
		hydrationAbort.current?.abort();
		hydration.current = null;
		fulfilmentAbort.current?.abort();
		workspaceKeys.current = [];
		ownWraps.current = null;
		offlineHydrated.current = false;
		setOfflineKeyCount(0);
		privateKeys?.retire();
	}, [privateKeys]);

	const applyOwnWraps = useCallback(
		(rows: OwnWorkspaceKey[]) => {
			ownWraps.current = rows;
			offlineHydrated.current = false;
			// Remove lost keys even if a later decrypt or grant request fails.
			workspaceKeys.current = rows.filter((row) =>
				workspaceKeys.current.some(
					(old) =>
						row.workspaceId === old.workspaceId &&
						row.keyVersion === old.keyVersion &&
						row.commitment === old.commitment &&
						row.recipientPublicKey === old.recipientPublicKey,
				),
			);
			keyring.retainWdks(workspaceKeys.current);
			setOfflineKeyCount(workspaceKeys.current.length);
		},
		[keyring],
	);

	const suspendBrowserIdentity = useCallback(
		(mode: "unenrolled" | "unavailable", status?: number) => {
			userLocked.current = true;
			awaitingServer.current = true;
			if (previous.current === "ready") skipDeviceRestore.current = true;
			if (status === 401) setOfflineSession(userId, false);
			setHasSavedCopy(offlineStore?.read().kind === "saved");
			retireWorkspaceKeys();
			browserIdentity.current = null;
			offlineIdentity.current = false;
			updateKeyRead(mode === "unenrolled" ? "ready" : "pending");
			setIdentity(null);
			setAvailable(status !== 404);
			setIdentityMode(mode === "unenrolled" ? "online" : "unavailable");
			void session.adoptIdentity(userId, null, false);
			sync();
		},
		[offlineStore, retireWorkspaceKeys, session, sync, updateKeyRead, userId],
	);

	const hydrateWorkspaceKeys = useCallback(
		async (publicKey: string | null, refreshWhileLocked = false) => {
			if (!publicKey || retired.current) return;
			if (!refreshWhileLocked && keyring.state() !== "ready") return;
			if (hydration.current) return await hydration.current;
			// Reconcile fulfils requests too; never alongside the poll's pass.
			if (fulfilment.current) await fulfilment.current.catch(() => undefined);
			if (hydration.current) return await hydration.current;
			if (!mounted.current || retired.current) return;
			const controller = new AbortController();
			hydrationAbort.current = controller;
			const request: E2eFetcher = (input, init) =>
				fetcher(input, { ...init, signal: controller.signal });
			const run = (async () => {
				try {
					if (!offlineStore) {
						workspaceKeys.current = await reconcileWorkspaceKeys(
							keyring,
							userId,
							publicKey,
							request,
						);
						return;
					}
					const owner = browserIdentity.current;
					if (owner?.publicKey !== publicKey) return;
					const assertCurrent = () => {
						controller.signal.throwIfAborted();
						if (browserIdentity.current !== owner || retired.current)
							throw new DOMException("Key owner changed", "AbortError");
					};
					if (
						!offlineIdentity.current &&
						!refreshWhileLocked &&
						keyRead.current === "unavailable"
					)
						return;
					let offline =
						offlineIdentity.current ||
						(!refreshWhileLocked && keyRead.current === "offline");
					const useKnownWraps =
						!refreshWhileLocked && keyRead.current === "reconciliation-failed";
					if (!offline && !useKnownWraps) {
						try {
							const rows = await fetchOwnWorkspaceKeys(request);
							assertCurrent();
							awaitingServer.current = false;
							applyOwnWraps(rows);
							if (!offlineStore.write(owner, rows)) setStorageUnavailable(true);
						} catch (error) {
							assertCurrent();
							if (isKeyAccessRefusal(error)) {
								suspendBrowserIdentity("unavailable", error.status);
								return;
							}
							if (
								!(error instanceof ConnectionRequiredError) ||
								awaitingServer.current
							) {
								workspaceKeys.current = [];
								keyring.retainWdks([]);
								setOfflineKeyCount(0);
								updateKeyRead("unavailable");
								return;
							}
							const cached = offlineStore.read();
							if (
								cached.kind === "saved" &&
								cached.value.keys &&
								sameIdentity(cached.value.identity, owner)
							)
								applyOwnWraps(cached.value.keys);
							offline = true;
							updateKeyRead("offline");
						}
					}
					if (keyring.state() !== "ready") {
						if (!offline) updateKeyRead("ready");
						return;
					}
					const openedWith = keyring.privateKey();
					const boundKeyring = {
						privateKey: () => openedWith,
						putWdk(workspaceId: string, version: number, wdk: Uint8Array) {
							assertCurrent();
							if (keyring.privateKey() !== openedWith)
								throw new DOMException("Unlock changed", "AbortError");
							keyring.putWdk(workspaceId, version, wdk);
						},
						wdkFor: keyring.wdkFor,
					};
					const { loaded } = await openWorkspaceKeys(
						boundKeyring,
						userId,
						publicKey,
						ownWraps.current ?? [],
						offline || useKnownWraps ? undefined : request,
					);
					assertCurrent();
					if (keyring.privateKey() !== openedWith) return;
					keyring.retainWdks(loaded);
					workspaceKeys.current = loaded;
					setOfflineKeyCount(loaded.length);
					if (offline || useKnownWraps) {
						offlineHydrated.current = true;
						return;
					}

					const reconciled = await finishWorkspaceKeyReconciliation(
						boundKeyring,
						userId,
						publicKey,
						loaded,
						request,
					);
					assertCurrent();
					if (keyring.privateKey() !== openedWith) return;
					workspaceKeys.current = reconciled;
					if (reconciled.length > loaded.length) {
						const rows = await fetchOwnWorkspaceKeys(request);
						assertCurrent();
						applyOwnWraps(rows);
						if (!offlineStore.write(owner, rows)) setStorageUnavailable(true);
					}
					updateKeyRead("ready");
				} catch (error) {
					if (!mounted.current || controller.signal.aborted) return;
					if (offlineStore && isKeyAccessRefusal(error)) {
						suspendBrowserIdentity("unavailable", error.status);
						return;
					}
					if (offlineStore) {
						updateKeyRead(
							error instanceof ConnectionRequiredError
								? "offline"
								: "reconciliation-failed",
						);
						return;
					}
					// Never log response bodies or errors carrying decoded key bytes.
					if (!offlineStore)
						console.error("e2e: workspace key refresh failed", error);
				}
			})();
			hydration.current = run;
			try {
				await run;
			} finally {
				if (hydration.current === run) hydration.current = null;
				if (hydrationAbort.current === controller)
					hydrationAbort.current = null;
			}
		},
		[
			applyOwnWraps,
			fetcher,
			keyring,
			offlineStore,
			suspendBrowserIdentity,
			updateKeyRead,
			userId,
		],
	);

	const refresh = useCallback(async () => {
		if (retired.current) return;
		refreshAbort.current?.abort();
		const controller = new AbortController();
		refreshAbort.current = controller;
		try {
			const init = {
				credentials: "include",
				signal: controller.signal,
			} as const;
			if (!offlineStore) {
				const response = await fetcher("/api/e2e/identity", init);
				if (!response.ok) {
					setAvailable(response.status !== 404);
					setIdentity(null);
					await session.adoptIdentity(userId, null);
					return;
				}
				setAvailable(true);
				const body = (await response.json()) as IdentityResponse;
				setIdentity(body);
				await session.adoptIdentity(userId, body);
				await hydrateWorkspaceKeys(body.publicKey);
				return;
			}

			let next: SavedIdentity | null;
			let offline = offlineOnly;
			let response: Response | undefined;
			let body: unknown;
			if (!offlineOnly) {
				response = await fetcher("/api/e2e/identity", init).catch(
					(error: unknown) => {
						if (!(error instanceof ConnectionRequiredError)) throw error;
						offline = true;
						return undefined;
					},
				);
				controller.signal.throwIfAborted();
				if (response?.status === 200) {
					try {
						body = await response.json();
					} catch (error) {
						controller.signal.throwIfAborted();
						// A broken body stream is a lost connection, unlike invalid JSON.
						if (!(error instanceof TypeError)) throw error;
						offline = true;
					}
					controller.signal.throwIfAborted();
				}
			}
			const cached = offlineStore.read();
			const saved = cached.kind === "saved" ? cached.value : null;
			setHasSavedCopy(saved !== null);
			const previous = browserIdentity.current;
			if (offline) {
				if (awaitingServer.current || readOfflineAccount(true)?.inactive) {
					suspendBrowserIdentity("unavailable");
					return;
				}
				next = offlineOnly
					? (saved?.identity ?? null)
					: cached.kind === "forgotten"
						? null
						: (saved?.identity ?? previous ?? null);
				if (!next) {
					session.lockNow();
					setIdentity(null);
					setIdentityMode("offline");
					if (cached.kind === "unavailable") setStorageUnavailable(true);
					return;
				}
			} else {
				if (response?.status !== 200) {
					suspendBrowserIdentity("unavailable", response?.status);
					return;
				}
				if (
					body &&
					typeof body === "object" &&
					"enrolled" in body &&
					body.enrolled === false
				) {
					setOfflineSession(userId, true);
					suspendBrowserIdentity("unenrolled");
					return;
				}
				next = readSavedIdentity(body);
				if (!next) {
					suspendBrowserIdentity("unavailable");
					return;
				}
				setOfflineSession(userId, true);
			}

			const known = previous ?? saved?.identity ?? null;
			const identityChanged = known !== null && !sameIdentity(known, next);
			if (!offline && !offlineStore.dropOtherPrivate(next.publicKey))
				setStorageUnavailable(true);
			if (!sameIdentity(previous, next)) {
				sync();
				userLocked.current = true;
				retireWorkspaceKeys();
				if (identityChanged) skipDeviceRestore.current = true;
				if (!offline && known && known.publicKey !== next.publicKey) {
					if (cached.kind !== "forgotten" && !offlineStore.clear(false))
						setStorageUnavailable(true);
					await session.forgetDevice().catch(() => setStorageUnavailable(true));
				}
				controller.signal.throwIfAborted();
				browserIdentity.current = next;
				ownWraps.current =
					saved?.identity.publicKey === next.publicKey ? saved.keys : null;
				setIdentity(next);
				await session.adoptIdentity(
					userId,
					next,
					!skipDeviceRestore.current && cached.kind !== "forgotten",
				);
				controller.signal.throwIfAborted();
			}
			if (offlineIdentity.current !== offline || keyRead.current !== "ready") {
				hydrationAbort.current?.abort();
				hydration.current = null;
			}
			if (offline && saved?.keys && sameIdentity(saved.identity, next))
				applyOwnWraps(saved.keys);
			offlineIdentity.current = offline;
			sync();
			setIdentityMode(offline ? "offline" : "online");
			setAvailable(true);
			if (
				!offline &&
				cached.kind !== "forgotten" &&
				(((!saved || !sameIdentity(saved.identity, next)) &&
					!offlineStore.write(next, ownWraps.current)) ||
					!recordOfflineAccount(userId, offlinePref.current))
			)
				setStorageUnavailable(true);
			void privateKeys?.load();
			await hydrateWorkspaceKeys(next.publicKey, !offline);
		} catch (error) {
			if (!controller.signal.aborted) {
				if (offlineStore) {
					suspendBrowserIdentity("unavailable");
				} else {
					console.error(error);
					setIdentity(null);
				}
			}
		} finally {
			if (refreshAbort.current === controller) refreshAbort.current = null;
			if (!controller.signal.aborted) {
				setReady(true);
				sync();
			}
		}
	}, [
		applyOwnWraps,
		fetcher,
		hydrateWorkspaceKeys,
		offlineOnly,
		offlineStore,
		privateKeys,
		retireWorkspaceKeys,
		session,
		suspendBrowserIdentity,
		sync,
		userId,
	]);

	useEffect(
		() => privateKeys?.offer(privateWorkspaces),
		[privateKeys, privateWorkspaces],
	);

	useEffect(() => {
		void refresh();
		return () => refreshAbort.current?.abort();
	}, [refresh]);

	useEffect(() => {
		if (!offlineStore || offlineOnly) return;
		const reconnect = () => void refresh();
		const resumed = (event: PageTransitionEvent) => {
			if (event.persisted) reconnect();
		};
		window.addEventListener("online", reconnect);
		window.addEventListener("offline", reconnect);
		window.addEventListener("pageshow", resumed);
		return () => {
			window.removeEventListener("online", reconnect);
			window.removeEventListener("offline", reconnect);
			window.removeEventListener("pageshow", resumed);
		};
	}, [offlineOnly, offlineStore, refresh]);

	const retryKeys =
		(available || hasSavedCopy) &&
		(identityMode !== "online" || workspaceRead !== "ready");
	useEffect(() => {
		if (!offlineStore || offlineOnly || !retryKeys) return;
		const retry = connectionRetry(async () => {
			if (navigator.onLine && !refreshAbort.current) await refresh();
		}, window);
		return retry.stop;
	}, [offlineOnly, offlineStore, refresh, retryKeys]);

	// The retry above reads the private keys as well.
	const retryPrivate =
		!retryKeys && identity !== null && privateKeys?.status() === "unavailable";
	useEffect(() => {
		if (!offlineOnly && privateKeys && retryPrivate)
			return retryPrivateKeys(privateKeys);
	}, [offlineOnly, privateKeys, retryPrivate]);

	useEffect(() => {
		if (!offlineStore) return;
		const changed = (event: StorageEvent) => {
			if (event.key === OFFLINE_ACCOUNT_KEY) {
				const account = readOfflineAccount(true);
				if (!account || account.inactive || account.userId !== userId) {
					refreshAbort.current?.abort();
					suspendBrowserIdentity("unavailable");
				}
				return;
			}
			if (event.key === offlineStore.privateKey) {
				privateKeys?.adoptSaved();
				return;
			}
			if (event.key !== offlineStore.key && event.key !== null) return;
			const read = offlineStore.read();
			if (read.kind === "saved") {
				if (!sameIdentity(browserIdentity.current, read.value.identity))
					void refresh();
				else if (read.value.keys) {
					hydrationAbort.current?.abort();
					hydration.current = null;
					applyOwnWraps(read.value.keys);
					if (offlineIdentity.current || keyRead.current === "offline")
						void hydrateWorkspaceKeys(read.value.identity.publicKey);
				}
				return;
			}
			// A reset in a peer tab also retires stale reads and live material.
			refreshAbort.current?.abort();
			suspendBrowserIdentity("unavailable");
			if (!offlineOnly && navigator.onLine) void refresh();
		};
		window.addEventListener("storage", changed);
		return () => window.removeEventListener("storage", changed);
	}, [
		applyOwnWraps,
		hydrateWorkspaceKeys,
		offlineOnly,
		offlineStore,
		privateKeys,
		refresh,
		suspendBrowserIdentity,
		userId,
	]);

	useEffect(
		() => () => {
			hydrationAbort.current?.abort();
			refreshAbort.current?.abort();
			fulfilmentAbort.current?.abort();
			workspaceKeys.current = [];
			privateKeys?.retire();
			session.lockNow();
		},
		[privateKeys, session],
	);

	useEffect(() => {
		session.setAutoLockMinutes(autoLockMinutes);
		if (
			offlineStore &&
			!offlineOnly &&
			browserIdentity.current &&
			!offlineIdentity.current &&
			readOfflineAccount()?.userId === userId &&
			!recordOfflineAccount(userId, autoLockMinutes)
		)
			setStorageUnavailable(true);
		sync();
	}, [autoLockMinutes, offlineOnly, offlineStore, session, sync, userId]);

	useEffect(() => {
		if (browser) return watchIdleActivity(userId, keyring, sync);
	}, [browser, keyring, sync, userId]);

	// After the effect above, which applies a changed auto-lock time.
	// biome-ignore lint/correctness/useExhaustiveDependencies: A shorter time needs an earlier timer.
	useEffect(() => {
		if (state === "ready") return watchDeadline(keyring, sync);
	}, [autoLockMinutes, keyring, state, sync]);

	useEffect(() => {
		const timer = setInterval(sync, STATE_POLL_MS);
		return () => clearInterval(timer);
	}, [sync]);

	const publicKey = identity?.publicKey ?? null;
	useEffect(() => {
		if (
			state !== "ready" ||
			!publicKey ||
			identityMode !== "online" ||
			workspaceRead !== "ready"
		)
			return;
		// Versions this pass already sent to a full reconcile: one that still
		// cannot open them would only repeat the same failure every tick.
		const reloaded = new Set<string>();
		const run = async () => {
			if (
				keyring.state() !== "ready" ||
				hydration.current ||
				fulfilment.current
			)
				return;
			if (typeof navigator !== "undefined" && !navigator.onLine) return;
			const controller = new AbortController();
			fulfilmentAbort.current = controller;
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, GRANT_PASS_TIMEOUT_MS);
			const pass = fulfilPendingGrants(keyring, (input, init) =>
				fetcher(input, { ...init, signal: controller.signal }),
			);
			fulfilment.current = pass;
			const result = await pass
				.catch((error: unknown) => {
					if (timedOut) throw new Error("e2e: grant fulfilment timed out");
					if (controller.signal.aborted) return null;
					if (offlineStore && isKeyAccessRefusal(error)) {
						suspendBrowserIdentity("unavailable", error.status);
						return null;
					}
					if (offlineStore && error instanceof ConnectionRequiredError) {
						updateKeyRead("offline");
						return null;
					}
					throw error;
				})
				.finally(() => {
					clearTimeout(timer);
					if (fulfilment.current === pass) fulfilment.current = null;
					if (fulfilmentAbort.current === controller)
						fulfilmentAbort.current = null;
				});
			if (!result) return;
			const fresh = result.missing
				.map((row) => `${row.workspaceId}:${row.keyVersion}`)
				.filter((id) => !reloaded.has(id));
			if (fresh.length === 0) return;
			for (const id of fresh) reloaded.add(id);
			await hydrateWorkspaceKeys(publicKey);
		};
		// A hidden tab does not poll. Returning checks at once, unless failures
		// had backed the poll off: it then resumes at that delay.
		let poll: ReturnType<typeof startKeyPoll> | null = null;
		let resumeDelayMs = 0;
		const start = (initialDelayMs?: number) => {
			poll = startKeyPoll({
				intervalMs: STATE_POLL_MS,
				maxIntervalMs: GRANT_POLL_MAX_MS,
				initialDelayMs,
				run,
				onError: (error) => {
					if (mounted.current && !offlineStore)
						console.error("e2e: grant fulfilment failed", error);
				},
			});
		};
		const hidden = () => typeof document !== "undefined" && document.hidden;
		const onVisibility = () => {
			if (hidden()) {
				if (poll) {
					const delay = poll.nextDelayMs();
					resumeDelayMs = delay > STATE_POLL_MS ? delay : 0;
					poll.stop();
					poll = null;
				}
			} else if (!poll) start(resumeDelayMs);
		};
		if (!hidden()) start();
		if (typeof document !== "undefined")
			document.addEventListener("visibilitychange", onVisibility);
		return () => {
			if (typeof document !== "undefined")
				document.removeEventListener("visibilitychange", onVisibility);
			poll?.stop();
			fulfilmentAbort.current?.abort();
		};
	}, [
		fetcher,
		hydrateWorkspaceKeys,
		identityMode,
		keyring,
		offlineStore,
		publicKey,
		state,
		suspendBrowserIdentity,
		updateKeyRead,
		workspaceRead,
	]);

	const activeKey = useCallback<UnlockedKeys["activeKey"]>(
		(workspaceId) => {
			if (retired.current) return undefined;
			const row = [
				...workspaceKeys.current,
				...(privateKeys?.opened() ?? []),
			].find((key) => key.active && key.workspaceId === workspaceId);
			const wdk = row && keyring.wdkFor(workspaceId, row.keyVersion);
			return wdk && { keyVersion: row.keyVersion, wdk };
		},
		[keyring, privateKeys],
	);

	const key = useCallback<OpenKeys["key"]>(
		(workspaceId, keyVersion) =>
			retired.current ? undefined : keyring.wdkFor(workspaceId, keyVersion),
		[keyring],
	);

	// The keys themselves are not state, so their changes are counted. The
	// generation changes when a lock and an unlock are rendered as one.
	const withdraw = useRef<() => void>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: New keys must be announced again.
	useLayoutEffect(() => {
		const previous = withdraw.current;
		withdraw.current =
			state === "ready"
				? provideUnlockedKeys({
						userId,
						activeKey,
						key,
						generation: () =>
							retired.current ? undefined : keyring.generation(),
						privateKeys: {
							status: (workspaceId) =>
								privateKeys?.statusOf(workspaceId) ?? "settled",
							want: (workspaceIds) => privateKeys?.want(workspaceIds),
							retry: () => void privateKeys?.load(true),
						},
					})
				: undefined;
		// Only now: no keys in between would read as a lock and close all text.
		previous?.();
	}, [
		activeKey,
		generation,
		heldKeys,
		key,
		keyring,
		offlineKeyCount,
		privateChanges,
		privateKeys,
		state,
		userId,
	]);
	useLayoutEffect(() => () => withdraw.current?.(), []);

	const privateKeyCount = privateKeys?.opened().length ?? 0;
	const openedKeyCount =
		state === "ready" ? offlineKeyCount + privateKeyCount : 0;
	const privateOffline =
		state === "ready" && identityMode === "offline" && privateKeyCount > 0;
	const value = useMemo<KeyringContextValue>(
		() => ({
			runtime,
			state:
				identityMode === "unavailable" ||
				(identityMode === "offline" && !identity)
					? "unavailable"
					: state,
			ready,
			available,
			identity,
			lockedByTimeout,
			offline: offlineOnly || identityMode === "offline",
			offlineKeyCount: openedKeyCount,
			privateOffline,
			workspaceKeysUnavailable:
				workspaceRead === "unavailable" ||
				workspaceRead === "reconciliation-failed",
			hasSavedCopy,
			storageUnavailable,
			forgetDevice: offlineStore
				? async () => {
						const online =
							!offlineOnly && !offlineIdentity.current && navigator.onLine;
						refreshAbort.current?.abort();
						suspendBrowserIdentity("unavailable");
						const cleared = offlineStore.clear();
						if (cleared) setHasSavedCopy(false);
						try {
							await session.forgetDevice();
							if (!cleared)
								throw new Error("Offline storage could not be cleared");
						} catch (error) {
							setStorageUnavailable(true);
							throw error;
						} finally {
							if (online) await refresh();
						}
					}
				: undefined,
			async unlock(secret, remember) {
				const owner = browserIdentity.current;
				if (offlineStore && (!owner || owner !== identity || retired.current))
					throw new KeyringError("stale", "No current identity to unlock");
				try {
					await session.unlock(secret, remember);
					if (offlineStore && browserIdentity.current !== owner)
						throw new KeyringError("stale", "Unlock was retired");
					skipDeviceRestore.current = false;
					offlineHydrated.current = false;
					if (
						offlineStore &&
						browserIdentity.current &&
						!offlineIdentity.current &&
						(!offlineStore.write(
							browserIdentity.current,
							ownWraps.current,
							true,
						) ||
							!recordOfflineAccount(userId, offlinePref.current))
					)
						setStorageUnavailable(true);
					privateKeys?.unlocked();
					if (offlineStore?.read().kind === "saved") setHasSavedCopy(true);
					await hydrateWorkspaceKeys(identity?.publicKey ?? null);
				} finally {
					sync();
				}
			},
			lockNow() {
				userLocked.current = true;
				skipDeviceRestore.current = true;
				session.lockNow();
				sync();
			},
			async signOut({ accountDeleted = false } = {}) {
				retired.current = true;
				refreshAbort.current?.abort();
				retireWorkspaceKeys();
				const clearBrowserKeys = async () => {
					if (!offlineStore) return;
					const cleared = offlineStore.clear();
					if (!clearOfflineAccount(userId) || !cleared)
						setStorageUnavailable(true);
					await session.signOut().catch(() => setStorageUnavailable(true));
				};
				try {
					if (offlineStore) {
						userLocked.current = true;
						skipDeviceRestore.current = true;
						session.lockNow();
						sync();
						if (accountDeleted) await clearBrowserKeys();
					} else await session.signOut();
					await runtime.signOut(
						offlineStore && !accountDeleted ? clearBrowserKeys : undefined,
					);
				} catch (error) {
					if (!accountDeleted || !offlineStore) {
						retired.current = false;
						if (offlineStore) void refresh();
					}
					throw error;
				} finally {
					sync();
				}
			},
			async adoptPrivateKey(privateKey, remember) {
				if (offlineOnly || retired.current) {
					if (offlineStore)
						throw new KeyringError("stale", "Identity cannot be refreshed");
					return;
				}
				const response = await fetcher("/api/e2e/identity", {
					credentials: "include",
				});
				if (offlineStore ? response.status !== 200 : !response.ok) {
					if (offlineStore) {
						if (mounted.current && !retired.current)
							suspendBrowserIdentity("unavailable", response.status);
						throw new Error("Identity request failed");
					}
					return;
				}
				const data = response.json();
				const body = (await (offlineStore
					? data.catch(() => null)
					: data)) as IdentityResponse;
				if (!mounted.current || retired.current) return;
				if (offlineStore) {
					const next = readSavedIdentity(body);
					if (!next) {
						suspendBrowserIdentity("unavailable");
						throw new Error("Server encryption identity is unavailable");
					}
					if (
						encodeBytes(await identityPublicKey(privateKey)) !== next.publicKey
					)
						throw new Error("Server encryption identity changed");
					if (!mounted.current || retired.current) return;
					refreshAbort.current?.abort();
					retireWorkspaceKeys();
					const cached = offlineStore.read();
					if (
						cached.kind === "saved" &&
						cached.value.identity.publicKey === next.publicKey
					)
						ownWraps.current = cached.value.keys;
					browserIdentity.current = next;
					setOfflineSession(userId, true);
					setIdentity(next);
					setAvailable(true);
					offlineIdentity.current = false;
					if (
						!offlineStore.write(next, ownWraps.current, true) ||
						!offlineStore.dropOtherPrivate(next.publicKey) ||
						!recordOfflineAccount(userId, offlinePref.current)
					)
						setStorageUnavailable(true);
					setHasSavedCopy(offlineStore.read().kind === "saved");
				} else setIdentity(body);
				await session.enrolled(userId, body, privateKey, remember);
				skipDeviceRestore.current = false;
				if (offlineStore) {
					sync();
					setIdentityMode("online");
				}
				void privateKeys?.load();
				await hydrateWorkspaceKeys(body.publicKey, !!offlineStore);
				if (!offlineStore) sync();
			},
			applyPassphraseRewrap: offlineStore
				? (previousIdentity, replacement) => {
						const current = browserIdentity.current;
						if (
							!current ||
							!sameIdentity(current, previousIdentity) ||
							retired.current
						)
							return;
						const next = { ...current, ...replacement };
						refreshAbort.current?.abort();
						hydrationAbort.current?.abort();
						hydration.current = null;
						browserIdentity.current = next;
						session.rewrap(userId, next);
						setIdentity(next);
						if (!offlineStore.write(next, ownWraps.current))
							setStorageUnavailable(true);
						sync();
					}
				: undefined,
			async refreshWorkspaceKeys() {
				await hydrateWorkspaceKeys(identity?.publicKey ?? null);
			},
			async workspaceKey(workspaceId, keyVersion) {
				if (keyring.state() !== "ready") return null;
				if (
					!offlineStore ||
					(!offlineIdentity.current && keyRead.current === "ready") ||
					!offlineHydrated.current
				)
					await hydrateWorkspaceKeys(identity?.publicKey ?? null);
				const row = workspaceKeys.current.find(
					(candidate) =>
						candidate.workspaceId === workspaceId &&
						(keyVersion === undefined
							? candidate.active
							: candidate.keyVersion === keyVersion),
				);
				if (!row) return null;
				const wdk = keyring.wdkFor(row.workspaceId, row.keyVersion);
				return wdk
					? {
							workspaceId: row.workspaceId,
							keyVersion: row.keyVersion,
							commitment: row.commitment,
							wdk,
						}
					: null;
			},
			activeKey,
			cacheWorkspaceKey(workspaceId, keyVersion, wdk) {
				keyring.putWdk(workspaceId, keyVersion, wdk);
			},
			privateKey: keyring.privateKey,
			refresh,
			userId,
		}),
		[
			activeKey,
			available,
			fetcher,
			hasSavedCopy,
			identity,
			identityMode,
			hydrateWorkspaceKeys,
			keyring,
			lockedByTimeout,
			offlineOnly,
			offlineStore,
			openedKeyCount,
			privateKeys,
			privateOffline,
			ready,
			refresh,
			retireWorkspaceKeys,
			runtime,
			session,
			state,
			storageUnavailable,
			suspendBrowserIdentity,
			sync,
			userId,
			workspaceRead,
		],
	);

	return (
		<KeyringContext.Provider value={value}>{children}</KeyringContext.Provider>
	);
}

export function useKeyring(): KeyringContextValue {
	const value = useContext(KeyringContext);
	if (!value) throw new Error("useKeyring: no KeyringProvider above this tree");
	return value;
}
