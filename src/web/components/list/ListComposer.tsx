import { useZero } from "@rocicorp/zero/react";
import {
	type Dispatch,
	type SetStateAction,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { addCopyFor } from "@/lib/kind-copy";
import type { ListKind } from "../../../domain/icon-map.ts";
import {
	type KeptSpan,
	normalizeListName,
	parseLeadingAmount,
	parseQuickAdd,
	type QuickAddToken,
	quickAddLabels,
	shiftKeptSpans,
} from "../../../domain/quick-add.ts";
import { randomId } from "../../../domain/random-id.ts";
import { keyBetween } from "../../../domain/sort-key.ts";
import type { TitleCandidate } from "../../../domain/title-suggest.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { mutators } from "../../../zero/mutators.ts";
import type { Label, List, schema, Task } from "../../../zero/schema.gen.ts";
import { mutationErrorMessage } from "../../lib/mutator-messages.ts";
import { TokenChips } from "../quickadd/TokenChips.tsx";
import { TitleSuggestInput } from "./TitleSuggestInput.tsx";

const READ_ONLY_ID = "list-read-only";
const REASON_ID = "list-composer-reason";

// Owned by ListView: the phone layout mounts this component in a different
// place when the list empties, fills or regroups. The draft and the focus must
// outlive that move.
export type ComposerDraft = {
	text: string;
	kept: KeptSpan[];
	refused?: readonly string[];
};
export const EMPTY_DRAFT: ComposerDraft = { text: "", kept: [] };
export type ComposerFocus = {
	listId: string;
	testId: string | undefined;
	selection: [number, number, "forward" | "backward" | "none"] | null;
};

// The in-list add field. Tasks, projects and checklists read the quick-add
// grammar; shopping reads only a leading amount; habits stay literal. A chip
// is a reading of the text, never a rewrite of it: the words stay in the field
// until the user removes them, and a chip can always go back to plain words.
export function ListComposer({
	list,
	kind,
	lists,
	tasks,
	labels,
	canAttach,
	isDesktop,
	inputRef,
	candidates,
	run,
	draft,
	onDraft,
	focusHandoff,
}: {
	list: List;
	kind: ListKind;
	lists: List[];
	tasks: Task[];
	labels: Label[];
	canAttach: boolean;
	isDesktop: boolean;
	inputRef: React.RefObject<HTMLInputElement | null>;
	candidates: readonly TitleCandidate[];
	run: (mutation: { client: Promise<unknown> }) => Promise<boolean>;
	draft: ComposerDraft;
	onDraft: Dispatch<SetStateAction<ComposerDraft>>;
	/** Written by the unmounting composer, read by its replacement. */
	focusHandoff: React.RefObject<ComposerFocus | null>;
}) {
	const zero = useZero<typeof schema>();
	const rootRef = useRef<HTMLDivElement>(null);
	const addCopy = addCopyFor(kind);
	const { text, kept } = draft;
	const inFlight = useRef(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [added, setAdded] = useState<{ list: string; id: string } | null>(null);
	const mode =
		kind === "shopping" ? "amount" : kind === "habits" ? "text" : "quick";

	const workspaceLists = useMemo(
		() => lists.filter((l) => l.workspaceId === list.workspaceId),
		[lists, list.workspaceId],
	);
	const locale = getLocale();
	const quick = useMemo(() => {
		if (mode !== "quick") return null;
		const parsed = parseQuickAdd(
			text,
			undefined,
			locale,
			workspaceLists.map((l) => l.title),
			kept,
		);
		// Nothing left to name the task: save the words as typed instead.
		return parsed.title ? parsed : null;
	}, [mode, text, locale, workspaceLists, kept]);
	const amount = useMemo(() => {
		if (mode !== "amount") return null;
		const parsed = parseLeadingAmount(text);
		if (!parsed) return null;
		const { start, end, text: word } = parsed.token;
		return kept.some(
			(k) => k.start === start && k.end === end && k.text === word,
		)
			? null
			: parsed;
	}, [mode, text, kept]);

	const listToken = quick?.tokens.find((t) => t.type === "list");
	const matches = quick?.listName
		? workspaceLists.filter(
				(l) =>
					normalizeListName(l.title) ===
					normalizeListName(quick.listName ?? ""),
			)
		: [];
	// A name shared by several lists in this workspace means the open one when
	// it is among them; otherwise the choice is the user's.
	const target = !listToken
		? list
		: matches.length === 1
			? matches[0]
			: (matches.find((l) => l.id === list.id) ?? null);
	const listProblem = listToken != null && target == null;
	const problemText = listProblem
		? matches.length > 1
			? m.quickadd_choose_list()
			: m.quickadd_list_not_found({ list: quick?.listName ?? "" })
		: null;

	const workspaceLabels = labels.filter(
		(l) => l.workspaceId === list.workspaceId,
	);
	const unknownLabels = new Set(
		(quick?.labels ?? [])
			.filter(
				(n) =>
					!workspaceLabels.some(
						(l) => l.name.toLowerCase() === n.toLowerCase(),
					),
			)
			.map((n) => n.toLowerCase()),
	);
	const chips: QuickAddToken[] = quick
		? quick.tokens.filter((t) => t.type !== "list" || !listProblem)
		: amount
			? [amount.token]
			: [];

	// A move is an unmount and a mount in one commit, so the cleanup still sees
	// the old element focused and the setup runs before anything is painted.
	useLayoutEffect(() => {
		const root = rootRef.current;
		const carried = focusHandoff.current;
		focusHandoff.current = null;
		if (carried?.listId === list.id) {
			const field = inputRef.current;
			const target =
				root?.querySelector<HTMLElement>(`[data-testid="${carried.testId}"]`) ??
				field;
			target?.focus();
			if (target === field && carried.selection)
				field?.setSelectionRange(...carried.selection);
		}
		return () => {
			const active = document.activeElement;
			if (!(active instanceof HTMLElement) || !root?.contains(active)) return;
			focusHandoff.current = {
				listId: list.id,
				testId: active.dataset.testid,
				selection:
					active instanceof HTMLInputElement
						? [
								active.selectionStart ?? 0,
								active.selectionEnd ?? 0,
								active.selectionDirection ?? "none",
							]
						: null,
			};
		};
	}, [list.id, inputRef, focusHandoff]);

	useEffect(() => {
		if (!added) return;
		const timer = setTimeout(() => setAdded(null), 4000);
		return () => clearTimeout(timer);
	}, [added]);

	function change(next: string) {
		setAdded(null);
		setSubmitError(null);
		onDraft((current) => ({
			...current,
			text: next,
			kept: shiftKeptSpans(text, next, kept),
		}));
	}

	function keepAsText(token: QuickAddToken) {
		const { start, end, text: word } = token;
		onDraft((current) => ({
			...current,
			kept: [...kept, { start, end, text: word }],
		}));
		inputRef.current?.focus();
	}

	// One Backspace right after a chip's words gives the words back instead of
	// deleting a letter of them.
	function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
		if (event.key !== "Backspace" || event.nativeEvent.isComposing) return;
		const { selectionStart, selectionEnd } = event.currentTarget;
		if (selectionStart !== selectionEnd) return;
		const token = chips.find((t) => t.end === selectionStart);
		if (!token) return;
		event.preventDefault();
		keepAsText(token);
	}

	async function create() {
		const raw = text.trim();
		if (!raw || !canAttach || listProblem || !target || inFlight.current)
			return;
		setSubmitError(null);
		let labelsToAttach: string[];
		try {
			labelsToAttach = quickAddLabels(quick?.labels ?? []);
		} catch (error) {
			setSubmitError(mutationErrorMessage(error, m.mutation_failed));
			return;
		}
		inFlight.current = true;
		let created = false;
		onDraft((current) => ({ ...EMPTY_DRAFT, refused: current.refused }));
		try {
			const title = quick?.title ?? amount?.title ?? raw;
			const lastKey = tasks
				.filter((t) => t.listId === target.id && t.parentId == null)
				.reduce<string | null>(
					(max, t) => (max == null || t.sortKey > max ? t.sortKey : max),
					null,
				);
			const id = randomId();
			created = await run(
				zero.mutate(
					mutators.task.create({
						id,
						listId: target.id,
						title,
						sortKey: keyBetween(lastKey, null),
						...(quick?.dueAt
							? { dueAt: quick.dueAt.getTime(), dueAllDay: quick.dueAllDay }
							: {}),
						...(quick?.priority ? { priority: quick.priority } : {}),
						...(amount
							? {
									quantity: amount.quantity,
									...(amount.unit ? { unit: amount.unit } : {}),
								}
							: {}),
					}),
				),
			);
			if (!created) return;
			const labelIds: string[] = [];
			for (const name of labelsToAttach) {
				const existing = workspaceLabels.find(
					(l) => l.name.toLowerCase() === name.toLowerCase(),
				);
				if (existing) {
					labelIds.push(existing.id);
					continue;
				}
				const labelId = randomId();
				const made = await run(
					zero.mutate(
						mutators.label.create({
							id: labelId,
							workspaceId: list.workspaceId,
							name,
						}),
					),
				);
				if (!made) return;
				labelIds.push(labelId);
			}
			if (
				labelIds.length > 0 &&
				!(await run(
					zero.mutate(mutators.taskLabel.set({ taskId: id, labelIds })),
				))
			)
				return;
			// A task filed in another list is not on this screen, so say where it went.
			if (target.id !== list.id)
				setAdded({ list: target.title, id: randomId() });
		} finally {
			if (!created)
				onDraft((current) => {
					if (!current.text) return { ...draft, refused: current.refused };
					if (
						current.text === draft.text ||
						current.refused?.includes(draft.text)
					)
						return current;
					return {
						...current,
						refused: [...(current.refused ?? []), draft.text],
					};
				});
			inFlight.current = false;
		}
	}

	const describedBy =
		[!canAttach && READ_ONLY_ID, (problemText || submitError) && REASON_ID]
			.filter(Boolean)
			.join(" ") || undefined;
	const blocked = !canAttach || listProblem;

	return (
		<div
			ref={rootRef}
			className={
				isDesktop ? "mb-5 flex flex-col gap-1" : "mt-2 flex flex-col gap-1"
			}
		>
			<div data-reading-inline-add className="flex gap-2">
				<TitleSuggestInput
					inputRef={inputRef}
					data-testid="new-task"
					disabled={!canAttach}
					aria-describedby={describedBy}
					placeholder={addCopy.placeholder()}
					value={text}
					onChange={change}
					onKeyDown={onKeyDown}
					onSubmit={() => void create()}
					candidates={candidates}
					listId={list.id}
				/>
				<Button
					data-testid="new-task-submit"
					disabled={blocked}
					aria-describedby={describedBy}
					type="button"
					className="min-h-11 md:min-h-0"
					onClick={() => void create()}
				>
					{addCopy.action()}
				</Button>
			</div>
			{chips.length > 0 && (
				<div
					className="flex h-11 items-center overflow-x-auto overflow-y-hidden"
					data-testid="list-composer-chips"
				>
					<TokenChips
						tokens={chips}
						unknownLabels={unknownLabels}
						onRemove={keepAsText}
						removeLabel={(token) => m.list_add_chip_keep({ token })}
					/>
				</div>
			)}
			{!canAttach && (
				<p id={READ_ONLY_ID} className="text-xs text-muted-foreground">
					{m.workspace_read_only()}
				</p>
			)}
			{(problemText || submitError) && (
				<p
					id={REASON_ID}
					role="status"
					className="text-xs text-muted-foreground"
				>
					{problemText ?? submitError}
				</p>
			)}
			{draft.refused?.map((refused) => (
				<div key={refused} className="flex items-start gap-2 text-xs">
					<p
						role="status"
						className="min-w-0 break-words text-muted-foreground"
					>
						{m.list_add_refused()} <bdi>{refused}</bdi>
					</p>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() =>
							onDraft((current) => ({
								...current,
								refused: current.refused?.filter((value) => value !== refused),
							}))
						}
					>
						{m.sync_rejected_dismiss()}
					</Button>
				</div>
			))}
			<div role="status" aria-live="polite" className="sr-only">
				{added && (
					<span key={added.id}>
						{m.quickadd_added_to({ list: added.list })}
					</span>
				)}
			</div>
			{added && (
				<p aria-hidden="true" className="text-xs text-muted-foreground">
					{m.quickadd_added_to({ list: added.list })}
				</p>
			)}
		</div>
	);
}
