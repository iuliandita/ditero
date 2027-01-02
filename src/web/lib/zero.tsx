import { ZeroProvider } from "@rocicorp/zero/react";
import type { ReactNode } from "react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { m } from "../../paraglide/messages.js";
import { ConnectionRequired } from "../components/ConnectionRequired.tsx";
import { PrivateRowsProvider } from "../components/private/PrivateRowsProvider.tsx";
import { ShellSkeleton } from "../components/shell/AppSkeleton.tsx";
import { EarlierEditsNotice } from "../components/shell/EarlierEditsNotice.tsx";
import { Button } from "../components/ui/button.tsx";
import { PrivateKarmaEventsProvider } from "../hooks/useKarma.ts";
import { ConnectionRequiredError } from "./connection-required.ts";
import {
	discardDamagedCopy,
	type EarlierEditsScan,
	holdsPrivateEdits,
	readEarlierUnsyncedEdits,
	scanOnceOpen,
	withoutCopies,
} from "./earlier-edits.ts";
import { createExportBoundary } from "./export-boundary.ts";
import { saveEditsPromptly, warnBeforeUnload } from "./local-saves.ts";
import { markPrivateEdits, privateEditsMarked } from "./private-edit-marker.ts";
import { createPrivateQueue, type PrivateQueue } from "./private-edit-queue.ts";
import {
	createRefusedEdits,
	type PrivateRefusedEdit,
	type RefusedEdits,
} from "./refused-edits.ts";
import { answerReplicaRemoval } from "./replica-peers.ts";
import {
	createSyncTracker,
	refuseUnsavedOfflineEdits,
	type SyncTracker,
	type TextKind,
	trackMutations,
	watchQueuedEdits,
} from "./sync-status.ts";
import { watchZeroAuth } from "./zero-auth.ts";
import { createZeroClient, type ZeroClient } from "./zero-client.ts";
import {
	createAfterZeroRetirement,
	isZeroClientOwnerActive,
	onlyPageWithReplica,
	privateEditsElsewhere,
	registerZeroClient,
	retirementErrorMessage,
	retireZeroClients,
	ZeroRetirementError,
} from "./zero-lifecycle.ts";
import {
	browserZeroRuntime,
	type ZeroRuntime,
	zeroStorageScope,
} from "./zero-runtime.ts";

const SyncEndpointContext = createContext<string | null>(null);
export function useSyncEndpoint(): string | null {
	return useContext(SyncEndpointContext);
}

const SyncTrackerContext = createContext<SyncTracker | null>(null);
const ExportBoundaryContext = createContext<ReturnType<
	typeof createExportBoundary
> | null>(null);

export function useExportBoundary() {
	const boundary = useContext(ExportBoundaryContext);
	if (!boundary) throw new Error("useExportBoundary outside AppZeroProvider");
	return boundary;
}

const RefusedEditsContext = createContext<RefusedEdits | null>(null);
// Null where the host cannot reach the list; see ZeroRuntime.
export function useRefusedEditsStore(): RefusedEdits | null {
	return useContext(RefusedEditsContext);
}

const PrivateRefusedEditsContext =
	createContext<RefusedEdits<PrivateRefusedEdit> | null>(null);
// Null unless private workspaces are enabled.
export function usePrivateRefusedEditsStore(): RefusedEdits<PrivateRefusedEdit> | null {
	return useContext(PrivateRefusedEditsContext);
}

const PrivateQueueContext = createContext<PrivateQueue | null>(null);
export function usePrivateQueue(): PrivateQueue {
	const queue = useContext(PrivateQueueContext);
	if (!queue) throw new Error("usePrivateQueue outside AppZeroProvider");
	return queue;
}

export function useSyncTracker(): SyncTracker {
	const tracker = useContext(SyncTrackerContext);
	if (!tracker) throw new Error("useSyncTracker outside AppZeroProvider");
	return tracker;
}

// This server would refuse the private edits that wait here, and they would be
// lost with the refusal.
class PrivateSyncBlockedError extends Error {}

// Only a device that made private edits is kept from syncing by mere doubt.
async function refuseWaitingPrivateEdits(userID: string): Promise<void> {
	const waiting = [await privateEditsElsewhere(userID)];
	// Read after that, as a tab that has just closed may have set it.
	const marked = privateEditsMarked(userID);
	if (marked !== false && !waiting[0])
		waiting.push(await holdsPrivateEdits(userID));
	if (waiting.includes(true) || (marked && waiting.includes(undefined)))
		throw new PrivateSyncBlockedError("Private edits wait on this device");
}

const OTHER_ANSWER_MS = 5_000;

// Like Promise.all, but a lost connection is only reported once the other request
// had its chance: the server may have refused the account there.
async function bothAnswers<A, B>(
	first: Promise<A>,
	second: Promise<B>,
): Promise<[A, B]> {
	try {
		return await Promise.all([first, second]);
	} catch (error) {
		if (!(error instanceof ConnectionRequiredError)) throw error;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<[]>((resolve) => {
			timer = setTimeout(() => resolve([]), OTHER_ANSWER_MS);
		});
		const answers = await Promise.race([
			Promise.allSettled([first, second]),
			late,
		]);
		clearTimeout(timer);
		for (const answer of answers)
			if (
				answer.status === "rejected" &&
				!(answer.reason instanceof ConnectionRequiredError)
			)
				throw answer.reason;
		throw error;
	}
}

export function AppZeroProvider({
	userID,
	runtime = browserZeroRuntime,
	children,
	connectionFallback,
	onPrivateWorkspaces,
}: {
	userID: string;
	runtime?: ZeroRuntime;
	children: ReactNode;
	connectionFallback?: ReactNode;
	/** Told at every start whether the server offers private workspaces. */
	onPrivateWorkspaces?: (offered: boolean) => void;
}) {
	const [client, setClient] = useState<{
		zero: ZeroClient;
		endpoint: string;
		runtime: ZeroRuntime;
		storageFailure: () => { inMemory: boolean } | undefined;
		tracker: SyncTracker;
		refusedEdits: RefusedEdits | null;
		privateRefusedEdits: RefusedEdits<PrivateRefusedEdit> | null;
		exportBoundary: ReturnType<typeof createExportBoundary>;
		privateQueue: PrivateQueue;
	} | null>(null);
	const [earlierEdits, setEarlierEdits] = useState<{
		zero: ZeroClient;
		scan: EarlierEditsScan;
	} | null>(null);
	// Kept apart from the scan, which may still be adding to its result.
	const [deletedCopies, setDeletedCopies] = useState<string[]>([]);
	const [startupFailed, setStartupFailed] = useState(false);
	const [connectionFailed, setConnectionFailed] = useState(false);
	const initializing = useRef(false);
	const [startupSaveFailed, setStartupSaveFailed] = useState(false);
	const [retirementError, setRetirementError] = useState<unknown>(null);
	const [startupAttempt, setStartupAttempt] = useState(0);
	const [retrying, setRetrying] = useState(false);
	const retryPending = useRef(false);

	const retryStartup = useCallback(async () => {
		if (retryPending.current || initializing.current) return;
		retryPending.current = true;
		setRetrying(true);
		try {
			// The client that reads offline stays until the server has answered.
			await retireZeroClients({ keepReaders: connectionFailed });
			if (!connectionFailed) setStartupFailed(false);
			setStartupAttempt((n) => n + 1);
		} catch (error) {
			setRetirementError(error);
			setStartupFailed(true);
			setStartupSaveFailed(true);
			setConnectionFailed(false);
		} finally {
			retryPending.current = false;
			setRetrying(false);
		}
	}, [connectionFailed]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: An explicit retry must restart initialization even when the account is unchanged.
	useEffect(() => {
		let owner: ReturnType<typeof registerZeroClient> | undefined;
		let stopAuthRefresh: (() => void) | undefined;
		let stopConnectionWatch: (() => void) | undefined;
		let stopQueueWatch: (() => void) | undefined;
		let stopExportWatch: (() => void) | undefined;
		let stopPrivateWatch: (() => void) | undefined;
		let stopRefusedWatch: (() => void) | undefined;
		let exportBoundary: ReturnType<typeof createExportBoundary> | undefined;
		let cancelled = false;
		const stopAnswering = answerReplicaRemoval(userID, () => {
			// The reload takes a moment; nothing may start until then.
			cancelled = true;
			window.location.reload();
		});
		initializing.current = true;
		void (async () => {
			const storageScope = zeroStorageScope(runtime);
			await runtime.bootstrap();
			const [config, token] = await bothAnswers(
				runtime.fetchConfig(),
				runtime.getAuth(userID),
			);
			if (cancelled) return;
			if (connectionFailed) {
				// Takes the offline lists off the screen; their client closes below.
				setStartupFailed(false);
				setConnectionFailed(false);
			}
			const privateWorkspaces =
				runtime.kind === "browser" && config.privateWorkspaces === true;
			const created = await createAfterZeroRetirement(
				userID,
				() => {
					const tracker = createSyncTracker();
					const source = runtime.refusedEdits?.(userID);
					const refusedEdits = source ? createRefusedEdits(source) : null;
					const privateSource = privateWorkspaces
						? runtime.privateRefusedEdits?.(userID)
						: undefined;
					const privateRefusedEdits = privateSource
						? createRefusedEdits(privateSource)
						: null;
					const loadRefused = () => {
						void refusedEdits?.load();
						void privateRefusedEdits?.load();
					};
					let storageFailure: { inMemory: boolean } | undefined;
					const instance = createZeroClient({
						userID,
						token,
						cacheURL: config.zeroURL,
						privateWorkspaces,
						storageKey: storageScope,
						onStorageFailure: (failure, inMemory) => {
							storageFailure = { inMemory };
							console.error("Zero local storage failed", failure);
							tracker.setStorageFailed();
						},
						onLocalDamage: tracker.setStorageFailed,
					});
					// First, so the other wrappers' refusals are never counted as edits.
					const saves = saveEditsPromptly(instance, (unsaved) =>
						warnBeforeUnload(instance, unsaved > 0),
					);
					let privateQueue!: PrivateQueue;
					owner = registerZeroClient(
						userID,
						instance,
						() => {
							saves.stop();
							stopAuthRefresh?.();
							stopConnectionWatch?.();
							stopQueueWatch?.();
							stopExportWatch?.();
							stopPrivateWatch?.();
							stopRefusedWatch?.();
							exportBoundary?.dispose();
						},
						() => cancelled,
						{
							storageFailed: () => tracker.getSnapshot().storageFailed,
							pendingMutations: () => instance.pendingMutations(),
						},
						(mutate) => {
							privateQueue = createPrivateQueue({
								userId: userID,
								mutate,
								isStored: (args) => instance.hasStoredMutation(args),
								mark: () => privateWorkspaces && markPrivateEdits(userID),
							});
							return privateQueue;
						},
					);
					trackMutations(instance, tracker);
					// Zero and the sync status do not know about these yet.
					const unwatchPrivate = privateQueue.subscribe(() => {
						const { pending, unsent } = privateQueue.getSnapshot();
						tracker.setUnsent(unsent);
						warnBeforeUnload(privateQueue, pending > 0);
					});
					stopPrivateWatch = () => {
						unwatchPrivate();
						warnBeforeUnload(privateQueue, false);
					};
					const boundary = createExportBoundary({
						userID,
						storageScope,
						clientID: instance.clientID,
						queued: privateQueue,
						isConnected: () =>
							!cancelled &&
							navigator.onLine &&
							instance.connection.state.current.name === "connected",
					});
					exportBoundary = boundary;
					const mutate = instance.mutate as (...args: unknown[]) => {
						client: Promise<unknown>;
						server: Promise<unknown>;
					};
					const guarded = (...args: unknown[]) =>
						boundary.wrapMutation(() => mutate(...args));
					Object.assign(guarded, mutate);
					Object.defineProperty(instance, "mutate", { value: guarded });
					refuseUnsavedOfflineEdits(
						instance,
						tracker,
						() =>
							navigator.onLine &&
							instance.connection.state.current.name === "connected",
					);
					const refreshExport = () => {
						boundary.refreshJournal();
						boundary.connectionChanged();
					};
					window.addEventListener("storage", refreshExport);
					window.addEventListener("offline", refreshExport);
					stopExportWatch = () => {
						window.removeEventListener("storage", refreshExport);
						window.removeEventListener("offline", refreshExport);
					};
					const isConnected = () =>
						instance.connection.state.current.name === "connected";
					const queue = watchQueuedEdits(instance, tracker, isConnected, () => {
						if (isConnected()) loadRefused();
					});
					const listRefusals = <Edit extends { id: string }>(
						kind: TextKind,
						list: RefusedEdits<Edit>,
					) =>
						tracker.onTextRefused(kind, () => {
							void list.load().then(() => {
								const { edits, failed } = list.getSnapshot();
								if (!failed && edits?.length) tracker.textRefusalListed(kind);
							});
						});
					if (refusedEdits) listRefusals("standard", refusedEdits);
					if (privateRefusedEdits) listRefusals("private", privateRefusedEdits);
					if (refusedEdits || privateRefusedEdits) {
						const onVisible = () => {
							if (document.visibilityState !== "visible" || !isConnected())
								return;
							refusedEdits?.loadIfStale();
							privateRefusedEdits?.loadIfStale();
						};
						document.addEventListener("visibilitychange", onVisible);
						stopRefusedWatch = () => {
							document.removeEventListener("visibilitychange", onVisible);
							refusedEdits?.stop();
							privateRefusedEdits?.stop();
						};
					}
					queue.check();
					stopQueueWatch = queue.stop;
					stopConnectionWatch = instance.connection.state.subscribe((state) => {
						if (state.name === "connected") {
							tracker.connected();
							queue.check();
							loadRefused();
						}
						boundary.connectionChanged();
					});
					stopAuthRefresh = watchZeroAuth(
						instance,
						() => runtime.getAuth(userID),
						undefined,
						{
							onSessionExpired: tracker.setSessionExpired,
							onAuthRejected: tracker.setAuthRejected,
						},
					);
					return {
						zero: instance,
						storageFailure: () => storageFailure,
						tracker,
						refusedEdits,
						privateRefusedEdits,
						exportBoundary: boundary,
						privateQueue,
						endpoint: config.zeroURL,
					};
				},
				() => cancelled,
				{
					privateEdits: privateWorkspaces,
					check: () =>
						runtime.kind === "browser" && !privateWorkspaces
							? refuseWaitingPrivateEdits(userID)
							: undefined,
				},
			);
			if (created && !cancelled) {
				setStartupFailed(false);
				setConnectionFailed(false);
				setClient({ ...created, runtime });
				onPrivateWorkspaces?.(created.zero.context?.privateWorkspaces === true);
				void onlyPageWithReplica(userID)
					.then((alone) =>
						scanOnceOpen(
							created.zero,
							created.storageFailure,
							(scan) => {
								if (cancelled) return;
								if (scan.listDamaged) created.tracker.setListDamaged();
								setEarlierEdits({ zero: created.zero, scan });
							},
							{ alone },
						),
					)
					.catch((error: unknown) => {
						console.error("Checking earlier unsynced edits failed", error);
					});
			}
		})()
			.catch(async (error: unknown) => {
				let saveFailed = error instanceof ZeroRetirementError;
				let saveError = error;
				if (owner) {
					try {
						await owner.retire();
					} catch (retirementError) {
						saveFailed = true;
						saveError = retirementError;
					}
				}
				if (!cancelled) {
					console.error("Zero startup failed", error);
					setStartupFailed(true);
					setStartupSaveFailed(saveFailed);
					setRetirementError(saveError);
					setConnectionFailed(
						!saveFailed && error instanceof ConnectionRequiredError,
					);
				}
			})
			.finally(() => {
				if (!cancelled) initializing.current = false;
			});
		return () => {
			cancelled = true;
			stopAnswering();
			void owner?.retire().catch((error: unknown) => {
				console.error("Zero retirement failed", error);
			});
			setClient(null);
		};
	}, [userID, runtime, startupAttempt]);

	const recoveryOwner = useRef<{ runtime: ZeroRuntime; userID: string } | null>(
		null,
	);
	useLayoutEffect(() => {
		recoveryOwner.current = { runtime, userID };
		return () => {
			recoveryOwner.current = null;
		};
	}, [runtime, userID]);
	const isRecoveryCurrent = useCallback(
		() =>
			client !== null &&
			client.runtime === recoveryOwner.current?.runtime &&
			client.zero.userID === recoveryOwner.current?.userID &&
			isZeroClientOwnerActive(client.zero),
		[client],
	);
	const unopened =
		earlierEdits?.zero === client?.zero && earlierEdits?.scan.unopened;
	const loadRecovery = useCallback(
		(signal: AbortSignal) => {
			if (!client || !isRecoveryCurrent())
				return Promise.reject(new Error("Local recovery owner changed"));
			return readEarlierUnsyncedEdits(client.zero.idbName, {
				inMemory:
					client.storageFailure()?.inMemory ?? unopened === client.zero.idbName,
				signal,
			});
		},
		[client, isRecoveryCurrent, unopened],
	);

	if (startupFailed && connectionFailed)
		return (
			<ConnectionRequired onRetry={retryStartup}>
				{connectionFallback}
			</ConnectionRequired>
		);
	if (startupFailed)
		return (
			<main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6">
				<p role="alert">
					{startupSaveFailed
						? retirementErrorMessage(retirementError)
						: retirementError instanceof PrivateSyncBlockedError
							? m.private_sync_blocked()
							: m.mutation_failed()}
				</p>
				<Button disabled={retrying} onClick={() => void retryStartup()}>
					{m.action_retry()}
				</Button>
			</main>
		);
	if (!client) return <ShellSkeleton />;
	const scan =
		client.runtime === runtime &&
		client.zero.userID === userID &&
		earlierEdits?.zero === client.zero
			? withoutCopies(earlierEdits.scan, deletedCopies)
			: undefined;
	const damaged = scan?.damaged?.names;
	const pickLocalFile =
		runtime.kind === "native" ? runtime.pickLocalFile : undefined;
	return (
		<ZeroProvider zero={client.zero}>
			{scan && (scan.found.length > 0 || scan.incomplete || damaged) && (
				<EarlierEditsNotice
					key={client.zero.clientID}
					scan={scan}
					recovery={{
						userId: userID,
						load: loadRecovery,
						isCurrent: isRecoveryCurrent,
						canDownload: runtime.kind === "browser" || !!pickLocalFile,
						pickFile: pickLocalFile,
					}}
					onDiscardDamaged={
						damaged &&
						(async () => {
							const alone = await onlyPageWithReplica(userID);
							for (const name of damaged) {
								await discardDamagedCopy(name, alone);
								setDeletedCopies((current) => [...current, name]);
							}
						})
					}
					onDismiss={() => setEarlierEdits(null)}
				/>
			)}
			<SyncTrackerContext.Provider value={client.tracker}>
				<ExportBoundaryContext.Provider value={client.exportBoundary}>
					<SyncEndpointContext.Provider value={client.endpoint}>
						<RefusedEditsContext.Provider value={client.refusedEdits}>
							<PrivateRefusedEditsContext.Provider
								value={client.privateRefusedEdits}
							>
								<PrivateQueueContext.Provider value={client.privateQueue}>
									{client.zero.context?.privateWorkspaces ? (
										<PrivateKarmaEventsProvider>
											<PrivateRowsProvider>{children}</PrivateRowsProvider>
										</PrivateKarmaEventsProvider>
									) : (
										children
									)}
								</PrivateQueueContext.Provider>
							</PrivateRefusedEditsContext.Provider>
						</RefusedEditsContext.Provider>
					</SyncEndpointContext.Provider>
				</ExportBoundaryContext.Provider>
			</SyncTrackerContext.Provider>
		</ZeroProvider>
	);
}
