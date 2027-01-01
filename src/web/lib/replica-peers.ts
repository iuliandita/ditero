import { replicaLockName, runAfterZeroRetirement } from "./zero-lifecycle.ts";

const CHANNEL = "ditero:replica-removal";
const ANSWER_MS = 1_000;
const RETIRE_MS = 5_000;

type PeerMessage = {
	type: "retire" | "retiring" | "retired" | "failed";
	request: string;
	page: string;
	userID?: string;
};

const page = Math.random().toString(36).slice(2);

function openChannel(): BroadcastChannel | undefined {
	return typeof BroadcastChannel === "undefined"
		? undefined
		: new BroadcastChannel(CHANNEL);
}

// Answers another tab that signed this account out: saves accepted edits, closes
// the replica and leaves through `onRetired`, since the session is over. That
// includes a tab whose client is still starting.
export function answerReplicaRemoval(
	userID: string,
	onRetired: () => void,
	self = page,
): () => void {
	const channel = openChannel();
	if (!channel) return () => {};
	let stopped = false;
	let working = 0;
	channel.onmessage = ({ data }: MessageEvent<PeerMessage>) => {
		if (
			stopped ||
			data.type !== "retire" ||
			data.page === self ||
			data.userID !== userID
		)
			return;
		const answer = (type: PeerMessage["type"]) =>
			channel.postMessage({ type, request: data.request, page: self });
		working++;
		answer("retiring");
		runAfterZeroRetirement(async () => {
			answer("retired");
			if (!stopped) onRetired();
		})
			.catch((error: unknown) => {
				console.error("Closing a signed-out replica failed", error);
				answer("failed");
			})
			.finally(() => {
				working--;
				if (stopped && working === 0) channel.close();
			});
	};
	return () => {
		stopped = true;
		// The other tab still needs the answer to a request in progress.
		if (working === 0) channel.close();
	};
}

// Without Web Locks (plain HTTP) a tab that never answers cannot be noticed; the
// edits it already saved still keep its replica.
function answersSettled(
	channel: BroadcastChannel,
	request: string,
): Promise<boolean> {
	const busy = new Set<string>();
	return new Promise((resolve) => {
		let listening = true;
		const limit = setTimeout(() => resolve(false), RETIRE_MS);
		const settle = (closed: boolean) => {
			clearTimeout(limit);
			resolve(closed);
		};
		channel.onmessage = ({ data }: MessageEvent<PeerMessage>) => {
			if (data.request !== request) return;
			if (data.type === "retiring") busy.add(data.page);
			if (data.type === "retired") busy.delete(data.page);
			if (data.type === "failed") settle(false);
			else if (!listening && busy.size === 0) settle(true);
		};
		setTimeout(() => {
			listening = false;
			if (busy.size === 0) settle(true);
		}, ANSWER_MS);
	});
}

// Asks this browser's other tabs to close the account's replicas, then runs
// `work` with whether they did. Every running client holds the account's lock,
// so having it alone proves none is left, even one that never answered, and
// keeps new ones out until `work` is done.
export async function withPeersClosed<T>(
	userID: string,
	work: (closed: boolean) => Promise<T>,
): Promise<T> {
	const channel = openChannel();
	const request = Math.random().toString(36).slice(2);
	try {
		const locks = globalThis.navigator?.locks;
		const settled =
			channel && !locks ? answersSettled(channel, request) : undefined;
		channel?.postMessage({ type: "retire", request, page, userID });
		if (!locks) return await work((await settled) ?? true);

		const timeout = new AbortController();
		const limit = setTimeout(() => timeout.abort(), RETIRE_MS);
		let alone = false;
		try {
			return await locks.request(
				replicaLockName(userID),
				{ signal: timeout.signal },
				() => {
					alone = true;
					clearTimeout(limit);
					return work(true);
				},
			);
		} catch (error) {
			if (alone || !timeout.signal.aborted) throw error;
			return await work(false);
		}
	} finally {
		channel?.close();
	}
}
