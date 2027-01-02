import { Check, ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ChannelKind } from "../../../domain/notification-channel.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import type {
	TestResult,
	useNotificationChannels,
} from "../../hooks/useNotificationChannels.ts";
import {
	channelErrorMessage,
	channelFieldErrorMessage,
	channelFieldLabel,
	channelLabel,
	channelModeSummary,
	channelWarningMessage,
} from "../../lib/channel-messages.ts";
import { copyText } from "../../lib/clipboard.ts";
import {
	confirmationMessage,
	passwordRequired,
	settle,
	withRecentSignIn,
} from "../../lib/factor-confirmation.ts";
import { ConfirmSignInFactor } from "./ConfirmSignInFactor.tsx";
import {
	appModeDisabled,
	CHANNEL_MODES,
	type ChannelCapabilities,
	type ChannelFieldError,
	type ChannelHealthRow,
	type ChannelMode,
	channelFieldErrors,
	channelFields,
	channelHealth,
	formConfig,
	formValues,
	hasModes,
	type InteractionsUrls,
	interactionsUrlFor,
	rowFrozen,
	rowUnavailable,
	rowWarnings,
	type StoredChannel,
	storedMode,
	summaryDetail,
} from "./channel-form.ts";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["day", 86_400_000],
	["hour", 3_600_000],
	["minute", 60_000],
];

const COPIED_RESET_MS = 2_000;

export function relativeTime(at: number): string {
	// Built per call, not once at module load: a locale switch must not keep
	// formatting against the locale that happened to be active at import.
	const relative = new Intl.RelativeTimeFormat(getLocale(), {
		numeric: "auto",
	});
	const delta = at - Date.now();
	for (const [unit, ms] of UNITS) {
		if (Math.abs(delta) >= ms)
			return relative.format(Math.round(delta / ms), unit);
	}
	return relative.format(0, "minute");
}

type Api = ReturnType<typeof useNotificationChannels>;

export function ChannelRow({
	kind,
	api,
	capabilities,
	interactionsUrls,
	health,
}: {
	kind: ChannelKind;
	api: Api;
	capabilities: ChannelCapabilities;
	interactionsUrls: InteractionsUrls | null;
	health: ChannelHealthRow | null;
}) {
	const { channels, loading, save, remove, test } = api;
	const stored: StoredChannel | null =
		channels.find((c) => c.kind === kind) ?? null;

	const [open, setOpen] = useState(false);
	const [mode, setMode] = useState<ChannelMode>("webhook");
	const [values, setValues] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<TestResult>({ state: "untested" });
	const [copied, setCopied] = useState(false);
	const [hydrated, setHydrated] = useState(false);
	// Per row, not from the hook: one shared error across five rows renders a
	// role="alert" inside rows that never failed (shell doc 5).
	const [fieldErrors, setFieldErrors] = useState<
		Record<string, ChannelFieldError>
	>({});
	const [rowError, setRowError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<"save" | "test" | null>(null);
	const action = useRef<AbortController | null>(null);
	const saveButton = useRef<HTMLButtonElement>(null);
	const testButton = useRef<HTMLButtonElement>(null);
	const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		if (loading || hydrated) return;
		setHydrated(true);
		const next = storedMode(stored);
		setMode(next);
		setValues(formValues(kind, next, stored));
	}, [loading, hydrated, stored, kind]);

	useEffect(
		() => () => {
			if (copiedTimer.current) clearTimeout(copiedTimer.current);
			action.current?.abort();
		},
		[],
	);

	const unavailable = rowUnavailable(kind, capabilities);
	// Unavailable marks the row; it does not freeze a config the user still owns
	// and must be able to inspect or remove (shell doc 6).
	const frozen = rowFrozen(unavailable, stored);
	const warnings = rowWarnings(kind, capabilities, stored);
	const state = channelHealth(stored, health);
	const fields = channelFields(kind, mode);
	const label = channelLabel(kind);
	const rowId = `channel-${kind}`;
	const interactionsUrl = interactionsUrlFor(kind, interactionsUrls);
	// Only a redeemed capability proves the inbound leg; a successful send does
	// not, which is exactly what Discord's silent component drop exploits.
	const acked = state.state === "verified" && state.ackProven;

	function payload() {
		return {
			kind,
			enabled: stored?.enabled ?? true,
			config: formConfig(kind, mode, values),
		};
	}

	function validateFields() {
		const errors = channelFieldErrors(kind, mode, values, stored);
		setFieldErrors(errors);
		setRowError(null);
		return Object.keys(errors).length === 0;
	}

	async function runChange(operation: "save" | "test") {
		if (unavailable || !validateFields() || action.current) return;
		const controller = new AbortController();
		action.current = controller;
		setBusy(true);
		try {
			const input = payload();
			const response = await withRecentSignIn(
				"change-notification-channel",
				() =>
					settle<string | null | TestResult>(
						operation === "save"
							? save(input, controller.signal)
							: test(input, controller.signal),
					),
				undefined,
				controller.signal,
			);
			if (controller.signal.aborted) return;
			if (passwordRequired(response.error)) {
				setConfirming(operation);
				return;
			}
			if (response.error) {
				setRowError(
					confirmationMessage(response.error) ?? m.channel_load_failed(),
				);
				return;
			}
			if (operation === "save") {
				const failure = response.data as string | null;
				setRowError(failure);
				if (failure === null) setResult({ state: "untested" });
			} else {
				setRowError(null);
				setResult(response.data as TestResult);
			}
		} finally {
			if (!controller.signal.aborted) {
				action.current = null;
				setBusy(false);
			}
		}
	}

	// Sends `enabled` alone, never the form: the toggle must not smuggle a
	// half-typed edit into the stored row or reset verified_at.
	async function onToggle() {
		if (!stored) return;
		setBusy(true);
		try {
			setRowError(await save({ kind, enabled: !stored.enabled }));
		} finally {
			setBusy(false);
		}
	}

	async function onRemove() {
		setBusy(true);
		try {
			setValues(formValues(kind, mode, null));
			setResult({ state: "untested" });
			setRowError(await remove(kind));
		} finally {
			setBusy(false);
		}
	}

	function onMode(next: ChannelMode) {
		setFieldErrors({});
		setRowError(null);
		setMode(next);
		setValues(formValues(kind, next, stored));
	}

	async function onCopy() {
		if (interactionsUrl === null) return;
		// The optional chain this replaced reported a copy that never happened on
		// any origin without the async clipboard API.
		if (!(await copyText(interactionsUrl))) return;
		setCopied(true);
		if (copiedTimer.current) clearTimeout(copiedTimer.current);
		copiedTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
	}

	const detail = stored ? summaryDetail(kind, stored.config) : null;
	const summary = stored
		? detail === null
			? null
			: detail.kind === "mode"
				? channelModeSummary(detail.value)
				: detail.value
		: m.channel_summary_unconfigured();

	return (
		<section
			className="px-3 py-1"
			data-testid={rowId}
			aria-labelledby={`${rowId}-name`}
			aria-disabled={unavailable !== null ? "true" : undefined}
		>
			<div className="flex items-center justify-between gap-3">
				{/* No aria-label: it would replace the accessible name and hide the
				    channel, its summary and its status from a screen reader.
				    An unconfigured row has exactly one action, and this is it. */}
				<button
					type="button"
					className="group/disclosure -mx-1 flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed"
					aria-expanded={open}
					aria-controls={`${rowId}-form`}
					data-testid={`${rowId}-disclosure`}
					disabled={frozen}
					onClick={() => setOpen((o) => !o)}
				>
					{open ? (
						<ChevronDown className="size-4 shrink-0 text-muted-foreground" />
					) : (
						<ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
					)}
					<span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
						<span id={`${rowId}-name`} className="text-sm font-medium">
							{label}
						</span>
						<span className="flex min-w-0 items-center gap-2">
							{summary !== null && (
								<span className="truncate text-xs text-muted-foreground">
									{summary}
								</span>
							)}
							<StatusText state={state} />
						</span>
					</span>
					{!open && !frozen && (
						<span
							data-testid={`${rowId}-action`}
							className="inline-flex h-7 shrink-0 items-center rounded-lg border border-border bg-background px-2.5 text-[0.8rem] font-medium transition-colors duration-(--motion-fast) ease-(--motion-ease) group-hover/disclosure:bg-muted motion-reduce:transition-none dark:border-input dark:bg-input/30"
						>
							{stored ? m.channel_action_edit() : m.channel_action_setup()}
						</span>
					)}
				</button>
				{/* A row with nothing stored has no enabled state to toggle, so it
				    has no switch: role="switch" whose aria-checked never changes on
				    activation breaks the switch contract. */}
				{stored && (
					<Button
						size="sm"
						variant={stored.enabled ? "default" : "outline"}
						role="switch"
						aria-checked={stored.enabled}
						aria-label={m.channel_toggle_label({ channel: label })}
						data-testid={`${rowId}-toggle`}
						className="pointer-coarse:h-11"
						disabled={busy}
						onClick={() => void onToggle()}
					>
						{stored.enabled ? m.toggle_on() : m.toggle_off()}
					</Button>
				)}
			</div>

			{/* Reason text is muted, never faded: opacity on real text fails the
			    contrast gate (shell doc 8). */}
			{unavailable !== null && (
				<p
					className="mb-2 text-xs text-muted-foreground"
					data-testid={`${rowId}-unavailable`}
				>
					{channelWarningMessage(unavailable)}
				</p>
			)}
			{warnings.map((warning) => (
				<p
					key={warning}
					className="mb-2 text-xs text-muted-foreground"
					data-testid={`${rowId}-warning-${warning}`}
				>
					{channelWarningMessage(warning)}
				</p>
			))}

			{!frozen && open && (
				<div
					id={`${rowId}-form`}
					className="mt-1 mb-3 flex flex-col gap-2"
					data-testid={`${rowId}-form`}
				>
					{hasModes(kind) && (
						<fieldset
							className="flex flex-col gap-1"
							aria-describedby={`${rowId}-mode-note`}
							data-testid={`${rowId}-mode`}
						>
							<legend className="text-sm text-muted-foreground">
								{m.channel_mode_legend()}
							</legend>
							<div className="flex gap-2">
								{CHANNEL_MODES.map((option) => {
									const off = option === "app" && appModeDisabled(capabilities);
									return (
										<label
											key={option}
											className={`flex flex-1 items-center gap-2 rounded-lg border px-3 py-2 text-sm${
												off ? " text-muted-foreground" : ""
											}`}
											htmlFor={`${rowId}-mode-${option}`}
										>
											{/* aria-disabled, not `disabled`: a natively disabled
											    radio leaves the tab order, so the reason its
											    aria-describedby points at is unreachable. */}
											<input
												type="radio"
												id={`${rowId}-mode-${option}`}
												name={`${rowId}-mode`}
												value={option}
												checked={mode === option}
												aria-disabled={off || undefined}
												aria-describedby={
													off ? `${rowId}-mode-app-reason` : undefined
												}
												onChange={() => {
													if (off) return;
													onMode(option);
												}}
											/>
											{option === "app"
												? m.channel_mode_app()
												: m.channel_mode_webhook()}
										</label>
									);
								})}
							</div>
							<p
								id={`${rowId}-mode-note`}
								className="text-xs text-muted-foreground"
								data-testid={`${rowId}-mode-note`}
							>
								{mode === "webhook"
									? m.channel_mode_webhook_note({ channel: label })
									: m.channel_mode_app_note({ channel: label })}
							</p>
							{appModeDisabled(capabilities) && (
								<p
									id={`${rowId}-mode-app-reason`}
									className="text-xs text-muted-foreground"
									data-testid={`${rowId}-mode-app-reason`}
								>
									{m.channel_mode_app_unavailable()}
								</p>
							)}
						</fieldset>
					)}

					{mode === "app" && interactionsUrl !== null && (
						<div className="flex flex-col gap-1">
							<p className="text-xs text-muted-foreground">
								{m.channel_app_setup_hint()}
							</p>
							<label
								className="flex flex-col gap-1 text-sm"
								htmlFor={`${rowId}-interactions-url`}
							>
								<span className="text-muted-foreground">
									{m.channel_interactions_url_label()}
								</span>
								<span className="flex gap-2">
									<Input
										id={`${rowId}-interactions-url`}
										readOnly
										value={interactionsUrl}
										data-testid={`${rowId}-interactions-url`}
									/>
									<Button
										size="sm"
										variant="outline"
										data-testid={`${rowId}-copy`}
										onClick={onCopy}
									>
										{copied ? m.channel_copied() : m.channel_copy()}
									</Button>
								</span>
							</label>
						</div>
					)}

					{fields.map((field) => (
						<label
							key={field.key}
							className="flex flex-col gap-1 text-sm"
							htmlFor={`${rowId}-${field.key}`}
						>
							<span className="text-muted-foreground">
								{channelFieldLabel(field.key)}
							</span>
							{/* Masked fields are plain text, not type=password: the stored
							    value never comes back in cleartext, so dot-masking hides
							    only what the user just pasted. No placeholder either -- a
							    stored secret already arrives as the literal MASKED in the
							    value, so a placeholder could only ever appear on a field
							    that has nothing stored (shell doc 2). */}
							<Input
								id={`${rowId}-${field.key}`}
								type={field.secret ? "text" : field.type}
								value={values[field.key] ?? ""}
								autoCapitalize="off"
								autoCorrect="off"
								spellCheck={false}
								data-testid={`${rowId}-${field.key}`}
								aria-invalid={fieldErrors[field.key] !== undefined || undefined}
								aria-describedby={
									fieldErrors[field.key]
										? `${rowId}-${field.key}-error`
										: undefined
								}
								onChange={(e) => {
									setValues((v) => ({ ...v, [field.key]: e.target.value }));
									setFieldErrors((previous) => {
										const next = { ...previous };
										delete next[field.key];
										return next;
									});
								}}
							/>
							{fieldErrors[field.key] && (
								<span
									id={`${rowId}-${field.key}-error`}
									role="alert"
									className="text-xs text-destructive"
								>
									{channelFieldErrorMessage(
										kind,
										field.key,
										fieldErrors[field.key],
									)}
								</span>
							)}
						</label>
					))}

					<div className="mt-1 flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							ref={saveButton}
							data-testid={`${rowId}-save`}
							disabled={busy || unavailable !== null}
							onClick={() => void runChange("save")}
						>
							{m.channel_action_save()}
						</Button>
						<Button
							size="sm"
							variant="outline"
							ref={testButton}
							data-testid={`${rowId}-test`}
							disabled={busy || unavailable !== null}
							onClick={() => void runChange("test")}
						>
							{m.channel_action_test()}
						</Button>
						{stored && (
							<Button
								size="sm"
								variant="ghost"
								data-testid={`${rowId}-remove`}
								disabled={busy}
								onClick={() => void onRemove()}
							>
								{m.channel_action_remove()}
							</Button>
						)}
						{/* One live region per row: five results announced from one
						    shared region would read out the wrong channel's outcome. */}
						<span
							role="status"
							aria-live="polite"
							data-testid={`${rowId}-test-result`}
							className="flex items-center gap-1 text-xs"
						>
							{copied && m.channel_copied_announcement()}
							{(result.state === "verified" || result.state === "sent") && (
								<>
									<Check className="size-3.5 text-success" />
									{acked
										? m.channel_status_test_acked()
										: m.channel_status_test_sent()}
								</>
							)}
							{result.state === "failed" && (
								<>
									<TriangleAlert className="size-3.5 text-destructive" />
									{result.reason}
								</>
							)}
						</span>
					</div>

					{kind === "email" && !acked && (
						<p className="text-xs text-muted-foreground">
							{m.channel_email_verification_required()}
						</p>
					)}
					{rowError && (
						<p
							role="alert"
							className="text-xs text-destructive"
							data-testid={`${rowId}-error`}
						>
							{rowError}
						</p>
					)}
				</div>
			)}
			{confirming && (
				<ConfirmSignInFactor
					action="change-notification-channel"
					returnFocus={confirming === "save" ? saveButton : testButton}
					onClose={() => setConfirming(null)}
					onConfirmed={() => {
						const operation = confirming;
						setConfirming(null);
						void runChange(operation);
					}}
				/>
			)}
		</section>
	);
}

function StatusText({ state }: { state: ReturnType<typeof channelHealth> }) {
	if (state.state === "failing") {
		return (
			<span className="flex items-center gap-1 text-xs text-destructive">
				<TriangleAlert className="size-3.5" />
				{m.channel_status_rejected()} {channelErrorMessage(state.code)}
			</span>
		);
	}
	if (state.state === "verified") {
		const when = relativeTime(state.at);
		// "Verified" is a claim about the ack path, so it is only made once an ack
		// actually came back. A send the provider accepted says only "Sent".
		return state.ackProven ? (
			<span className="flex items-center gap-1 text-xs text-muted-foreground">
				<Check className="size-3.5 text-success" />
				{m.channel_status_verified({ when })}
			</span>
		) : (
			<span className="text-xs text-muted-foreground">
				{m.channel_status_sent_unacked({ when })}
			</span>
		);
	}
	if (state.state === "untested") {
		return (
			<span className="text-xs text-muted-foreground">
				{m.channel_status_untested()}
			</span>
		);
	}
	return null;
}
