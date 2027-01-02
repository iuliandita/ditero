import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import type { SealedTextField } from "../../../domain/e2e/text.ts";
import type { PrivateRecovery } from "../../../domain/refused-edit.ts";
import { m } from "../../../paraglide/messages.js";
import { usePrivateField } from "../../hooks/usePrivateField.ts";
import { copyText } from "../../lib/clipboard.ts";
import type {
	PrivateFieldRef,
	PrivateText,
} from "../../lib/e2e/private-text.ts";
import {
	subscribeToUnlockedKeys,
	unlockedKeys,
} from "../../lib/unlocked-keys.ts";
import { UnlockDialog } from "../e2e/UnlockDialog.tsx";
import { EditTextField } from "./EditTextField.tsx";
import { privateTextProblem } from "./private-text-problem.ts";

export function usePrivateLocked(userId: string): boolean {
	const locked = () => {
		const keys = unlockedKeys();
		return keys?.userId !== userId || keys.generation() === undefined;
	};
	return useSyncExternalStore(subscribeToUnlockedKeys, locked, locked);
}

// One notice for everything in view that is still sealed.
export function UnlockToRead({
	userId,
	message,
}: {
	userId: string;
	message: string;
}) {
	const locked = usePrivateLocked(userId);
	// The dialog can still have a new recovery code to show once it is unlocked.
	const [asking, setAsking] = useState(false);
	return (
		<>
			{locked && (
				<div
					data-testid="private-locked"
					className="flex flex-col items-start gap-2"
				>
					<p className="text-muted-foreground">{message}</p>
					<Button
						size="sm"
						className="min-h-11 md:min-h-8"
						onClick={() => setAsking(true)}
					>
						{m.e2e_unlock_submit()}
					</Button>
				</div>
			)}
			{asking && <UnlockDialog open userId={userId} onOpenChange={setAsking} />}
		</>
	);
}

// The sealed text of one edit. It opens by itself: the row it was written for
// may be gone.
export function PrivateEditFields({
	text,
	recovery: { workspaceId, id, fields },
	isCurrent = () => true,
	onCopied,
	testId,
}: {
	text: PrivateText;
	recovery: PrivateRecovery;
	isCurrent?: () => boolean;
	onCopied: () => void;
	testId?: string;
}) {
	const [copied, setCopied] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	async function copy(ref: PrivateFieldRef) {
		// Read again: it can have locked since the button was drawn.
		const now = text.read(ref);
		if (now.status !== "ready" || !isCurrent()) return;
		const done = await copyText(now.text);
		if (!isCurrent()) return;
		setCopied(done ? ref.field : null);
		setFailed(!done);
		if (done) onCopied();
	}

	return (
		<>
			{(Object.entries(fields) as [SealedTextField, string][]).map(
				([field, value]) => (
					<PrivateEditField
						key={field}
						text={text}
						field={{ workspaceId, rowId: id, field, value }}
						copied={copied === field}
						onCopy={copy}
						testId={testId}
					/>
				),
			)}
			{failed && (
				<p role="alert" className="text-destructive">
					{m.refused_edits_copy_failed()}
				</p>
			)}
		</>
	);
}

function PrivateEditField({
	text,
	field,
	copied,
	onCopy,
	testId,
}: {
	text: PrivateText;
	field: PrivateFieldRef;
	copied: boolean;
	onCopy: (field: PrivateFieldRef) => Promise<void>;
	testId?: string;
}) {
	const state = usePrivateField(text, field);
	if (state.status === "locked" || state.status === "absent") return null;
	if (state.status !== "ready")
		return (
			<p className="text-muted-foreground" data-status={state.status}>
				{state.status === "loading"
					? m.app_loading()
					: privateTextProblem(state.status)}
			</p>
		);
	return (
		<EditTextField
			field={field.field.slice(field.field.indexOf(".") + 1)}
			text={state.text}
			copied={copied}
			onCopy={() => void onCopy(field)}
			testId={testId}
		/>
	);
}
