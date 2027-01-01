import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { nativeSignInCode } from "../../domain/native-sign-in-code.ts";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import { NativeSignInCode } from "../components/NativeSignInCode.tsx";
import { ConfirmSignInFactor } from "../components/settings/ConfirmSignInFactor.tsx";
import { Button } from "../components/ui/button.tsx";
import { useSnackbar } from "../components/ui/snackbar.tsx";
import type { authClient } from "../lib/auth-client.ts";
import { signOutBrowser } from "../lib/browser-sign-out.ts";
import {
	confirmationMessage,
	confirmationRefusal,
	passwordRequired,
	signInRequired,
	withRecentSignIn,
} from "../lib/factor-confirmation.ts";
import {
	carryDataKeptNotice,
	clearBrowserEncryptionAccount,
	signOutAndRemoveReplicas,
} from "../lib/sign-out.ts";
import {
	retirementErrorMessage,
	ZeroRetirementError,
} from "../lib/zero-lifecycle.ts";
import { AuthShell, Login } from "./Login.tsx";

// Browser consent for `/native/authorize?grantId=`. The native app opens this
// in the system browser; the signed-in user reviews the device and explicitly
// allows it. Nothing here approves on load, and nothing is stored or logged.

type Session = ReturnType<typeof authClient.useSession>["data"];

type PendingRequest = {
	deviceLabel: string;
	code: string;
	// On the performance.now() timeline, which a clock change cannot move.
	requestedAt: number;
	expiresAt: number;
	clockOffset: number;
};

type View =
	| { kind: "loading" }
	| ({ kind: "pending" } & PendingRequest)
	| { kind: "approved" }
	| { kind: "invalid" }
	| { kind: "signin" }
	| { kind: "error" };

// 32 random bytes as base64url without padding: 43 chars, and the last one
// carries only 4 bits, so it must be a multiple of 4 in the alphabet.
const GRANT_ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function grantIdFromLocation(): string | null {
	const ids = new URLSearchParams(window.location.search).getAll("grantId");
	return ids.length === 1 && GRANT_ID.test(ids[0]) ? ids[0] : null;
}

// Wall time minus performance.now(). It moves when the clock is changed, or when
// the device slept and performance.now() stood still.
const clockOffset = () => Date.now() - performance.now();
const MAX_CLOCK_DRIFT_MS = 2_000;

// `startedAt` and `offset` are from when the preview was requested, so neither a
// slow response nor sleep while waiting for it can extend the deadline.
function parsePreview(
	data: unknown,
	code: string,
	startedAt: number,
	offset: number,
): View {
	if (typeof data !== "object" || data === null) return { kind: "error" };
	const { deviceLabel, expiresAt, state, ageSeconds, expiresInSeconds } =
		data as Record<string, unknown>;
	if (
		typeof deviceLabel !== "string" ||
		typeof expiresAt !== "string" ||
		typeof ageSeconds !== "number" ||
		typeof expiresInSeconds !== "number" ||
		Number.isNaN(Date.parse(expiresAt))
	)
		return { kind: "error" };
	if (state === "approved") return { kind: "approved" };
	if (state !== "pending") return { kind: "error" };
	const deadline = startedAt + expiresInSeconds * 1000;
	if (performance.now() >= deadline) return { kind: "invalid" };
	return {
		kind: "pending",
		deviceLabel,
		code,
		requestedAt: startedAt - ageSeconds * 1000,
		expiresAt: deadline,
		clockOffset: offset,
	};
}

function requestAge(requestedAt: number, now: number): string {
	const minutes = Math.floor((now - requestedAt) / 60_000);
	if (minutes < 1) return m.native_authorize_requested_recently();
	return new Intl.RelativeTimeFormat(getLocale()).format(-minutes, "minute");
}

function RequestAge({ requestedAt }: { requestedAt: number }) {
	const [now, setNow] = useState(() => performance.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(performance.now()), 5_000);
		return () => clearInterval(timer);
	}, []);
	return requestAge(requestedAt, now);
}

function RequestDetails({
	request,
	name,
	email,
	server,
}: {
	request: PendingRequest;
	name: string;
	email: string;
	server: string;
}) {
	const rows: [string, ReactNode][] = [
		[
			m.native_sign_in_code_label(),
			<NativeSignInCode key="code" code={request.code} />,
		],
		[
			m.native_authorize_requested_label(),
			<RequestAge key="age" requestedAt={request.requestedAt} />,
		],
		[m.native_authorize_device_label(), request.deviceLabel],
		[m.native_authorize_account_label(), name],
		[m.native_authorize_email_label(), email],
		[m.native_authorize_server_label(), server],
	];
	return (
		<>
			<dl className="space-y-3 text-sm leading-6">
				{rows.map(([label, value]) => (
					<div key={label}>
						<dt className="text-muted-foreground">{label}</dt>
						<dd className="font-medium break-words">
							<bdi>{value}</bdi>
						</dd>
					</div>
				))}
			</dl>
			<p className="text-sm leading-6 font-medium">
				{m.native_authorize_code_check()}
			</p>
			<details className="text-sm leading-6">
				<summary className="min-h-11 cursor-pointer content-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
					{m.native_authorize_code_missing_title()}
				</summary>
				<p>{m.native_authorize_code_missing()}</p>
			</details>
			<p className="text-sm leading-6 text-muted-foreground">
				{m.native_authorize_access()}
			</p>
		</>
	);
}

export function NativeAuthorize({
	session,
	isPending,
	accountPending = false,
}: {
	session: Session;
	isPending: boolean;
	accountPending?: boolean;
}) {
	const grantId = grantIdFromLocation();
	if (!grantId) return <Invalid />;
	if (isPending)
		return (
			<AuthShell>
				<p role="status" className="text-sm leading-6 text-muted-foreground">
					{m.native_authorize_loading()}
				</p>
			</AuthShell>
		);
	// The return URL is rebuilt from the origin, the literal path, and the
	// validated id, never from caller input.
	if (!session)
		return (
			<Login
				callbackURL={`${window.location.origin}/native/authorize?grantId=${grantId}`}
			/>
		);
	return (
		<Consent
			key={`${session.user.id}:${grantId}`}
			grantId={grantId}
			accountPending={accountPending}
			userID={session.user.id}
			name={session.user.name}
			email={session.user.email}
		/>
	);
}

function Panel({
	title,
	children,
	testId,
}: {
	title: string;
	children: ReactNode;
	testId: string;
}) {
	return (
		<AuthShell>
			<div data-testid={testId} className="space-y-4">
				<h1 className="text-lg font-semibold">{title}</h1>
				{children}
			</div>
		</AuthShell>
	);
}

function Invalid() {
	return (
		<Panel
			testId="native-authorize-invalid"
			title={m.native_authorize_invalid_title()}
		>
			<p role="alert" className="text-sm leading-6 text-muted-foreground">
				{m.native_authorize_invalid_body()}
			</p>
			<a
				href="/"
				className="inline-flex min-h-12 items-center rounded-sm text-sm text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
			>
				{m.native_authorize_go_home()}
			</a>
		</Panel>
	);
}

function Consent({
	grantId,
	accountPending,
	userID,
	name,
	email,
}: {
	grantId: string;
	accountPending: boolean;
	userID: string;
	name: string;
	email: string;
}) {
	const { show } = useSnackbar();
	const [view, setView] = useState<View>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [submitting, setSubmitting] = useState(false);
	const [approveFailure, setApproveFailure] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	const allowButton = useRef<HTMLButtonElement>(null);
	const [switching, setSwitching] = useState(false);
	const [switchFailure, setSwitchFailure] = useState<string | null>(null);
	const submittingRef = useRef(false);
	const approveAbort = useRef<AbortController | null>(null);

	useEffect(() => {
		// `attempt` re-runs the preview when the user presses retry.
		void attempt;
		const controller = new AbortController();
		setView({ kind: "loading" });
		(async () => {
			try {
				// The address bar's origin is the one the app opened; the server may
				// know itself by another URL behind a proxy.
				const code = await nativeSignInCode(window.location.origin, grantId);
				const startedAt = performance.now();
				const offset = clockOffset();
				const res = await fetch(
					`/api/native/grants/preview?grantId=${encodeURIComponent(grantId)}`,
					{ credentials: "include", signal: controller.signal },
				);
				let next: View;
				if (res.status === 200)
					next = parsePreview(
						await res.json().catch(() => null),
						code,
						startedAt,
						offset,
					);
				else if (res.status === 401) next = { kind: "signin" };
				else if (res.status === 404 || res.status === 400)
					next = { kind: "invalid" };
				else next = { kind: "error" };
				if (!controller.signal.aborted) setView(next);
			} catch {
				if (!controller.signal.aborted) setView({ kind: "error" });
			}
		})();
		return () => controller.abort();
	}, [grantId, attempt]);

	const stillCurrent = useCallback((request: PendingRequest): boolean => {
		if (performance.now() >= request.expiresAt) {
			setView({ kind: "invalid" });
			return false;
		}
		if (Math.abs(clockOffset() - request.clockOffset) > MAX_CLOCK_DRIFT_MS) {
			// The local deadline can no longer be trusted, so ask the server again.
			setAttempt((n) => n + 1);
			return false;
		}
		return true;
	}, []);

	useEffect(() => {
		if (view.kind !== "pending" || submitting || switching) return;
		const check = () => void stillCurrent(view);
		const timer = setTimeout(check, view.expiresAt - performance.now());
		const resume = ["visibilitychange", "pageshow", "focus"];
		for (const event of resume) window.addEventListener(event, check);
		return () => {
			clearTimeout(timer);
			for (const event of resume) window.removeEventListener(event, check);
		};
	}, [view, submitting, switching, stillCurrent]);

	useEffect(() => () => approveAbort.current?.abort(), []);

	async function switchAccount() {
		if (submittingRef.current || accountPending) return;
		submittingRef.current = true;
		setSwitching(true);
		setSwitchFailure(null);
		setApproveFailure(null);
		const controller = new AbortController();
		approveAbort.current = controller;
		try {
			const { dataKept } = await signOutAndRemoveReplicas(
				() => signOutBrowser(() => clearBrowserEncryptionAccount(userID)),
				userID,
			);
			// The end of the session can close this screen first.
			if (controller.signal.aborted) {
				if (dataKept) show({ message: m.sign_out_data_kept() });
				return;
			}
			if (dataKept) carryDataKeptNotice();
			window.location.assign(
				`${window.location.origin}/native/authorize?grantId=${grantId}`,
			);
		} catch (error) {
			if (!controller.signal.aborted)
				setSwitchFailure(
					error instanceof ZeroRetirementError
						? retirementErrorMessage(error)
						: m.native_authorize_switch_failed(),
				);
		} finally {
			submittingRef.current = false;
			if (!controller.signal.aborted) setSwitching(false);
		}
	}

	async function approve() {
		if (submittingRef.current || accountPending) return;
		if (view.kind !== "pending" || !stillCurrent(view)) return;
		submittingRef.current = true;
		setSubmitting(true);
		setApproveFailure(null);
		setSwitchFailure(null);
		const controller = new AbortController();
		approveAbort.current = controller;
		try {
			const { res, error: refused } = await withRecentSignIn(
				"approve-device",
				async () => {
					const res = await fetch("/api/native/grants/approve", {
						method: "POST",
						credentials: "include",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ grantId }),
						signal: controller.signal,
					});
					return { res, error: await confirmationRefusal(res) };
				},
				grantId,
			);
			if (controller.signal.aborted) return;
			if (passwordRequired(refused)) {
				setConfirming(true);
				return;
			}
			if (res.status === 200) {
				const data = (await res.json().catch(() => null)) as {
					approved?: unknown;
				} | null;
				if (data?.approved === true) setView({ kind: "approved" });
				else setApproveFailure(m.native_authorize_approve_failed());
			} else if (res.status === 400) setView({ kind: "invalid" });
			else if (res.status === 401) setView({ kind: "signin" });
			else
				setApproveFailure(
					signInRequired(refused)
						? m.native_authorize_sign_in_again({
								action: m.native_authorize_switch_account(),
							})
						: (confirmationMessage(refused) ??
								m.native_authorize_approve_failed()),
				);
		} catch {
			if (!controller.signal.aborted)
				setApproveFailure(m.native_authorize_approve_failed());
		} finally {
			submittingRef.current = false;
			if (!controller.signal.aborted) setSubmitting(false);
		}
	}

	if (view.kind === "loading")
		return (
			<AuthShell>
				<p role="status" className="text-sm leading-6 text-muted-foreground">
					{m.native_authorize_loading()}
				</p>
			</AuthShell>
		);
	if (view.kind === "invalid") return <Invalid />;
	if (view.kind === "approved")
		return (
			<Panel
				testId="native-authorize-approved"
				title={m.native_authorize_approved_title()}
			>
				<p role="status" className="text-sm leading-6 text-muted-foreground">
					{m.native_authorize_approved_body()}
				</p>
			</Panel>
		);
	if (view.kind === "signin")
		return (
			<Panel
				testId="native-authorize"
				title={m.native_authorize_signin_title()}
			>
				<p role="alert" className="text-sm leading-6 text-muted-foreground">
					{m.native_authorize_signin_body()}
				</p>
				<Button
					type="button"
					variant="outline"
					className="h-auto min-h-12 w-full whitespace-normal py-2"
					onClick={() => window.location.reload()}
				>
					{m.native_authorize_reload()}
				</Button>
			</Panel>
		);
	if (view.kind === "error")
		return (
			<Panel testId="native-authorize" title={m.native_authorize_error_title()}>
				<p role="alert" className="text-sm leading-6 text-muted-foreground">
					{m.native_authorize_error_body()}
				</p>
				<Button
					data-testid="native-authorize-retry"
					type="button"
					variant="outline"
					className="h-auto min-h-12 w-full whitespace-normal py-2"
					onClick={() => setAttempt((n) => n + 1)}
				>
					{m.native_authorize_retry()}
				</Button>
			</Panel>
		);

	return (
		<Panel testId="native-authorize" title={m.native_authorize_title()}>
			<RequestDetails
				request={view}
				name={name}
				email={email}
				server={window.location.origin}
			/>
			{accountPending && (
				<p role="status" className="text-sm text-muted-foreground">
					{m.auth_session_checking()}
				</p>
			)}
			{approveFailure !== null ? (
				<p
					role="alert"
					className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-foreground"
				>
					{approveFailure}
				</p>
			) : null}
			{switchFailure !== null && (
				<p role="alert" className="text-sm text-destructive">
					{switchFailure}
				</p>
			)}
			<div className="space-y-2" aria-busy={submitting || switching}>
				<Button
					ref={allowButton}
					data-testid="native-authorize-allow"
					type="button"
					className="h-auto min-h-12 w-full whitespace-normal py-2"
					disabled={submitting || switching || accountPending}
					onClick={() => void approve()}
				>
					{submitting
						? m.native_authorize_allowing()
						: m.native_authorize_allow()}
				</Button>
				<Button
					data-testid="native-authorize-switch-account"
					type="button"
					variant="outline"
					className="h-auto min-h-12 w-full whitespace-normal py-2"
					disabled={submitting || switching || accountPending}
					onClick={() => void switchAccount()}
				>
					{switching
						? m.native_authorize_switching()
						: m.native_authorize_switch_account()}
				</Button>
				<Button
					data-testid="native-authorize-cancel"
					type="button"
					variant="outline"
					className="h-auto min-h-12 w-full whitespace-normal py-2"
					disabled={submitting || switching}
					onClick={() => window.location.assign("/")}
				>
					{m.native_authorize_cancel()}
				</Button>
			</div>
			{confirming && (
				<ConfirmSignInFactor
					action="approve-device"
					grantId={grantId}
					disabled={accountPending}
					description={m.native_authorize_confirm_password()}
					returnFocus={allowButton}
					onClose={() => setConfirming(false)}
					onConfirmed={() => {
						setConfirming(false);
						void approve();
					}}
				/>
			)}
		</Panel>
	);
}
