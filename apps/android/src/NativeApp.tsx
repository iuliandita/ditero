import { useEffect, useRef, useState } from "react";
import { m } from "../../../src/paraglide/messages.js";
import { BrandLogo } from "../../../src/web/components/BrandLogo.tsx";
import { NativeSignInCode } from "../../../src/web/components/NativeSignInCode.tsx";
import { BootSkeleton } from "../../../src/web/components/shell/AppSkeleton.tsx";
import { Button } from "../../../src/web/components/ui/button.tsx";
import { ConfirmProvider } from "../../../src/web/components/ui/confirm.tsx";
import { Input } from "../../../src/web/components/ui/input.tsx";
import {
	SnackbarProvider,
	useSnackbar,
} from "../../../src/web/components/ui/snackbar.tsx";
import { useUserPref } from "../../../src/web/hooks/useUserPref.ts";
import {
	DisplayPreferencesProvider,
	SyncedDisplayPreferencesProvider,
} from "../../../src/web/lib/DisplayPreferencesProvider.tsx";
import { KeyringProvider } from "../../../src/web/lib/e2e/KeyringProvider.tsx";
import {
	type NativeAccount,
	NativeAccountContext,
	type NativeNotificationNavigation,
	type NativePush,
	type NativePushState,
	type NativeTaskLinkNavigation,
} from "../../../src/web/lib/native-account.tsx";
import { TaskDraftProvider } from "../../../src/web/lib/TaskDraftProvider.tsx";
import { AppZeroProvider } from "../../../src/web/lib/zero.tsx";
import {
	retirementErrorMessage,
	retireZeroClients,
	ZeroRetirementError,
} from "../../../src/web/lib/zero-lifecycle.ts";
import { Workspace } from "../../../src/web/routes/Workspace.tsx";
import {
	bridgeState,
	completeOnce,
	connectBridge,
	createNativeNotificationNavigation,
	createNativePush,
	createNativeSettingsOpener,
	createNativeTaskLinkNavigation,
	installNativeWebSocket,
	NativeError,
	type NativeProfile,
	openBrowser,
	readBridgeState,
	readProfile,
	requestGrant,
	selectServer,
	subscribeTaskLinkRefusals,
} from "./bridge.ts";
import { connectErrorMessage } from "./connect-error.ts";
import {
	captureVerifiedContext,
	createNativeRuntime,
	type NativeContext,
	type NativeRuntimes,
} from "./runtime.ts";

type Active = {
	runtime: NativeRuntimes;
	profile: NativeProfile;
	origin: string;
	push: NativePush;
	openSettings: NativeAccount["openSettings"];
	notifications: NativeNotificationNavigation;
	taskLinks?: NativeTaskLinkNavigation;
};

function NativeWorkspace({ active }: { active: Active }) {
	const { pref } = useUserPref();
	return (
		<KeyringProvider
			key={active.runtime.scope}
			userId={active.profile.id}
			storageScope={active.runtime.scope}
			runtime={active.runtime.e2e}
			autoLockMinutes={pref.e2eAutoLockMinutes}
		>
			<TaskDraftProvider>
				<Workspace />
			</TaskDraftProvider>
		</KeyringProvider>
	);
}

export function NativeApp({
	pushProvider,
}: {
	pushProvider?: NativePushState["provider"];
}) {
	return (
		<ConfirmProvider>
			<SnackbarProvider>
				<NativeAppRoutes pushProvider={pushProvider} />
			</SnackbarProvider>
		</ConfirmProvider>
	);
}

function NativeAppRoutes({
	pushProvider,
}: {
	pushProvider?: NativePushState["provider"];
}) {
	const { show } = useSnackbar();
	const [restart, setRestart] = useState(0);
	const [active, setActive] = useState<Active | null>(null);
	const [origin, setOrigin] = useState("");
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [approval, setApproval] = useState(false);
	const [code, setCode] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const epoch = useRef(0);

	async function activate(owner: number) {
		let context: NativeContext;
		let profile: NativeProfile;
		try {
			context = await captureVerifiedContext();
			profile = await readProfile();
		} catch (error) {
			if (
				error instanceof NativeError &&
				["no-session", "unauthorized"].includes(error.code)
			) {
				const snapshot = await readBridgeState();
				if (!snapshot.session && owner === epoch.current) {
					await retireZeroClients();
					if (owner !== epoch.current) return;
					setActive(null);
					setApproval(false);
					return;
				}
			}
			throw error;
		}
		if (owner !== epoch.current) return;
		const current = bridgeState();
		if (
			current.gen !== context.gen ||
			current.session?.scope !== context.scope ||
			profile.id !== context.userId
		)
			throw new Error("native account changed during startup");
		const runtime = createNativeRuntime(context, {
			retireZero: () => retireZeroClients(),
			onSessionEndFailed(error) {
				if (error instanceof ZeroRetirementError) {
					show({ message: retirementErrorMessage(error) });
					return;
				}
				show({ message: m.security_error_sign_out() });
				const current = bridgeState();
				if (
					current.session &&
					(current.gen !== context.gen ||
						current.session.authHandle !== context.authHandle)
				) {
					void activate(++epoch.current).catch(() =>
						setError(m.native_connect_failed()),
					);
				} else if (current.session) setRestart((value) => value + 1);
				else {
					epoch.current++;
					setActive(null);
					setApproval(false);
				}
			},
			onSessionEnded() {
				epoch.current++;
				setActive(null);
				setApproval(false);
			},
		});
		await retireZeroClients();
		if (owner !== epoch.current) return;
		setApproval(false);
		setActive({
			runtime,
			profile,
			openSettings: createNativeSettingsOpener(context.gen, context.authHandle),
			origin: context.origin,
			...(current.taskLinks
				? {
						taskLinks: createNativeTaskLinkNavigation(
							context.gen,
							context.authHandle,
						),
					}
				: {}),
			push: createNativePush(
				context.gen,
				context.authHandle,
				pushProvider ?? current.pushProvider ?? "unifiedpush",
			),
			notifications: createNativeNotificationNavigation(
				context.gen,
				context.authHandle,
			),
		});
	}

	useEffect(() => {
		const owner = ++epoch.current;
		const stopRefusals = subscribeTaskLinkRefusals(() =>
			show({ message: m.native_link_unavailable() }),
		);
		let restoreSocket: (() => void) | undefined;
		let desktopRestore = false;
		void (async () => {
			const hello = await connectBridge();
			desktopRestore = pushProvider === "desktop" && hello.session !== null;
			if (owner !== epoch.current) return;
			if (hello.linkRefused) show({ message: m.native_link_unavailable() });
			restoreSocket = installNativeWebSocket();
			setOrigin(hello.server?.origin ?? "");
			if (hello.session) await activate(owner);
		})()
			.catch((error: unknown) => {
				if (owner === epoch.current)
					setError(connectErrorMessage(error, desktopRestore));
			})
			.finally(() => {
				if (owner === epoch.current) setLoading(false);
			});
		return () => {
			epoch.current++;
			stopRefusals();
			restoreSocket?.();
		};
	}, []);

	async function connect() {
		if (busy) return;
		let desktopRestore = false;
		const owner = ++epoch.current;
		setBusy(true);
		setError(null);
		setPending(false);
		try {
			await retireZeroClients();
			await selectServer(origin.trim());
			if (owner !== epoch.current) return;
			// server.select fences link ingress; only a fresh hello lifts it and rebinds the page.
			const next = await connectBridge();
			desktopRestore = pushProvider === "desktop" && next.session !== null;
			if (owner !== epoch.current) return;
			if (next.linkRefused) show({ message: m.native_link_unavailable() });
			setOrigin(next.server?.origin ?? origin);
			if (next.session) await activate(owner);
			else {
				const grant = await requestGrant();
				await openBrowser();
				if (owner === epoch.current) {
					setOrigin(grant.origin);
					setCode(grant.code);
					setApproval(true);
				}
			}
		} catch (error) {
			if (owner === epoch.current)
				setError(connectErrorMessage(error, desktopRestore));
		} finally {
			if (owner === epoch.current) setBusy(false);
		}
	}

	async function finish() {
		if (busy) return;
		const owner = epoch.current;
		setBusy(true);
		setError(null);
		setPending(false);
		try {
			await retireZeroClients();
			const result = await completeOnce();
			if (result === "pending" || result === "finishing") setPending(true);
			else await activate(owner);
		} catch (error) {
			if (owner === epoch.current)
				setError(
					error instanceof ZeroRetirementError
						? retirementErrorMessage(error)
						: m.native_signin_failed(),
				);
		} finally {
			if (owner === epoch.current) setBusy(false);
		}
	}

	async function changeServer() {
		const owner = epoch.current;
		const links = active?.taskLinks;
		try {
			await retireZeroClients();
			if (owner !== epoch.current) return;
			await links?.retire();
			if (owner !== epoch.current) return;
		} catch (error) {
			if (owner === epoch.current)
				show({
					message:
						error instanceof ZeroRetirementError
							? retirementErrorMessage(error)
							: m.native_connect_failed(),
				});
			throw error;
		}
		epoch.current++;
		setActive(null);
		setApproval(false);
		setError(null);
		setPending(false);
	}

	return (
		<>
			{loading ? (
				<BootSkeleton />
			) : active ? (
				<NativeAccountContext
					value={{
						profile: active.profile,
						origin: active.origin,
						storageScope: active.runtime.scope,
						push: active.push,
						notifications: active.notifications,
						taskLinks: active.taskLinks,
						openSettings: active.openSettings,
						changeServer,
					}}
				>
					<AppZeroProvider
						key={`${active.runtime.scope}:${restart}`}
						userID={active.profile.id}
						runtime={active.runtime.zero}
					>
						<SyncedDisplayPreferencesProvider
							key={active.runtime.scope}
							userId={active.runtime.scope}
						>
							<NativeWorkspace active={active} />
						</SyncedDisplayPreferencesProvider>
					</AppZeroProvider>
				</NativeAccountContext>
			) : (
				<DisplayPreferencesProvider userId={null}>
					<main className="flex min-h-dvh items-center justify-center px-6 py-10">
						<div className="w-full max-w-sm space-y-6">
							<div className="space-y-2">
								<BrandLogo />
								<h1 className="text-2xl font-semibold tracking-tight">
									{m.native_connect_title()}
								</h1>
								<p className="text-sm leading-relaxed text-muted-foreground">
									{approval
										? m.native_approval_intro()
										: m.native_connect_intro()}
								</p>
							</div>
							{approval ? (
								<div className="space-y-3">
									<p className="break-all text-sm text-muted-foreground">
										{origin}
									</p>
									<div>
										<p className="text-sm text-muted-foreground">
											{m.native_sign_in_code_label()}
										</p>
										<p>
											<NativeSignInCode code={code} />
										</p>
										<p className="text-sm leading-relaxed text-muted-foreground">
											{m.native_approval_code_hint()}
										</p>
										<p className="text-sm leading-relaxed text-muted-foreground">
											{m.native_approval_code_missing()}
										</p>
									</div>
									<Button
										className="min-h-11 w-full"
										disabled={busy}
										onClick={() => void finish()}
									>
										{m.native_finish_signin()}
									</Button>
									<Button
										variant="outline"
										className="min-h-11 w-full"
										disabled={busy}
										onClick={() => {
											void openBrowser().catch(() =>
												setError(m.native_signin_failed()),
											);
										}}
									>
										{m.native_browser_signin()}
									</Button>
									<Button
										variant="ghost"
										className="min-h-11 w-full"
										disabled={busy}
										onClick={() => setApproval(false)}
									>
										{m.native_change_server()}
									</Button>
								</div>
							) : (
								<form
									className="space-y-3"
									onSubmit={(event) => {
										event.preventDefault();
										void connect();
									}}
								>
									<label
										htmlFor="native-server"
										className="block text-sm font-medium"
									>
										{m.native_authorize_server_label()}
									</label>
									<Input
										id="native-server"
										type="url"
										value={origin}
										placeholder="https://example.com"
										autoComplete="url"
										autoCapitalize="none"
										spellCheck={false}
										required
										disabled={busy}
										onChange={(event) => setOrigin(event.target.value)}
									/>
									<Button
										type="submit"
										className="min-h-11 w-full"
										disabled={busy || !origin.trim()}
									>
										{m.native_connect_action()}
									</Button>
								</form>
							)}
							{pending && (
								<p role="status" className="text-sm text-muted-foreground">
									{m.native_approval_pending()}
								</p>
							)}
							{error && (
								<p role="alert" className="text-sm text-destructive">
									{error}
								</p>
							)}
						</div>
					</main>
				</DisplayPreferencesProvider>
			)}
		</>
	);
}
