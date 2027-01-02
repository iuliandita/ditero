import { TriangleAlert } from "lucide-react";
import {
	type RefObject,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import { m } from "../../../paraglide/messages.js";
import { copyText } from "../../lib/clipboard.ts";
import type { PrivateEdit } from "../../lib/private-edit-queue.ts";
import {
	subscribeToUnlockedKeys,
	unlockedKeys,
} from "../../lib/unlocked-keys.ts";
import {
	discardStuckEdits,
	type HeldEdits,
	heldEdits,
	subscribeToHeldEdits,
} from "../../lib/zero-lifecycle.ts";
import { useConfirm } from "../ui/confirm.tsx";
import { EditTextField, editTextLabel } from "./EditTextField.tsx";

// Edits that could not be saved hold back the ones behind them and every exit,
// so this stays above all routes, the sign-in page included.
export function HeldEditsNotice() {
	const held = useSyncExternalStore(subscribeToHeldEdits, heldEdits, heldEdits);
	const list = useRef<HTMLDivElement>(null);
	if (held.length === 0) return null;
	return (
		<div
			ref={list}
			className="fixed inset-x-2 top-2 z-50 mx-auto flex max-h-[calc(100dvh-1rem)] max-w-lg flex-col gap-2 overflow-y-auto"
		>
			{held.map((edits) => (
				<HeldEditsAlert key={edits.id} held={edits} list={list} />
			))}
		</div>
	);
}

// "privateTask.create" reads like "task.create".
const labelOf = (name: PrivateEdit["name"]) =>
	editTextLabel(
		name.replace(/^private(.)/, (_, first: string) => first.toLowerCase()),
		m.sync_earlier_recovery_unsupported,
	);

// A discarded edit takes its button with it, and the keyboard user's place.
function restoreFocus(opener: Element | null, list: HTMLElement | null) {
	if (opener?.isConnected) return (opener as HTMLElement).focus();
	const title = list?.querySelector("h2");
	const next = title ?? document.querySelector("main");
	if (!next) return;
	next.tabIndex = -1;
	next.focus({ preventScroll: true });
}

function HeldEditsAlert({
	held,
	list,
}: {
	held: HeldEdits;
	list: RefObject<HTMLDivElement | null>;
}) {
	const titleId = useId();
	const { queue, failed, pending, stuck } = held;
	const confirm = useConfirm();
	const refused = failed?.reason === "refused";

	async function discard(count: number, run: () => void) {
		const opener = document.activeElement;
		const confirmed = await confirm({
			body: m.private_edits_discard_confirm({ count }),
			confirmLabel: m.private_edits_discard_confirm_action(),
			destructive: true,
		});
		// The answer is only about the edits that were on screen.
		if (confirmed && heldEdits().includes(held)) run();
		// Once the dialog and the discarded edit have left the page.
		setTimeout(() => restoreFocus(opener, list.current));
	}

	return (
		<section
			aria-labelledby={titleId}
			data-testid="held-edits-notice"
			data-reason={stuck > 0 ? "stuck" : (failed?.reason ?? "waiting")}
			className="flex gap-3 rounded-md border border-warning bg-background p-3 text-sm shadow-lg"
		>
			<TriangleAlert
				aria-hidden
				className="mt-0.5 size-4 shrink-0 text-warning"
			/>
			<div className="flex min-w-0 flex-1 flex-col gap-2">
				<h2 id={titleId} className="font-medium outline-none">
					{m.private_edits_title()}
				</h2>
				<p role="alert" className="text-muted-foreground">
					{stuck > 0
						? m.sync_store_stuck({ count: stuck })
						: refused
							? m.private_edits_refused()
							: m.private_edits_waiting()}
				</p>
				{pending > 0 && stuck === 0 && (
					<p className="text-xs text-muted-foreground tabular-nums">
						{m.private_edits_count({ count: pending })}
					</p>
				)}
				{queue && pending > 0 && <UnsavedText held={held} />}
				<div className="flex flex-wrap gap-2">
					{queue && failed && !refused && (
						<Button
							size="sm"
							className="min-h-11 md:min-h-8"
							onClick={() => queue.retry(unlockedKeys())}
						>
							{m.action_retry()}
						</Button>
					)}
					{queue && failed && (
						<Button
							variant="destructive"
							size="sm"
							className="min-h-11 md:min-h-8"
							onClick={() => void discard(1, () => queue.discard("first"))}
						>
							{m.private_edits_discard()}
						</Button>
					)}
					{queue && stuck === 0 && (pending > 1 || !failed) && (
						<Button
							variant="outline"
							size="sm"
							className="min-h-11 md:min-h-8"
							onClick={() => void discard(pending, () => queue.discard("all"))}
						>
							{m.private_edits_discard_all()}
						</Button>
					)}
					{stuck > 0 && (
						<Button
							variant="destructive"
							size="sm"
							className="min-h-11 md:min-h-8"
							onClick={() =>
								void discard(stuck, () => {
									if (discardStuckEdits(held)) window.location.reload();
								})
							}
						>
							{m.sync_store_stuck_discard()}
						</Button>
					)}
				</div>
			</div>
		</section>
	);
}

// What the user wrote, to read and copy before discarding it. Only while the
// workspace it belongs to is unlocked.
function UnsavedText({ held: { queue, userID } }: { held: HeldEdits }) {
	const keys = useSyncExternalStore(
		subscribeToUnlockedKeys,
		unlockedKeys,
		unlockedKeys,
	);
	const [copied, setCopied] = useState<string | null>(null);
	const [copyFailed, setCopyFailed] = useState(false);
	const written = (queue?.unsaved() ?? []).flatMap((edit, index) => {
		const fields = Object.entries(edit.text ?? {}).filter(
			(field): field is [string, string] => typeof field[1] === "string",
		);
		return fields.length > 0 ? [{ edit, index, fields }] : [];
	});
	if (written.length === 0) return null;
	const readable = written.filter(
		({ edit }) =>
			keys?.userId === userID && keys.activeKey(edit.args.workspaceId),
	);

	async function copy(id: string, text: string) {
		const done = await copyText(text).catch(() => false);
		setCopied(done ? id : null);
		setCopyFailed(!done);
	}

	return (
		<>
			{readable.length < written.length && (
				<p className="text-muted-foreground">{m.private_edits_locked()}</p>
			)}
			{readable.length > 0 && (
				<ul className="flex max-h-60 flex-col gap-2 overflow-y-auto">
					{readable.map(({ edit, index, fields }) => (
						<li key={index} className="flex flex-col gap-1">
							<h3 className="text-xs font-medium">{labelOf(edit.name)}</h3>
							{fields.map(([field, text]) => (
								<EditTextField
									key={field}
									field={field}
									text={text}
									copied={copied === `${index}.${field}`}
									onCopy={() => void copy(`${index}.${field}`, text)}
									testId="held-edit-text"
								/>
							))}
						</li>
					))}
				</ul>
			)}
			{copyFailed && (
				<p className="text-destructive">{m.refused_edits_copy_failed()}</p>
			)}
		</>
	);
}
