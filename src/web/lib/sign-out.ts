import { createDeviceStore } from "./e2e/device-store.ts";
import {
	clearOfflineAccount,
	createOfflineKeyStore,
} from "./e2e/offline-store.ts";
import {
	type AccountDatabase,
	accountDatabases,
	databaseScope,
	eraseDatabase,
	forgetDamagedCopy,
	mayHoldUnsyncedEdits,
} from "./earlier-edits.ts";
import { withPeersClosed } from "./replica-peers.ts";
import {
	currentReplica,
	discardZeroClients,
	dropMemoryReplicas,
	duringReplicaRemoval,
	hasUnsyncedEdits,
	liveClientIDs,
	openPrivateQueues,
	runAfterZeroRetirement,
} from "./zero-lifecycle.ts";

const NOTICE = "ditero:data-kept";

// Used by the browser's account-switch routes that have no mounted keyring.
export async function clearBrowserEncryptionAccount(
	userId: string,
): Promise<void> {
	const cleared = createOfflineKeyStore(userId).clear();
	if (!clearOfflineAccount(userId) || !cleared)
		console.error("Could not clear offline encryption keys");
	await createDeviceStore(undefined, userId)
		.clearDeviceKey()
		.catch(() => {
			console.error("Could not clear the remembered encryption key");
		});
}

// A native app keeps every server's replicas in one place, and two servers can
// share a user ID, so the replica opened last decides the scope. A browser
// origin has one server; there, a page that opened none covers the account.
function replicasOf(userID: string): Promise<AccountDatabase[]> {
	const scope = databaseScope(currentReplica(userID) ?? "");
	return accountDatabases(userID, scope);
}

// Whether signing out now could strand edits: in a running client, or saved by
// a client that is gone, such as a closed tab or an earlier app version. A
// reload leaves the previous page's edits behind until this one confirms them.
export async function hasUnsyncedReplicas(
	userID: string,
	graceMs = 2_000,
): Promise<boolean> {
	const deadline = Date.now() + graceMs;
	if (await hasUnsyncedEdits(graceMs)) return true;
	try {
		for (;;) {
			const running = liveClientIDs();
			const databases = await replicasOf(userID);
			const unsynced = await Promise.all(
				databases.map((database) => mayHoldUnsyncedEdits(database, running)),
			);
			if (!unsynced.includes(true)) return false;
			if (Date.now() >= deadline || globalThis.navigator?.onLine === false)
				return true;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	} catch (error) {
		// Never a reason to stay signed in: the removal keeps what it cannot read.
		console.error("Looking for unsynced edits failed", error);
		return false;
	}
}

// Empties the account's replicas in this browser and reports whether any data
// may be left. Ones holding edits the server never confirmed stay unless
// `discardEdits` is set. The empty databases are left for Zero to collect:
// deleting one could take edits a new client has just saved. Never rejects: by
// now the sign-out has happened.
export async function removeLocalReplicas(
	userID: string,
	discardEdits = false,
): Promise<{ dataKept: boolean }> {
	try {
		const removal = async () => {
			// First: the browser may refuse to open any database below.
			await dropMemoryReplicas(userID);
			return withPeersClosed(userID, async (closed) => {
				if (!closed && !discardEdits) return { dataKept: true };
				const erased = await Promise.all(
					(await replicasOf(userID)).map(async (database) => {
						try {
							const erased = await eraseDatabase(database, discardEdits);
							// Zero leaves these alone, and no client opens one again. Only
							// holding the lock proves that no tab still has it open.
							if (erased && database.damaged)
								await forgetDamagedCopy(
									database.name,
									closed && Boolean(globalThis.navigator?.locks),
								);
							return erased;
						} catch (error) {
							console.error("Removing local synced data failed", error);
							return false;
						}
					}),
				);
				return { dataKept: !closed || erased.includes(false) };
			});
		};
		return await duringReplicaRemoval(removal());
	} catch (error) {
		console.error("Removing local synced data failed", error);
		return { dataKept: true };
	}
}

// Ends the session, then removes what it left on this device. Removal comes
// last so a failed sign-out never costs the account its offline copy.
export async function signOutAndRemoveReplicas(
	signOut: () => Promise<unknown>,
	userID: string,
	discardEdits = false,
): Promise<{ dataKept: boolean }> {
	if (discardEdits) {
		// The clients go on until the server has ended the session, so a sign-out
		// that fails loses nothing and leaves the account usable. Private edits
		// wait for that: they are about to be deleted, so none may still be sent.
		const holds = openPrivateQueues(userID).map((queue) =>
			queue.freeze({ stopSending: true }),
		);
		try {
			await signOut();
		} catch (error) {
			for (const hold of holds) hold.resume();
			throw error;
		}
		await discardZeroClients(userID);
	} else await runAfterZeroRetirement(signOut);
	return removeLocalReplicas(userID, discardEdits);
}

// For callers that load another page before anyone could read the notice.
export function carryDataKeptNotice(): void {
	try {
		sessionStorage.setItem(NOTICE, "1");
	} catch (error) {
		console.error("Keeping the retained-data notice failed", error);
	}
}

export function takeDataKeptNotice(): boolean {
	try {
		const kept = sessionStorage.getItem(NOTICE) !== null;
		sessionStorage.removeItem(NOTICE);
		return kept;
	} catch {
		return false;
	}
}
