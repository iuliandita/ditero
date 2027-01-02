import type { ComponentProps, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { EarlierEditsNotice } from "../components/shell/EarlierEditsNotice.tsx";
import { byTestId, find, mount } from "./hook-renderer.test-util.ts";
import { AppZeroProvider } from "./zero.tsx";
import type { BrowserZeroRuntime } from "./zero-runtime.ts";

const fixture = vi.hoisted(() => ({
	ownerActive: true,
	pauseScan: false,
	read: vi.fn(async () => ({ edits: [], incomplete: false })),
	notice: vi.fn<(props: ComponentProps<typeof EarlierEditsNotice>) => void>(),
}));
vi.mock("react", async (original) => {
	const { hookMocks } = await import("./hook-renderer.test-util.ts");
	return {
		...(await original<typeof import("react")>()),
		...hookMocks,
		useLayoutEffect: hookMocks.useEffect,
	};
});
vi.mock("@rocicorp/zero/react", () => ({
	ZeroProvider: ({
		children,
		zero,
	}: {
		children: ReactNode;
		zero: { userID: string };
	}) => (
		<div data-testid="provider" data-user={zero.userID}>
			{children}
		</div>
	),
}));
vi.mock("../components/shell/AppSkeleton.tsx", () => ({
	ShellSkeleton: () => null,
}));
vi.mock("../components/shell/EarlierEditsNotice.tsx", () => ({
	EarlierEditsNotice: (props: ComponentProps<typeof EarlierEditsNotice>) => {
		fixture.notice(props);
		return <div data-testid="notice" />;
	},
}));
vi.mock("./replica-peers.ts", () => ({
	answerReplicaRemoval: () => () => {},
}));
vi.mock("./earlier-edits.ts", () => ({
	readEarlierUnsyncedEdits: fixture.read,
	scanOnceOpen: (
		zero: { idbName: string },
		_failure: unknown,
		publish: (scan: unknown) => void,
	) => {
		if (!fixture.pauseScan)
			publish({ found: [zero.idbName], incomplete: false });
	},
	withoutCopies: (scan: unknown) => scan,
}));
vi.mock("./zero-lifecycle.ts", () => ({
	createAfterZeroRetirement: async (userID: string) => ({
		zero: { idbName: `rep:${userID}`, clientID: userID, userID },
		storageFailure: () => undefined,
	}),
	isZeroClientOwnerActive: () => fixture.ownerActive,
	onlyPageWithReplica: async () => true,
	ZeroRetirementError: class extends Error {},
}));

beforeEach(() => {
	fixture.ownerActive = true;
	fixture.pauseScan = false;
	vi.clearAllMocks();
});

function provider() {
	let userID = "first";
	let runtime: BrowserZeroRuntime = {
		kind: "browser",
		bootstrap: async () => {},
		fetchConfig: async () => ({ zeroURL: "http://127.0.0.1:9" }) as never,
		getAuth: async () => "token",
	};
	function App() {
		return (
			<AppZeroProvider runtime={runtime} userID={userID}>
				<div />
			</AppZeroProvider>
		);
	}
	const view = mount(<App />);
	return {
		...view,
		async firstRecovery() {
			await view.until((tree) => !!find(tree, byTestId("notice")));
			return fixture.notice.mock.calls[0][0].recovery;
		},
		switchAccount() {
			userID = "second";
		},
		switchRuntime() {
			runtime = { ...runtime };
		},
	};
}

it("rejects a recovery request held by an old account after its client retires", async () => {
	const view = provider();
	const recovery = await view.firstRecovery();
	const { signal } = new AbortController();
	await recovery.load(signal);
	expect(fixture.read).toHaveBeenLastCalledWith("rep:first", {
		inMemory: false,
		signal,
	});

	fixture.ownerActive = false;
	await expect(recovery.load(signal)).rejects.toThrow("owner changed");
	expect(fixture.read).toHaveBeenCalledTimes(1);
});

it.each([
	"account",
	"runtime",
] as const)("rejects a held recovery request after the %s changed even while the old client is still active", async (scope) => {
	const view = provider();
	const recovery = await view.firstRecovery();
	expect(recovery.isCurrent()).toBe(true);

	if (scope === "account") view.switchAccount();
	else view.switchRuntime();
	view.render();
	await expect(recovery.load(new AbortController().signal)).rejects.toThrow(
		"owner changed",
	);
	expect(fixture.read).not.toHaveBeenCalled();
});

it.each([
	"account",
	"runtime",
] as const)("hides the old notice on the first render after the %s changes", async (scope) => {
	const view = provider();
	await view.firstRecovery();
	if (scope === "account") view.switchAccount();
	else view.switchRuntime();
	expect(find(view.render(), byTestId("notice"))).toBeUndefined();
});

it("keeps the previous client's scan hidden while the new client scans", async () => {
	const view = provider();
	await view.firstRecovery();
	fixture.pauseScan = true;
	view.switchAccount();
	const tree = await view.until(
		(output) =>
			find(output, byTestId("provider"))?.props["data-user"] === "second",
	);
	expect(find(tree, byTestId("notice"))).toBeUndefined();
});
