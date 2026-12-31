import { type ReactNode, useEffect, useState } from "react";
import { settingsSectionFromPath } from "../domain/native-settings.ts";
import { m } from "../paraglide/messages.js";
import { ConnectionRequired } from "./components/ConnectionRequired.tsx";
import { BootSkeleton } from "./components/shell/AppSkeleton.tsx";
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
import { takeDataKeptNotice } from "./lib/sign-out.ts";
import { TaskDraftProvider } from "./lib/TaskDraftProvider.tsx";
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
	const { data: session, isPending, error, refetch } = authClient.useSession();
	const [retryingConnection, setRetryingConnection] = useState(false);
	const [settled, setSettled] = useState(false);
	const networkFailed = !session && isConnectionFailure(error);
	useEffect(() => {
		if (!isPending) setRetryingConnection(networkFailed);
		if (!isPending) setSettled(true);
	}, [isPending, networkFailed]);
	if (networkFailed || (!session && isPending && retryingConnection))
		return <ConnectionRequired onRetry={refetch} />;
	// A signed-out refetch (after any sign-in or sign-up attempt) reports pending
	// again, and so does the first fetch; only the first may unmount Login.
	return <SessionRoutes session={session} isPending={isPending && !settled} />;
}

function SessionRoutes({
	session,
	isPending,
}: {
	session: ReturnType<typeof authClient.useSession>["data"];
	isPending: boolean;
}) {
	const userId = isPending ? null : (session?.user.id ?? null);
	const standalone = (children: ReactNode) => (
		<DisplayPreferencesProvider key={userId ?? "logged-out"} userId={userId}>
			{children}
		</DisplayPreferencesProvider>
	);
	// Standalone redemption route: no router, but `/accept#token=` must render for
	// both logged-out and logged-in invitees. AcceptInvite runs its own session +
	// preview logic; every other path stays on the normal session-gated flow.
	if (window.location.pathname === "/accept")
		return standalone(<AcceptInvite />);
	// Browser consent for a native sign-in: it only needs the session cookie, so
	// it never mounts Zero or the keyring.
	if (window.location.pathname === "/native/authorize")
		return standalone(
			<NativeAuthorize session={session} isPending={isPending} />,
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
		<AppZeroProvider key={session.user.id} userID={session.user.id}>
			<SyncedDisplayPreferencesProvider
				key={session.user.id}
				userId={session.user.id}
			>
				<KeyringGate
					userId={session.user.id}
					profileEmail={session.user.email}
				/>
			</SyncedDisplayPreferencesProvider>
		</AppZeroProvider>
	);
}

// Inside AppZeroProvider because the auto-lock preference is a synced row, and
// above Workspace because the keyring outlives any one surface: a key unlocked
// for an attachment must still be unlocked when the user navigates away.
function KeyringGate({
	userId,
	profileEmail,
}: {
	userId: string;
	profileEmail: string;
}) {
	const { pref } = useUserPref();
	return (
		<KeyringProvider userId={userId} autoLockMinutes={pref.e2eAutoLockMinutes}>
			<TaskDraftProvider>
				<Workspace
					initialSetup={window.location.pathname === "/setup"}
					profileEmail={profileEmail}
				/>
			</TaskDraftProvider>
		</KeyringProvider>
	);
}
