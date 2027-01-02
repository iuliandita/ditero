import { mutationResultFailure } from "./mutation-outcome.ts";

type TrackedMutation = { client: Promise<unknown>; server: Promise<unknown> };

type SavingZero = {
	mutate: unknown;
	closed: boolean;
	persistNow(): Promise<boolean>;
	pendingMutations(): Promise<number>;
};

type Edit = { applied: boolean; unanswered: boolean };

const CONFIRM_MS = 1_000;

// Zero shows an edit at once but stores it up to a second and a half later, and
// a reload in between loses it. This stores every edit right away, and counts
// the ones that are neither on this device nor confirmed by the server. Wrap the
// client before anything that may refuse a mutation.
export function saveEditsPromptly(
	zero: SavingZero,
	onChange: (unsaved: number) => void,
): { stop: () => void } {
	const edits = new Set<Edit>();
	let stopped = false;
	let saving = false;
	let again = false;
	let confirming = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function settle(settled: Iterable<Edit>) {
		const before = edits.size;
		for (const edit of settled) edits.delete(edit);
		if (edits.size !== before && !stopped) onChange(edits.size);
	}
	const applied = () => [...edits].filter((edit) => edit.applied);

	// One write at a time; edits made meanwhile share the next one.
	async function save() {
		if (saving) {
			again = true;
			return;
		}
		saving = true;
		do {
			again = false;
			const covered = applied();
			try {
				if (await zero.persistNow()) settle(covered);
			} catch (error) {
				if (!zero.closed) console.error("Storing edits failed", error);
			}
		} while (again && !stopped);
		saving = false;
	}

	// A dropped connection settles the edit's own answer, so an edit this device
	// cannot store is confirmed only by Zero's queue running empty.
	async function confirm() {
		if (confirming) return;
		confirming = true;
		while (!stopped && [...edits].some((edit) => edit.unanswered)) {
			const covered = applied();
			const pending = await zero.pendingMutations().catch(() => undefined);
			if (pending === 0) settle(covered);
			else
				await new Promise((resolve) => {
					timer = setTimeout(resolve, CONFIRM_MS);
				});
		}
		confirming = false;
	}

	async function follow(edit: Edit, mutation: TrackedMutation) {
		if (mutationResultFailure(await mutation.client)) return settle([edit]);
		edit.applied = true;
		void save();
		if (mutationResultFailure(await mutation.server)?.kind !== "zero")
			return settle([edit]);
		edit.unanswered = true;
		void confirm();
	}

	const mutate = zero.mutate as (...args: unknown[]) => TrackedMutation;
	const saved = (...args: unknown[]) => {
		const mutation = mutate(...args);
		const edit: Edit = { applied: false, unanswered: false };
		edits.add(edit);
		onChange(edits.size);
		// A rejection is a failure too; its caller reports it.
		follow(edit, mutation).catch(() => settle([edit]));
		return mutation;
	};
	Object.assign(saved, mutate);
	Object.defineProperty(zero, "mutate", { value: saved, configurable: true });

	// A failed write is not repeated by itself; leaving the tab is a last chance.
	const onHidden = () => {
		if (document.visibilityState === "hidden" && edits.size > 0) void save();
	};
	document.addEventListener("visibilitychange", onHidden);
	return {
		stop() {
			stopped = true;
			clearTimeout(timer);
			edits.clear();
			onChange(0);
			document.removeEventListener("visibilitychange", onHidden);
		},
	};
}

const warn = (event: BeforeUnloadEvent) => {
	event.preventDefault();
	event.returnValue = true;
};

const unsafe = new Set<object>();
let asking = true;

// Makes the browser ask before this page goes away while any owner has unsafe
// edits. The listener is there only then, because it can keep a page out of the
// browser's back/forward cache.
export function warnBeforeUnload(owner: object, hasUnsafeEdits: boolean): void {
	if (hasUnsafeEdits) unsafe.add(owner);
	else unsafe.delete(owner);
	if (asking && unsafe.size > 0) window.addEventListener("beforeunload", warn);
	else window.removeEventListener("beforeunload", warn);
}

// For an exit the user has confirmed, edits included.
export function leaveWithoutAsking(): void {
	asking = false;
	window.removeEventListener("beforeunload", warn);
}
