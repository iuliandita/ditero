import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { mount, text } from "./hook-renderer.test-util.ts";
import { edits, unlocked } from "./private-queue.test-util.ts";
import type { SyncTracker } from "./sync-status.ts";
import { AppZeroProvider } from "./zero.tsx";
import { openPrivateQueues, retireZeroClients } from "./zero-lifecycle.ts";

const fixture = vi.hoisted(() => ({
	gates: new Map<string, Promise<void>>(),
	strict: false,
	trackers: [] as unknown[],
}));
vi.mock("react", async (original) => {
	const { hookMocks } = await import("./hook-renderer.test-util.ts");
	// As Strict Mode does: every effect starts, is cleaned up and starts again.
	const useEffect = (
		effect: () => undefined | (() => void),
		deps?: unknown[],
	) =>
		hookMocks.useEffect(() => {
			if (fixture.strict) effect()?.();
			return effect();
		}, deps);
	return {
		...(await original<typeof import("react")>()),
		...hookMocks,
		useEffect,
		useLayoutEffect: useEffect,
	};
});
vi.mock("@rocicorp/zero/react", () => ({
	ZeroProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("../components/shell/AppSkeleton.tsx", () => ({
	ShellSkeleton: () => null,
}));
vi.mock("../components/private/PrivateRowsProvider.tsx", () => ({
	PrivateRowsProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("../hooks/useKarma.ts", () => ({
	PrivateKarmaEventsProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("../components/shell/EarlierEditsNotice.tsx", () => ({
	EarlierEditsNotice: () => null,
}));
vi.mock("./sync-status.ts", async (original) => {
	const actual = await original<typeof import("./sync-status.ts")>();
	return {
		...actual,
		createSyncTracker: () => {
			const tracker = actual.createSyncTracker();
			fixture.trackers.push(tracker);
			return tracker;
		},
	};
});
vi.mock("./private-edit-queue.ts", async (original) => {
	const actual = await original<typeof import("./private-edit-queue.ts")>();
	const { sealText } = await import("../../domain/e2e/text.ts");
	return {
		...actual,
		createPrivateQueue: (
			options: Parameters<typeof actual.createPrivateQueue>[0],
		) =>
			actual.createPrivateQueue({
				...options,
				seal: async (value, ...rest) => {
					await fixture.gates.get(value);
					return sealText(value, ...rest);
				},
			}),
	};
});

let view: EventTarget;
beforeEach(() => {
	vi.stubGlobal(
		"WebSocket",
		class {
			constructor(readonly url: string) {}
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	);
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), {
			cookie: "",
			visibilityState: "visible",
		}),
	);
	vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
	const location = { reload: vi.fn(), host: "localhost" };
	view = Object.assign(new EventTarget(), { location });
	vi.stubGlobal("window", view);
	vi.stubGlobal("location", location);
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
let stop: (() => void) | undefined;
afterEach(async () => {
	stop?.();
	await retireZeroClients().catch(() => {});
	fixture.gates.clear();
	fixture.strict = false;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const runtime = {
	kind: "browser" as const,
	bootstrap: async () => {},
	fetchConfig: async () =>
		({ zeroURL: "http://127.0.0.1:9", privateWorkspaces: true }) as never,
	getAuth: async () => "unused",
};

function start(account: string) {
	let userID: string | undefined = account;
	const App = () =>
		userID ? (
			<AppZeroProvider userID={userID} runtime={runtime}>
				<p>app</p>
			</AppZeroProvider>
		) : null;
	const app = mount(<App />);
	const show = (next?: string) => {
		userID = next;
		app.render();
	};
	stop = () => show();
	return {
		show,
		ready: () => app.until((output) => text(output) === "app"),
		output: () => text(app.render()),
	};
}
const queueOf = (userID: string) => {
	const queues = openPrivateQueues(userID);
	expect(queues).toHaveLength(1);
	return queues[0] as (typeof queues)[number];
};
const tracker = () => fixture.trackers.at(-1) as SyncTracker;
const leaves = () =>
	view.dispatchEvent(new Event("beforeunload", { cancelable: true }));

it("counts a private edit and asks before leaving until Zero has it", async () => {
	const userID = randomUUID();
	const { ready } = start(userID);
	await ready();
	const gate = Promise.withResolvers<void>();
	fixture.gates.set("Slow", gate.promise);
	const { client } = queueOf(userID).enqueue(
		edits.list(newPrivateId(), "Slow"),
		unlocked(userID).keys,
	);
	expect(tracker().getSnapshot().pending).toBe(1);
	expect(leaves()).toBe(false);
	gate.resolve();
	// This account has no private workspace, so the edit is refused.
	await vi.waitFor(() =>
		expect(queueOf(userID).getSnapshot().failed?.reason).toBe("refused"),
	);
	expect(leaves()).toBe(false);
	queueOf(userID).discard("all");
	await client;
	expect(tracker().getSnapshot().pending).toBe(0);
	expect(leaves()).toBe(true);
});

it("keeps one client and its queue when effects run twice", async () => {
	fixture.strict = true;
	const userID = randomUUID();
	const { ready } = start(userID);
	await ready();
	queueOf(userID);
});

it("holds the next account back while the one before has an unsaved private edit", async () => {
	const [first, second] = [randomUUID(), randomUUID()];
	const { show, ready, output } = start(first);
	await ready();
	const broken = Promise.reject(new Error("injected"));
	broken.catch(() => {});
	fixture.gates.set("Broken", broken);
	const queue = queueOf(first);
	queue.enqueue(edits.list(newPrivateId(), "Broken"), unlocked(first).keys);
	await vi.waitFor(() => expect(queue.getSnapshot().failed).not.toBeNull());

	show(second);
	await vi.waitFor(() => expect(output()).toContain("Try again"));
	expect(output()).toContain("Unsaved changes in private workspaces: 1.");
	expect(openPrivateQueues(second)).toEqual([]);
	expect(openPrivateQueues(first)).toEqual([queue]);
	expect(leaves()).toBe(false);

	queue.discard("all");
	await retireZeroClients();
	expect(openPrivateQueues(first)).toEqual([]);
	expect(leaves()).toBe(true);
});
