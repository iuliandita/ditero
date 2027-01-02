import { type ReactNode, useEffect, useState } from "react";
import { settingsSectionFromPath } from "../domain/native-settings.ts";
import { m } from "../paraglide/messages.js";
import { ConnectionRequired } from "./components/ConnectionRequired.tsx";
import { OfflineUnlock } from "./components/e2e/OfflineUnlock.tsx";
import { UnlockDialog } from "./components/e2e/UnlockDialog.tsx";
import { OfflinePrivateWorkspace } from "./components/private/OfflinePrivateWorkspace.tsx";
import { BootSkeleton } from "./components/shell/AppSkeleton.tsx";
import { HeldEditsNotice } from "./components/shell/HeldEditsNotice.tsx";
import { ConfirmProvider } from "./components/ui/confirm.tsx";
import { SnackbarProvider, useSnackbar } from "./components/ui/snackbar.tsx";
import { useUserPref } from "./hooks/useUserPref.ts";
import { authClient } from "./lib/auth-client.ts";
import { isConnectionFailure } from "./lib/connection-required.ts";
import {
	DisplayPreferencesProvider,
	SyncedDisplayPreferencesProvider,
} from "./lib/DisplayPreferencesProvider.tsx";
import { KeyringProvider } from "./lib/e2e/KeyringProvider.tsx";
import {
	readOfflineAccount,
	setOfflineSession,
} from "./lib/e2e/offline-store.ts";
import {
	clearBrowserEncryptionAccount,
	takeDataKeptNotice,
} from "./lib/sign-out.ts";
import { TaskDraftProvider } from "./lib/TaskDraftProvider.tsx";
import { useSessionRetry } from "./lib/use-session-retry.ts";
import { AppZeroProvider } from "./lib/zero.tsx";
import { AcceptInvite } from "./routes/AcceptInvite.tsx";
import { Login } from "./routes/Login.tsx";
import { NativeAuthorize } from "./routes/NativeAuthorize.tsx";
import { ResetPassword } from "./routes/ResetPassword.tsx";
import { Workspace } from "./routes/Workspace.tsx";

// The provider sits above every route because Workspace itself calls useConfirm
// and renders AppShell, so mounting it inside the shell would be out of scope
// for its own caller.
export function App({ children }: { children?: ReactNode }) {
	return (
		<ConfirmProvider>
			<SnackbarProvider>
				<CarriedNotice />
				<HeldEditsNotice />
				{window.location.pathname.replace(/\/+$/, "") === "/reset-password" ? (
					<DisplayPreferencesProvider userId={null}>
						<ResetPassword />
					</DisplayPreferencesProvider>
				) : window.location.pathname.replace(/\/+$/, "") === "/two-factor" ? (
					<DisplayPreferencesProvider userId={null}>
						<Login
							twoFactor
							callbackURL={
								new URLSearchParams(window.location.search).get(
									"callbackURL",
								) ?? undefined
							}
						/>
					</DisplayPreferencesProvider>
				) : (
					<Routes />
				)}
				{children}
			</SnackbarProvider>
		</ConfirmProvider>
	);
}

// Shows what a sign-out had to report before it loaded this page.
function CarriedNotice() {
	const { show } = useSnackbar();
	useEffect(() => {
		if (takeDataKeptNotice()) show({ message: m.sign_out_data_kept() });
	}, [show]);
	return null;
}

function Routes() {
	const {
		data: session,
		isPending,
		isRefetching,
		error,
		refetch,
	} = authClient.useSession();
	const [retryingConnection, setRetryingConnection] = useState(false);
	const [settled, setSettled] = useState(false);
	const authenticatedPending = !!session && (isRefetching || !!error);
	useSessionRetry(
		authenticatedPending && window.location.pathname !== "/accept",
		!!error,
		refetch,
	);
	const networkFailed = !session && isConnectionFailure(error);
	useEffect(() => {
		if (!isPending) setRetryingConnection(networkFailed);
		if (!isPending) setSettled(true);
	}, [isPending, networkFailed]);
	useEffect(() => {
		if (isPending || isRefetching || error) return;
		const previous = readOfflineAccount(true);
		if (!previous) return;
		const userId = session?.user.id;
		if (!userId) setOfflineSession(previous.userId, false);
		else if (previous.userId !== userId)
			void clearBrowserEncryptionAccount(previous.userId);
		else setOfflineSession(userId, true);
	}, [error, isPending, isRefetching, session?.user.id]);
	const reconnecting =
		networkFailed || (!session && isPending && retryingConnection);
	// A signed-out refetch (after any sign-in or sign-up attempt) reports pending
	// again, and so does the first fetch; only the first may unmount Login.
	return (
		<SessionRoutes
			session={session}
			isPending={isPending && !settled}
			authenticatedPending={authenticatedPending}
			onRetry={reconnecting ? refetch : undefined}
		/>
	);
}

function SessionRoutes({
	session,
	isPending,
	authenticatedPending,
	onRetry,
}: {
	session: ReturnType<typeof authClient.useSession>["data"];
	isPending: boolean;
	authenticatedPending: boolean;
	onRetry?: () => Promise<unknown>;
}) {
	const userId = isPending ? null : (session?.user.id ?? null);
	const standalone = (children: ReactNode) => (
		<DisplayPreferencesProvider key={userId ?? "logged-out"} userId={userId}>
			{children}
		</DisplayPreferencesProvider>
	);
	const path = window.location.pathname;
	if (onRetry) {
		const account = readOfflineAccount();
		if (!account || path === "/accept" || path === "/native/authorize")
			return <ConnectionRequired onRetry={onRetry} />;
		return (
			<BrowserAccount
				key={account.userId}
				userId={account.userId}
				onRetry={onRetry}
			/>
		);
	}
	// Standalone redemption route: no router, but `/accept#token=` must render for
	// both logged-out and logged-in invitees. AcceptInvite runs its own session +
	// preview logic; every other path stays on the normal session-gated flow.
	if (path === "/accept") return standalone(<AcceptInvite />);
	// Browser consent for a native sign-in: it only needs the session cookie, so
	// it never mounts Zero or the keyring.
	if (path === "/native/authorize")
		return standalone(
			<NativeAuthorize
				session={session}
				isPending={isPending}
				accountPending={authenticatedPending}
			/>,
		);
	if (isPending) return standalone(<BootSkeleton />);
	if (!session)
		return standalone(
			<Login
				callbackURL={
					window.location.pathname === "/setup" ||
					settingsSectionFromPath(window.location.pathname)
						? window.location.pathname
						: undefined
				}
			/>,
		);
	return (
		<BrowserAccount
			key={session.user.id}
			userId={session.user.id}
			profileEmail={session.user.email}
		/>
	);
}

// The same account keeps its keyring across reconnect. Only a verified session
// starts Zero and opens the workspace.
function BrowserAccount({
	userId,
	profileEmail,
	onRetry,
}: {
	userId: string;
	profileEmail?: string;
	onRetry?: () => Promise<unknown>;
}) {
	const [autoLockMinutes, setAutoLockMinutes] = useState(() => {
		const account = readOfflineAccount();
		return account?.userId === userId ? account.autoLockMinutes : null;
	});
	const [privateWorkspaces, setPrivateWorkspaces] = useState(false);
	const [afterUnlock, setAfterUnlock] = useState<(() => void) | null>(null);
	const unlock = (
		<>
			<OfflineUnlock onRequestUnlock={(focus) => setAfterUnlock(() => focus)} />
			<OfflinePrivateWorkspace />
		</>
	);
	return (
		<KeyringProvider
			userId={userId}
			autoLockMinutes={autoLockMinutes}
			offlineOnly={!!onRetry}
			privateWorkspaces={privateWorkspaces}
		>
			{onRetry ? (
				<ConnectionRequired onRetry={onRetry}>{unlock}</ConnectionRequired>
			) : (
				<AppZeroProvider
					userID={userId}
					connectionFallback={unlock}
					onPrivateWorkspaces={setPrivateWorkspaces}
				>
					<SyncedDisplayPreferencesProvider userId={userId}>
						<SyncedWorkspace
							profileEmail={profileEmail}
							onAutoLockChange={setAutoLockMinutes}
						/>
					</SyncedDisplayPreferencesProvider>
				</AppZeroProvider>
			)}
			{afterUnlock && (
				<UnlockDialog
					open
					userId={userId}
					onOpenChange={(open) => {
						if (!open) setAfterUnlock(null);
					}}
					onUnlocked={afterUnlock}
				/>
			)}
		</KeyringProvider>
	);
}

function SyncedWorkspace({
	profileEmail,
	onAutoLockChange,
}: {
	profileEmail?: string;
	onAutoLockChange: (minutes: number | null) => void;
}) {
	const { pref, loading } = useUserPref();
	useEffect(() => {
		if (!loading) onAutoLockChange(pref.e2eAutoLockMinutes);
	}, [loading, onAutoLockChange, pref.e2eAutoLockMinutes]);
	return (
		<TaskDraftProvider>
			<Workspace
				initialSetup={window.location.pathname === "/setup"}
				profileEmail={profileEmail}
			/>
		</TaskDraftProvider>
	);
}
