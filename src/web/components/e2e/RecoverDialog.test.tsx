import { afterEach, expect, test, vi } from "vitest";
import {
	captureVerifiedContext,
	createNativeRuntime,
} from "../../../../apps/android/src/runtime.ts";
import {
	E2E_ACCOUNT_HEADER,
	encodeBytes,
	encodeWrapped,
} from "../../../domain/e2e/wire.ts";
import { browserE2eRuntime } from "../../lib/e2e/runtime.ts";
import {
	byTestId,
	find,
	mount,
	text,
} from "../../lib/hook-renderer.test-util.ts";
import { RecoverDialog } from "./RecoverDialog.tsx";

const mocks = vi.hoisted(() => ({
	context: {
		gen: 1,
		server: { origin: "https://example.test" },
		session: {
			scope: 'native:["https://example.test","account"]',
			userId: "account",
			deviceId: "device",
			authHandle: "session",
		},
	},
	callE2e: vi.fn(),
	openRecoveryWrap: vi.fn(async () => new Uint8Array(32)),
	buildReplacement: vi.fn(),
	useKeyring: vi.fn(),
}));
vi.mock("../../../../apps/android/src/bridge.ts", () => ({
	bridgeState: () => mocks.context,
	readSession: async () => mocks.context.session,
	callE2e: mocks.callE2e,
	readBridgeState: vi.fn(),
	readConfig: vi.fn(),
	refreshToken: vi.fn(),
	revokeSession: vi.fn(),
	setNativeSessionRefusalHandler: vi.fn(),
	ensureBootstrap: vi.fn(),
	NativeError: Error,
}));
vi.mock("../../../../apps/android/src/attachment-runtime.ts", () => ({
	createAttachmentRuntime: () => ({}),
}));
vi.mock("react", async (original) => {
	const { hookMocks } = await import("../../lib/hook-renderer.test-util.ts");
	return {
		...(await original<typeof import("react")>()),
		...hookMocks,
		useId: () => "id",
		useMemo: (factory: () => unknown) => factory(),
	};
});
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => ({
	DialogDescription: "p",
	DialogHeader: "header",
	DialogTitle: "h2",
}));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: mocks.useKeyring,
}));
vi.mock("../../lib/e2e/derive.ts", () => {
	const deriver = { derive: vi.fn(), dispose: vi.fn() };
	return { createDeriver: () => deriver };
});
vi.mock("../../lib/e2e/rewrap.ts", async (original) => ({
	...(await original<typeof import("../../lib/e2e/rewrap.ts")>()),
	openRecoveryWrap: mocks.openRecoveryWrap,
	buildReplacement: mocks.buildReplacement,
}));
vi.mock("./EnrollmentWizard.tsx", () => ({ MIN_PASSPHRASE_LENGTH: 10 }));
vi.mock("./RecoveryCodeCard.tsx", () => ({
	RecoveryCodeCard: ({ display }: { display: string }) => (
		<code data-testid="issued-code">{display}</code>
	),
}));
vi.mock("../../../paraglide/runtime.js", () => ({
	getLocale: () => "en",
	experimentalStaticLocale: undefined,
}));
afterEach(() => vi.unstubAllGlobals());

function wrap(marker: number): string {
	return encodeWrapped({
		version: 1,
		nonce: new Uint8Array(12),
		ciphertext: new Uint8Array(48).fill(marker),
	});
}

const salt = encodeBytes(new Uint8Array(16));
const otherPassphrase = wrap(3);
const otherRecovery = wrap(6);
const oldIdentity = {
	enrolled: true,
	publicKey: encodeBytes(new Uint8Array(32)),
	formatVersion: 1,
	passphraseSalt: salt,
	passphraseWrapped: wrap(1),
};
const oldRecovery = {
	enrolled: true,
	formatVersion: 1,
	recoverySalt: salt,
	recoveryWrapped: wrap(4),
};
const pendingPassphrase = wrap(2);
const pendingRecovery = wrap(5);

type Scenario = {
	post: number;
	passphrase?: string;
	recovery?: string;
	readFailure?: number | "offline" | "unenrolled" | "unreadable";
	recoveryReadFailure?: "unreadable";
};
const identityPath = "/api/e2e/identity";
const recoveryPath = "/api/e2e/identity/recovery";

async function openReset(kind: "browser" | "native", scenario: Scenario) {
	const adopt = vi.fn(async () => {});
	const closeable = vi.fn();
	const done = vi.fn();
	const requests: { input: string; expectedAccount: string | null }[] = [];
	let readFailure = scenario.readFailure;
	let posted = false;
	function server(input: string): Response {
		if (input === "/api/e2e/rewrap") {
			posted = true;
			return Response.json({ formatVersion: 1 }, { status: scenario.post });
		}
		if (posted && readFailure === "offline") throw new TypeError("offline");
		if (posted && typeof readFailure === "number")
			return new Response(null, { status: readFailure });
		if (posted && readFailure === "unenrolled")
			return Response.json({ enrolled: false });
		if (posted && readFailure === "unreadable") return new Response("{");
		if (input === identityPath)
			return Response.json({
				...oldIdentity,
				passphraseWrapped: scenario.passphrase ?? oldIdentity.passphraseWrapped,
			});
		expect(input).toBe(recoveryPath);
		return Response.json({
			...oldRecovery,
			recoveryWrapped: posted
				? scenario.recoveryReadFailure === "unreadable"
					? "bad wrap"
					: (scenario.recovery ?? oldRecovery.recoveryWrapped)
				: oldRecovery.recoveryWrapped,
		});
	}
	let runtime = browserE2eRuntime;
	if (kind === "browser") {
		vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
			requests.push({
				input,
				expectedAccount: new Headers(init?.headers).get(E2E_ACCOUNT_HEADER),
			});
			return server(input);
		});
	} else {
		// Stub only bridge replies. createNativeRuntime applies the production
		// header, route and request-body validation used by Android and desktop.
		const paths: Record<string, string> = {
			"e2e.identity": identityPath,
			"e2e.recovery": recoveryPath,
			"e2e.rewrap": "/api/e2e/rewrap",
		};
		mocks.callE2e.mockImplementation(async (op: string) => {
			const input = paths[op];
			expect(input).toBeDefined();
			requests.push({ input, expectedAccount: null });
			const res = server(input);
			return { status: res.status, body: await res.text() };
		});
		runtime = createNativeRuntime(await captureVerifiedContext(), {
			retireZero: async () => {},
			onSessionEnded: vi.fn(),
		}).e2e;
	}
	mocks.buildReplacement.mockImplementation(
		async ({ purpose, previousWrapped }) => ({
			wrapped: purpose === "passphrase" ? pendingPassphrase : pendingRecovery,
			previousWrapped,
			salt,
		}),
	);
	mocks.useKeyring.mockReturnValue({
		runtime,
		identity: oldIdentity,
		adoptPrivateKey: adopt,
		refresh: vi.fn(),
	});
	const view = mount(
		<RecoverDialog userId="account" onDismissable={closeable} onDone={done} />,
	);
	function change(id: string, value: string) {
		const input = find(view.render(), byTestId(id));
		if (!input) throw new Error(`Missing input: ${id}`);
		(input.props.onChange as (event: unknown) => void)({
			target: { value },
		});
	}
	function click(id: string) {
		const button = find(view.render(), byTestId(id));
		if (!button) throw new Error(`Missing button: ${id}`);
		expect(button.props.disabled).toBe(false);
		(button.props.onClick as () => void)();
	}
	function settled(id: string) {
		return view.until(
			(tree) => find(tree, byTestId(id))?.props.disabled === false,
		);
	}
	const { generateRecoveryCode } = await import(
		"../../../domain/e2e/recovery-code.ts"
	);
	change("e2e-recover-code", (await generateRecoveryCode()).display);
	click("e2e-recover-submit");
	await view.until(
		(tree) => !!find(tree, byTestId("e2e-recover-reset-submit")),
	);
	change("e2e-recover-passphrase", "replacement passphrase");
	change("e2e-recover-passphrase-confirm", "replacement passphrase");
	click("e2e-recover-reset-submit");
	return {
		adopt,
		closeable,
		done,
		requests,
		view,
		settled,
		connect: () => {
			readFailure = undefined;
		},
		async confirm() {
			const display = await view.until(
				(tree) => !!find(tree, byTestId("issued-code")),
			);
			change(
				"e2e-recover-confirm",
				text(find(display, byTestId("issued-code"))?.children ?? []),
			);
			await settled("e2e-recover-confirm-submit");
			click("e2e-recover-confirm-submit");
		},
	};
}

for (const kind of ["browser", "native"] as const) {
	test.each([
		{ post: 200 },
		{ post: 409, passphrase: pendingPassphrase, recovery: pendingRecovery },
		{ post: 503, passphrase: pendingPassphrase, recovery: pendingRecovery },
	])(`${kind}: a saved replacement finishes after confirmation ($post)`, async (scenario) => {
		const dialog = await openReset(kind, scenario);
		await dialog.confirm();
		await dialog.view.until(() => dialog.done.mock.calls.length > 0);
		expect(dialog.adopt).toHaveBeenCalledOnce();
		if (scenario.post === 200) return;
		expect(dialog.requests).toContainEqual({
			input: identityPath,
			expectedAccount: kind === "browser" ? "account" : null,
		});
		expect(dialog.requests).toContainEqual({
			input: recoveryPath,
			expectedAccount: kind === "browser" ? "account" : null,
		});
	});

	test.each([
		400, 401, 403, 429, 409, 503,
	])(`${kind}: an unsaved replacement leaves the previous code working (%i)`, async (status) => {
		const dialog = await openReset(kind, {
			post: status,
			passphrase: status === 409 ? otherPassphrase : undefined,
		});
		if (status >= 500) await dialog.confirm();
		const reset = await dialog.settled("e2e-recover-reset-submit");
		expect(text(reset)).toContain(
			"The new recovery code does not work. Your previous code still works.",
		);
		expect(dialog.closeable).toHaveBeenLastCalledWith(true);
		expect(dialog.adopt).not.toHaveBeenCalled();
		expect(dialog.done).not.toHaveBeenCalled();
	});

	test.each(
		[oldIdentity.passphraseWrapped, pendingPassphrase].map(
			(passphrase, index) => ({
				passphrase,
				sameAsSubmitted: index === 1,
			}),
		),
	)(`${kind}: a third recovery wrap wins even when the passphrase matches ($sameAsSubmitted)`, async ({
		passphrase,
	}) => {
		const dialog = await openReset(kind, {
			post: 409,
			passphrase,
			recovery: otherRecovery,
		});
		const form = await dialog.view.until(
			(tree) => !!find(tree, byTestId("e2e-recover-error")),
		);
		expect(text(form)).toContain(
			"Neither of these recovery codes works. Use the recovery code from your other device.",
		);
		expect(find(form, byTestId("e2e-recover-code"))?.props.value).toBe("");
		expect(dialog.closeable).toHaveBeenLastCalledWith(true);
		expect(dialog.done).not.toHaveBeenCalled();
		expect(dialog.adopt).not.toHaveBeenCalled();
	});

	test.each<Scenario>([
		{ post: 401, readFailure: 401 },
		{ post: 403, readFailure: 403 },
		{ post: 404, readFailure: 404 },
		{ post: 429, readFailure: 429 },
		{ post: 503, readFailure: "unenrolled" },
		{ post: 503, readFailure: "unreadable" },
		{
			post: 503,
			passphrase: pendingPassphrase,
			recoveryReadFailure: "unreadable",
		},
		{
			post: 503,
			passphrase: pendingPassphrase,
			recovery: pendingRecovery,
			readFailure: "offline",
		},
	])(`${kind}: an unverified save keeps the code and permits closing ($post, $readFailure)`, async (scenario) => {
		const dialog = await openReset(kind, scenario);
		await dialog.confirm();
		const panel = await dialog.view.until(
			(tree) => !!find(tree, byTestId("e2e-recover-save-status")),
		);
		expect(text(panel)).toContain(
			"Keep both recovery codes until you know which one works.",
		);
		expect(find(panel, byTestId("issued-code"))).toBeDefined();
		expect(find(panel, byTestId("e2e-recover-must-confirm"))).toBeUndefined();
		expect(dialog.closeable).toHaveBeenLastCalledWith(true);
		expect(dialog.adopt).not.toHaveBeenCalled();
		expect(dialog.done).not.toHaveBeenCalled();

		if (scenario.readFailure === "offline") {
			dialog.connect();
			await dialog.confirm();
			await dialog.view.until(() => dialog.done.mock.calls.length > 0);
			expect(dialog.adopt).toHaveBeenCalledOnce();
		}
	});

	test(`${kind}: our recovery code remains usable after a later passphrase change`, async () => {
		const dialog = await openReset(kind, {
			post: 409,
			passphrase: otherPassphrase,
			recovery: pendingRecovery,
		});
		await dialog.confirm();
		const panel = await dialog.view.until(
			(tree) => !!find(tree, byTestId("e2e-recover-save-status")),
		);
		expect(text(panel)).toContain(
			"Your new recovery code works. Your passphrase changed on another device.",
		);
		expect(dialog.closeable).toHaveBeenLastCalledWith(true);
		expect(dialog.adopt).not.toHaveBeenCalled();
		expect(dialog.done).not.toHaveBeenCalled();
	});
}
