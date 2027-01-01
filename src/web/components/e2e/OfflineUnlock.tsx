import { useRef, useState } from "react";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { useKeyring } from "../../lib/e2e/KeyringProvider.tsx";
import { Button } from "../ui/button.tsx";

export function OfflineUnlock({
	onRequestUnlock,
}: {
	onRequestUnlock: (onUnlocked: () => void) => void;
}) {
	const {
		ready,
		state,
		available,
		identity,
		offline,
		offlineKeyCount,
		lockNow,
		forgetDevice,
		storageUnavailable,
	} = useKeyring();
	const [forgetting, setForgetting] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const focusHeading = () =>
		requestAnimationFrame(() => heading.current?.focus());
	if (!ready || !available || state === "unenrolled" || (!identity && !offline))
		return null;
	return (
		<section
			aria-labelledby="offline-encryption-heading"
			className="flex max-w-md flex-col items-center gap-2 border-t pt-4"
		>
			<h2
				id="offline-encryption-heading"
				className="font-semibold"
				ref={heading}
				tabIndex={-1}
			>
				{m.e2e_settings_heading()}
			</h2>
			{state === "unavailable" && <p>{m.e2e_identity_unavailable()}</p>}
			{storageUnavailable && (
				<p role="status">{m.e2e_offline_storage_unavailable()}</p>
			)}
			{state === "locked" && (
				<Button
					onClick={() => onRequestUnlock(focusHeading)}
					data-testid="e2e-offline-unlock"
				>
					{m.e2e_unlock_submit()}
				</Button>
			)}
			{state === "ready" && (
				<>
					<p role="status" data-testid="e2e-offline-status">
						{m.e2e_status_ready()}
					</p>
					<p>{m.e2e_offline_files_require_connection()}</p>
					{offlineKeyCount > 0 ? (
						<p>
							{m.e2e_offline_keys_opened()}{" "}
							<span data-testid="e2e-offline-keys">
								{new Intl.NumberFormat(getLocale()).format(offlineKeyCount)}
							</span>
						</p>
					) : (
						<p>{m.e2e_offline_no_keys()}</p>
					)}
					<Button variant="outline" onClick={lockNow}>
						{m.e2e_lock_now()}
					</Button>
				</>
			)}
			{offline && forgetDevice && (state === "ready" || state === "locked") && (
				<>
					<Button
						variant="outline"
						data-testid="e2e-offline-forget"
						aria-describedby="offline-forget-description"
						disabled={forgetting}
						onClick={() => {
							setForgetting(true);
							void forgetDevice()
								.catch(() => undefined)
								.finally(() => {
									setForgetting(false);
									focusHeading();
								});
						}}
					>
						{m.e2e_forget_device()}
					</Button>
					<p className="text-sm" id="offline-forget-description">
						{m.e2e_offline_forget_description()}
					</p>
				</>
			)}
		</section>
	);
}
