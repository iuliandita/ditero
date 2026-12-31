import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { m } from "../../../paraglide/messages.js";

// Shown again on every start while the earlier database still holds edits, or
// while the check for them could not finish.
export function EarlierEditsNotice({
	found,
	incomplete,
	unreadable = false,
	onDiscardDamaged,
	onDismiss,
}: {
	found: boolean;
	incomplete: boolean;
	// Some edits in a damaged copy cannot be read.
	unreadable?: boolean;
	// Set when a damaged copy can be deleted.
	onDiscardDamaged?: () => Promise<void>;
	onDismiss: () => void;
}) {
	const confirm = useConfirm();
	const [discarding, setDiscarding] = useState(false);
	const [failed, setFailed] = useState(false);

	async function discard() {
		if (
			!(await confirm({
				body: m.sync_damaged_edits_delete_confirm(),
				confirmLabel: m.action_delete(),
				destructive: true,
			}))
		)
			return;
		setDiscarding(true);
		setFailed(false);
		try {
			await onDiscardDamaged?.();
		} catch (error) {
			console.error("Deleting damaged local data failed", error);
			setFailed(true);
		} finally {
			setDiscarding(false);
		}
	}

	return (
		<div
			role="alert"
			data-testid="earlier-unsynced-edits"
			className="fixed inset-x-2 top-2 z-50 mx-auto flex max-w-lg gap-3 rounded-md border border-warning bg-background p-3 text-sm shadow-lg"
		>
			<TriangleAlert
				aria-hidden
				className="mt-0.5 size-4 shrink-0 text-warning"
			/>
			<div className="flex flex-col gap-2">
				<p className="font-medium">
					{found
						? m.sync_earlier_edits_title()
						: m.sync_earlier_edits_incomplete_title()}
				</p>
				{found && (
					<p className="text-muted-foreground">
						{m.sync_earlier_edits_detail()}
					</p>
				)}
				{incomplete && (
					<p className="text-muted-foreground">
						{m.sync_earlier_edits_incomplete_detail()}
					</p>
				)}
				{unreadable && (
					<p className="text-muted-foreground">
						{m.sync_damaged_edits_detail()}
					</p>
				)}
				{failed && <p className="text-destructive">{m.mutation_failed()}</p>}
				<div className="flex flex-wrap gap-2">
					<Button variant="outline" size="sm" onClick={onDismiss}>
						{m.sync_rejected_dismiss()}
					</Button>
					{onDiscardDamaged && (
						<Button
							variant="destructive"
							size="sm"
							disabled={discarding}
							onClick={() => void discard()}
						>
							{m.sync_damaged_edits_delete()}
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}
