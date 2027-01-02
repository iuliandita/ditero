import { ZeroProvider } from "@rocicorp/zero/react";
import { type ReactNode, useEffect, useState } from "react";
import { m } from "../../paraglide/messages.js";
import { queries } from "../../zero/queries.ts";
import { RetryNotice } from "../components/private/RetryNotice.tsx";
import { answerReplicaRemoval } from "./replica-peers.ts";
import { createZeroClient, type ZeroClient } from "./zero-client.ts";
import {
	createAfterZeroRetirement,
	registerZeroClient,
	retirementErrorMessage,
	retireZeroClients,
	ZeroRetirementError,
} from "./zero-lifecycle.ts";

// Opens the account's replica from this device alone, to read it. It is the one
// AppZeroProvider syncs, with the edits that wait in it, so only one of the two
// clients may run: each starts after the other has closed.
export function OfflineZeroProvider({
	userID,
	children,
}: {
	userID: string;
	children: ReactNode;
}) {
	const [zero, setZero] = useState<ZeroClient | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: A retry opens the same replica again.
	useEffect(() => {
		let owner: ReturnType<typeof registerZeroClient> | undefined;
		let cancelled = false;
		let storageFailed = false;
		const fail = (failure: unknown) => {
			if (cancelled) return;
			console.error("Opening the saved lists failed", failure);
			setError(failure);
		};
		const stopAnswering = answerReplicaRemoval(userID, () => {
			cancelled = true;
			window.location.reload();
		});
		void createAfterZeroRetirement(
			userID,
			() => {
				const instance = createZeroClient({
					userID,
					cacheURL: null,
					privateWorkspaces: true,
					onStorageFailure: (failure) => {
						storageFailed = true;
						fail(failure);
					},
					onLocalDamage: () => {
						storageFailed = true;
					},
				});
				owner = registerZeroClient(
					userID,
					instance,
					() => {},
					() => cancelled,
					{
						storageFailed: () => storageFailed,
						pendingMutations: () => instance.pendingMutations(),
					},
				);
				return instance;
			},
			() => cancelled,
		)
			.then(async (instance) => {
				// Once this answers, the saved rows are loaded.
				await instance?.run(queries.privateWorkspaces.mine());
				if (instance && !cancelled) setZero(instance);
			})
			.catch(fail);
		return () => {
			cancelled = true;
			stopAnswering();
			void owner?.retire().catch((failure: unknown) => {
				console.error("Zero retirement failed", failure);
			});
			setZero(null);
		};
	}, [userID, attempt]);

	if (error)
		return (
			<RetryNotice
				message={
					error instanceof ZeroRetirementError
						? retirementErrorMessage(error)
						: m.private_lists_load_failed()
				}
				retry={() => {
					void retireZeroClients().then(() => {
						setError(null);
						setAttempt((n) => n + 1);
					}, setError);
				}}
			/>
		);
	if (!zero) return <p className="text-muted-foreground">{m.app_loading()}</p>;
	return <ZeroProvider zero={zero}>{children}</ZeroProvider>;
}
