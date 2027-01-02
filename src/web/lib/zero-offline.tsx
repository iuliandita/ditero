import { ZeroProvider } from "@rocicorp/zero/react";
import { type ReactNode, useEffect, useState } from "react";
import { m } from "../../paraglide/messages.js";
import { queries } from "../../zero/queries.ts";
import { RetryNotice } from "../components/private/RetryNotice.tsx";
import { answerReplicaRemoval } from "./replica-peers.ts";
import { createZeroClient, type ZeroClient } from "./zero-client.ts";
import {
	createReaderAfterZeroRetirement,
	registerZeroClient,
	retirementErrorMessage,
	retireZeroClients,
	ZeroRetirementError,
} from "./zero-lifecycle.ts";

const OPEN_MS = 10_000;

// Until the store has opened, every query answers that there is nothing.
async function opened(zero: ZeroClient): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			zero.pendingMutations(),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("The local store does not open")),
					OPEN_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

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
		let emptyCopy: unknown;
		const fail = (failure: unknown) => {
			if (cancelled) return;
			console.error("Opening the saved lists failed", failure);
			setError(failure);
		};
		const stopAnswering = answerReplicaRemoval(userID, () => {
			cancelled = true;
			window.location.reload();
		});
		void createReaderAfterZeroRetirement(
			userID,
			() => {
				const instance = createZeroClient({
					userID,
					cacheURL: null,
					privateWorkspaces: true,
					// What is open stays readable. If it did not open, Zero goes on with an
					// empty copy in memory, and says so before it answers.
					onStorageFailure: (failure, inMemory) => {
						console.error("Zero local storage failed", failure);
						if (inMemory) emptyCopy = failure;
					},
					onLocalDamage: () => {},
				});
				owner = registerZeroClient(
					userID,
					instance,
					() => {},
					() => cancelled,
					{
						storageFailed: () => false,
						pendingMutations: () => instance.pendingMutations(),
						reader: true,
					},
				);
				return instance;
			},
			() => cancelled,
		)
			.then(async (instance) => {
				if (!instance) return;
				await opened(instance);
				if (emptyCopy) throw emptyCopy;
				// Once this answers, the saved rows are loaded.
				await instance.run(queries.privateWorkspaces.mine());
				if (!cancelled) setZero(instance);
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
					setError(null);
					void retireZeroClients().then(
						() => setAttempt((n) => n + 1),
						setError,
					);
				}}
			/>
		);
	if (!zero) return <p className="text-muted-foreground">{m.app_loading()}</p>;
	return <ZeroProvider zero={zero}>{children}</ZeroProvider>;
}
