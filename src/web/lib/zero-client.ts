import { consoleLogSink, type LogSink } from "@rocicorp/logger";
import {
	type StorageFailureError,
	Zero,
	type ZeroOptions,
} from "@rocicorp/zero";
import { mutators } from "../../zero/mutators.ts";
import type { AuthCtx } from "../../zero/queries.ts";
import { schema } from "../../zero/schema.gen.ts";
import { OFFLINE_EDIT_WINDOW_MS } from "./sync-status.ts";

// Zero's interval processes that only read this client's own database, as named
// in its log context. CollectIDBDatabases also opens those of other accounts.
const OWN_DATABASE_PROCESSES: unknown[] = [
	"Heartbeat",
	"ClientGC",
	"ClientGroupGC",
];
// A refresh has no name in the context, only this fixed label.
const REFRESH_FAILED = "Error during refresh from storage";

// Zero reports damage through onStorageFailure only when a save finds it. Its
// background work just logs the error, so this watches the log for it.
function watchLocalDamage(onLocalDamage: () => void): LogSink {
	return {
		log(level, context, ...args) {
			consoleLogSink.log(level, context, ...args);
			const process = context?.bgIntervalProcess;
			if (
				(process === undefined
					? args[0] === REFRESH_FAILED
					: OWN_DATABASE_PROCESSES.includes(process)) &&
				args.some(
					(arg) => arg instanceof Error && arg.name === "ChunkNotFoundError",
				)
			)
				onLocalDamage();
		},
	};
}

// Client-side context is passed for optimistic synced-query evaluation;
// the server re-derives the authoritative ctx from the JWT. Let TS infer the full
// Zero generic from the constructor rather than restating it. userID stays the
// canonical account ID; only a verified native scope may change Zero's storageKey.
// kvStore is a test seam; the app uses Zero's IndexedDB default.
export function createZeroClient({
	userID,
	token,
	cacheURL,
	storageKey,
	privateWorkspaces,
	onStorageFailure,
	onLocalDamage,
	kvStore,
}: {
	userID: string;
	token?: string;
	// Null opens the same replica without ever connecting.
	cacheURL: string | null;
	storageKey?: string;
	privateWorkspaces?: boolean;
	onStorageFailure: (failure: StorageFailureError, inMemory: boolean) => void;
	// Can be called again for the same damage.
	onLocalDamage: () => void;
	kvStore?: ZeroOptions["kvStore"];
}) {
	const context: AuthCtx = { id: userID, privateWorkspaces };
	return new Zero({
		cacheURL,
		userID,
		storageKey,
		schema,
		mutators,
		auth: token,
		context,
		disconnectTimeoutMs: OFFLINE_EDIT_WINDOW_MS,
		onStorageFailure,
		logSink: watchLocalDamage(onLocalDamage),
		kvStore,
	});
}
export type ZeroClient = ReturnType<typeof createZeroClient>;
