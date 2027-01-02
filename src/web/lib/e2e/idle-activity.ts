import type { Keyring } from "./keyring.ts";

const INPUT_EVENTS = [
	"pointerdown",
	"pointermove",
	"keydown",
	"wheel",
	"touchstart",
];
const SHARE_INTERVAL_MS = 1_000;
// A longer timeout would fire at once.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Checks the lock at the moment it is due. Activity only moves that moment
// back, so the timer asks again when it fires instead of restarting each time.
export function watchDeadline(
	keyring: Pick<Keyring, "remainingMs">,
	checkLock: () => void,
): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const wait = () => {
		const left = keyring.remainingMs();
		if (left === undefined) checkLock();
		else if (Number.isFinite(left))
			timer = setTimeout(wait, Math.min(left, MAX_TIMEOUT_MS));
	};
	wait();
	return () => clearTimeout(timer);
}

export function watchIdleActivity(
	userId: string,
	keyring: Pick<Keyring, "recordActivity">,
	checkLock: () => void,
): () => void {
	const input = window;
	const page = document;
	let channel: BroadcastChannel | undefined;
	try {
		channel = new BroadcastChannel(
			`ditero:e2e:activity:${encodeURIComponent(userId)}`,
		);
		channel.onmessage = ({ data }) => {
			if (typeof data === "number") keyring.recordActivity(data);
		};
	} catch {
		// Still count activity in this tab when channel access is unavailable.
	}

	let lastSent = -Infinity;
	const local = (event: Event) => {
		if (!event.isTrusted) return;
		const at = Date.now();
		keyring.recordActivity(at);
		if (at - lastSent >= SHARE_INTERVAL_MS) {
			lastSent = at;
			channel?.postMessage(at);
			checkLock();
		}
	};
	for (const event of INPUT_EVENTS)
		input.addEventListener(event, local, { capture: true, passive: true });
	input.addEventListener("pageshow", checkLock);
	page.addEventListener("visibilitychange", checkLock);
	return () => {
		for (const event of INPUT_EVENTS)
			input.removeEventListener(event, local, { capture: true });
		input.removeEventListener("pageshow", checkLock);
		page.removeEventListener("visibilitychange", checkLock);
		channel?.close();
	};
}
