import { useQuery, useZero } from "@rocicorp/zero/react";
import {
	CalendarClock,
	Check,
	ChevronRight,
	Flag,
	ListChecks,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import {
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { checkShapeFor, checkToneFor } from "@/lib/check-shape";
import {
	CHECK_POP,
	strikeClass,
	useJustCompleted,
} from "@/lib/completion-feedback";
import {
	formatDue,
	isOverdue,
	priorityLabel,
	priorityMeta,
} from "@/lib/task-display";
import { cn } from "@/lib/utils";
import type { ListKind } from "../../../domain/icon-map.ts";
import { randomId } from "../../../domain/random-id.ts";
import type { Role } from "../../../domain/role.ts";
import { snapshotTask } from "../../../domain/template.ts";
import { m } from "../../../paraglide/messages.js";
import { mutators } from "../../../zero/mutators.ts";
import { queries } from "../../../zero/queries.ts";
import type { Label, schema, Task } from "../../../zero/schema.gen.ts";
import { useLocalDay } from "../../hooks/useLocalDay.ts";
import { useTaskImportActivationMap } from "../../hooks/useTaskImportActivation.ts";
import { useUserPref } from "../../hooks/useUserPref.ts";
import { formatDayKey } from "../../lib/intl-format.ts";
import { runMutation } from "../../lib/run-mutation.ts";
import { templateLimitMessage } from "../../lib/template-limit-message.ts";
import type { HabitOccurrence } from "../../views/habit-occurrence.ts";
import { ReminderChip } from "../task/ReminderChip.tsx";
import { useConfirm } from "../ui/confirm.tsx";
import { RowActions, useRowContextMenu } from "../ui/row-actions.tsx";
import { AssigneeNames } from "./AssigneeNames.tsx";
import { CompletedBy } from "./CompletedBy.tsx";
import { type RowSelection, SelectToggle } from "./SelectToggle.tsx";
import {
	TaskSourceContext,
	type TaskSourceWorkspace,
} from "./TaskSourceContext.tsx";
import { type Due, taskActions } from "./taskActions.ts";

export type { RowSelection } from "./SelectToggle.tsx";

export type RowHandlers = {
	onToggle: (id: string, done: boolean) => void;
	onOpenDetail: (task: Task) => void;
	onSchedule?: (task: Task) => void;
};

const SWIPE_THRESHOLD = 72;

// Touch swipe on a task row (design 2.6): right = toggle done (green; a done
// row un-completes, an open row completes), left = schedule (blue). Touch-only
// so it never competes with mouse click or the reorder handle; vertical scroll
// is preserved via touch-action pan-y. Under prefers-reduced-motion the finger-
// follow transform still tracks directly but the snap/commit transition is
// dropped for an instant state change.
function SwipeRow({
	children,
	onComplete,
	onSchedule,
	surface = "bg-background",
}: {
	children: ReactNode;
	surface?: string;
	onComplete?: () => void;
	onSchedule?: () => void;
}) {
	const reduce = useReducedMotion();
	const [dx, setDx] = useState(0);
	const dxRef = useRef(0);
	const start = useRef<{ x: number; y: number; active: boolean } | null>(null);
	// True once a swipe activated in this gesture, so the synthesized click the
	// browser fires on release (even for a sub-threshold drag) is swallowed
	// instead of opening the task detail behind the row.
	const moved = useRef(false);

	function setOffset(v: number) {
		dxRef.current = v;
		setDx(v);
	}
	function onPointerDown(e: ReactPointerEvent) {
		moved.current = false;
		if (e.pointerType !== "touch") return;
		if (!onComplete && !onSchedule) return;
		start.current = { x: e.clientX, y: e.clientY, active: false };
	}
	function onPointerMove(e: ReactPointerEvent) {
		const s = start.current;
		if (!s) return;
		const mx = e.clientX - s.x;
		const my = e.clientY - s.y;
		if (!s.active) {
			if (Math.abs(mx) < 10) return;
			// Vertical intent -> release so the list scrolls normally.
			if (Math.abs(mx) <= Math.abs(my)) {
				start.current = null;
				return;
			}
			if ((mx > 0 && !onComplete) || (mx < 0 && !onSchedule)) {
				start.current = null;
				return;
			}
			s.active = true;
			moved.current = true;
			e.currentTarget.setPointerCapture?.(e.pointerId);
		}
		let v = mx;
		if (v < 0 && !onSchedule) v = 0; // no left action -> no left travel
		setOffset(Math.max(-140, Math.min(140, v)));
	}
	function cancelSwipe() {
		start.current = null;
		setOffset(0);
	}
	function onPointerUp() {
		const s = start.current;
		start.current = null;
		if (s?.active) {
			if (dxRef.current >= SWIPE_THRESHOLD) onComplete?.();
			else if (dxRef.current <= -SWIPE_THRESHOLD && onSchedule) onSchedule();
		}
		setOffset(0);
	}
	function onClickCapture(e: ReactMouseEvent) {
		if (!moved.current) return;
		// Swallow the click synthesized after an active swipe (any distance).
		e.preventDefault();
		e.stopPropagation();
		moved.current = false;
	}

	const active = start.current?.active ?? false;
	return (
		<div className="relative overflow-hidden">
			{onComplete && (
				<div
					className="pointer-events-none absolute inset-y-0 start-0 flex items-center ps-3 text-success"
					style={{ opacity: dx > 0 ? 1 : 0 }}
				>
					<Check className="size-4" />
				</div>
			)}
			{onSchedule && (
				<div
					className="pointer-events-none absolute inset-y-0 end-0 flex items-center pe-3 text-info"
					style={{ opacity: dx < 0 ? 1 : 0 }}
				>
					<CalendarClock className="size-4" />
				</div>
			)}
			<div
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={cancelSwipe}
				onLostPointerCapture={(e) => {
					// A child's implicit touch capture transfers to this swipe surface.
					if (e.target === e.currentTarget) cancelSwipe();
				}}
				onClickCapture={onClickCapture}
				className={cn("touch-pan-y", surface)}
				style={{
					transform: `translateX(${dx}px)`,
					transition:
						active || reduce
							? "none"
							: "transform var(--motion-base) var(--motion-ease)",
				}}
			>
				{children}
			</div>
		</div>
	);
}

function DueChip({ task, omitToday }: { task: Task; omitToday: boolean }) {
	if (task.dueAt == null) return null;
	const label = formatDue(task.dueAt, task.dueAllDay, omitToday);
	if (!label) return null;
	return (
		<span
			className={cn(
				"shrink-0 text-xs",
				isOverdue(task) ? "text-destructive" : "text-muted-foreground",
			)}
		>
			{label}
		</span>
	);
}

// Fill density carries the level without hue: solid high, tinted medium, open
// low. The ring and the flag carry the priority color on top of that.
const FLAG_FILL: Record<number, string> = {
	3: "fill-current",
	2: "fill-current/30",
	1: "fill-none",
};

// Sits right after the title, so the word lives in the accessible name. High
// contrast and forced colors show it (index.css), since fill alone is a weak cue.
function PriorityFlag({
	id,
	priority,
}: {
	id: string;
	priority: number | null | undefined;
}) {
	const meta = priorityMeta(priority);
	if (!meta) return null;
	const label = priorityLabel(priority);
	return (
		<span
			id={id}
			role="img"
			aria-label={m.task_priority_aria({ priority: label })}
			data-testid="task-priority"
			data-priority={meta.value}
			className="inline-flex h-5 shrink-0 items-center gap-1"
		>
			<span
				aria-hidden
				data-testid="task-priority-text"
				className="hidden text-xs text-muted-foreground"
			>
				{label}
			</span>
			<Flag
				aria-hidden
				className={cn("size-3.5", meta.color, FLAG_FILL[meta.value])}
			/>
		</span>
	);
}

function SubtaskCount({ done, total }: { done: number; total: number }) {
	return (
		<span
			data-testid="subtask-count"
			className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"
		>
			<ListChecks aria-hidden className="size-3" />
			<span aria-hidden>{m.task_subtask_progress({ done, total })}</span>
			<span className="sr-only">
				{m.task_subtask_progress_aria({ done, total })}
			</span>
		</span>
	);
}

export function TaskRow({
	task,
	kind,
	subtasks,
	labels,
	handlers,
	selection,
	variant = "row",
	surface,
	density,
	list,
	sourceContext,
	sourceWorkspace,
	parentContext,
	occurrence,
	omitToday = false,
}: {
	task: Task;
	kind: ListKind;
	subtasks: Task[];
	labels: Label[];
	handlers: RowHandlers;
	selection?: RowSelection;
	// "card" is the board surface: two-line titles and top-aligned controls.
	variant?: "row" | "card";
	// The fill the row sits on, so its swipe layer never reads as an inner box.
	// A board card and a dashboard panel are card; a dialog is popover.
	surface?: "card" | "popover";
	density?: "dashboard";
	// Shown when the surface mixes lists, so a row says where it lives.
	list?: { title: string; icon: string | null } | null;
	sourceContext?: string;
	sourceWorkspace?: TaskSourceWorkspace;
	parentContext?: ReactNode;
	occurrence?: HabitOccurrence;
	// The Today view already names the day, so a row leaves it out.
	omitToday?: boolean;
}) {
	const card = variant === "card";
	const dashboard = density === "dashboard";
	const [expanded, setExpanded] = useState(false);
	const [editError, setEditError] = useState<string | null>(null);
	const zero = useZero<typeof schema>();
	const confirm = useConfirm();
	const [lists] = useQuery(queries.lists.mine());
	const [memberships] = useQuery(queries.memberships.mine());
	const [allTasks] = useQuery(queries.tasks.mine());
	const activation = useTaskImportActivationMap();
	const activationStatus = activation.statusForTask(task.id);
	const canEdit = activation.canWriteTask(task.id);
	// A checklist row is just a tick; a card elsewhere still owes its cues.
	const bare = kind === "checklist" && !card;
	const doneCount = subtasks.filter((s) => s.done).length;
	const total = subtasks.length;
	const progress = total > 0 ? doneCount / total : 0;
	const displayedDone = occurrence?.done ?? task.done ?? false;
	const canToggle = canEdit && (occurrence?.canToggle ?? true);
	const justCompleted = useJustCompleted(displayedDone);
	const { pref } = useUserPref();
	const today = useLocalDay(pref.timezone);

	// The caller's role in the workspace owning this task's list. The mutators
	// re-check on write; this only keeps the menu from offering a refusal.
	const role = useMemo<Role | null>(() => {
		const list = lists.find((l) => l.id === task.listId);
		if (!list) return null;
		const mine = memberships.find(
			(mem) =>
				mem.userId === zero.userID && mem.workspaceId === list.workspaceId,
		);
		return (mine?.role as Role) ?? null;
	}, [lists, memberships, task.listId, zero.userID]);

	function update(fields: Partial<Due> & { priority?: number }) {
		if (!canEdit) return;
		setEditError(null);
		void zero
			.mutate(mutators.task.update({ id: task.id, ...fields }))
			.client.catch(() => setEditError(m.activation_task_change_failed()));
	}

	async function removeTask() {
		// Counted from the synced task set, not the `subtasks` prop: three of the
		// four TaskRow surfaces pass [], and task.delete cascades children, so the
		// prop would understate the blast radius the confirm exists to state.
		const count = allTasks.filter((t) => t.parentId === task.id).length;
		const ok = await confirm({
			title: m.task_delete_title(),
			body:
				count > 0
					? m.task_delete_confirm_subtasks({ title: task.title, count })
					: m.task_delete_confirm({ title: task.title }),
			confirmLabel: m.action_delete(),
			destructive: true,
		});
		if (!ok) return;
		void zero
			.mutate(mutators.task.delete({ id: task.id }))
			.client.catch((e) => console.error("task.delete failed", e));
	}

	// Snapshot this task with one level of subtasks into a workspace template; it
	// then appears in the list header's add-from-template menu. Subtasks come from
	// the synced set, not the `subtasks` prop, for the same reason removeTask
	// counts there: three of the four TaskRow surfaces pass [].
	function saveAsTemplate() {
		const list = lists.find((l) => l.id === task.listId);
		if (!list) return;
		const subs = allTasks
			.filter((t) => t.parentId === task.id)
			.sort((a, b) => (a.sortKey < b.sortKey ? -1 : 1));
		const content = snapshotTask(task, subs);
		const limit = templateLimitMessage(task.title, content);
		if (limit) {
			setEditError(limit);
			return;
		}
		setEditError(null);
		void runMutation(
			zero.mutate(
				mutators.template.save({
					id: randomId(),
					workspaceId: list.workspaceId,
					name: task.title,
					kind: "task",
					content,
				}),
			),
			setEditError,
		);
	}

	const actions = taskActions({
		task,
		kind,
		role,
		canEdit,
		handlers: {
			open: handlers.onOpenDetail,
			schedule: (_t, due) => update(due),
			pickDate: handlers.onSchedule,
			setPriority: (_t, priority) => update({ priority }),
			saveAsTemplate,
			remove: () => void removeTask(),
			select:
				selection?.selectable && !selection.active
					? { selected: selection.selected, toggle: selection.toggle }
					: undefined,
		},
	});
	const actionsLabel = m.row_actions_for({ name: task.title });
	const canDelete = actions.some((a) => a.id === "delete" && !a.hidden);
	const { rowProps, menu } = useRowContextMenu(actions, actionsLabel);
	const ids = useId();
	const badgeId = `${ids}-badge`;
	const metaId = `${ids}-meta`;
	const progressId = `${ids}-progress`;
	const priorityId = `${ids}-priority`;
	const completionId = `${ids}-completion`;
	const showBadge =
		activationStatus === "pending" || activationStatus === "blocked";
	const showProgress = kind === "project" && total > 0;
	const hasPriority = !bare && priorityMeta(task.priority) != null;
	const hasMeta = !bare || !!(sourceContext || list || parentContext);
	// The checkbox carries the title and the done state; the open button would
	// only repeat it, so it names its action and points at the row's details.
	const describedBy =
		[
			completionId,
			showBadge && badgeId,
			hasMeta && metaId,
			showProgress && progressId,
			hasPriority && priorityId,
		]
			.filter(Boolean)
			.join(" ") || undefined;

	const selecting = selection?.active ?? false;
	// Cmd/Ctrl-click toggles and Shift-click extends, as in a file list. In
	// selection mode a plain click or tap toggles too, so the row never opens
	// or completes by accident while a batch is being built.
	function onOpenClick(event: ReactMouseEvent) {
		if (selection && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			selection.toggle();
		} else if (selection && event.shiftKey) {
			event.preventDefault();
			selection.extend();
		} else if (selection && selecting) {
			selection.toggle();
		} else handlers.onOpenDetail(task);
	}

	return (
		<div>
			<SwipeRow
				surface={
					surface === "popover"
						? "bg-popover"
						: card || surface === "card"
							? "bg-card"
							: undefined
				}
				onComplete={
					canToggle && !selecting
						? () => handlers.onToggle(task.id, displayedDone)
						: undefined
				}
				onSchedule={
					canEdit && handlers.onSchedule && !selecting
						? () => handlers.onSchedule?.(task)
						: undefined
				}
			>
				{/* data-kbd-row scopes the roving row actions to this row; the open
				    button carries data-kbd-nav (roving focus + open target). `group`
				    is what RowActions' md:group-hover reveal keys off. --row-slot is
				    the check's box: the title's first line is centered in the same
				    height, so check, title and flag share one line. */}
				<div
					className={cn(
						"group group/completion flex min-h-12 items-start gap-2 rounded-md px-1 py-1 transition-colors duration-(--motion-fast) ease-(--motion-ease) [-webkit-touch-callout:none] motion-reduce:transition-none hover:bg-(--row-hover) active:bg-(--row-active) pointer-coarse:select-none data-long-pressed:bg-(--row-active) data-selected:bg-(--row-active) data-selected:hover:bg-(--row-active) has-[[data-kbd-nav]:focus-visible]:ring-2 has-[[data-kbd-nav]:focus-visible]:ring-ring has-[[data-kbd-nav]:focus-visible]:ring-inset",
						card
							? "[--row-slot:2rem]"
							: "[--row-slot:2.75rem] md:[--row-slot:2.5rem]",
					)}
					title={
						!activation.canWriteTaskWorkspace(task.id)
							? m.workspace_read_only()
							: undefined
					}
					data-kbd-row
					data-reading-row="task"
					data-selected={selection?.selected || undefined}
					{...rowProps}
				>
					{selection && selecting ? (
						<SelectToggle title={task.title} selection={selection} />
					) : (
						<div
							data-reading-check-target
							className="flex size-(--row-slot) shrink-0 items-center justify-center"
						>
							<Checkbox
								disabled={!canToggle}
								title={
									!activation.canWriteTaskWorkspace(task.id)
										? m.workspace_read_only()
										: undefined
								}
								aria-label={task.title}
								aria-describedby={completionId}
								checked={displayedDone}
								onCheckedChange={() => {
									if (canToggle) handlers.onToggle(task.id, displayedDone);
								}}
								data-kbd-action="toggle"
								shape={checkShapeFor(kind)}
								priority={checkToneFor(kind, task.priority)}
								className={cn(
									"after:-inset-3.5 md:after:-inset-2",
									justCompleted && CHECK_POP,
								)}
							/>
						</div>
					)}
					{/* Title and reminder wrap as a group: a wide reminder chip drops
					    under the title instead of taking its width. */}
					<div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-2 gap-y-1">
						<button
							type="button"
							data-kbd-nav
							data-task-id={task.id}
							aria-label={m.task_open_details()}
							aria-describedby={describedBy}
							onMouseDown={(event) => {
								// Shift-click extends the selection, not the page's text selection.
								if (selection && event.shiftKey) event.preventDefault();
							}}
							onClick={onOpenClick}
							title={card || dashboard ? task.title : undefined}
							className="min-h-(--row-slot) min-w-[min(12rem,100%)] flex-[1_1_12rem] pt-[calc((var(--row-slot)-1.25rem)/2)] pb-1 text-start outline-none"
						>
							<span className="flex items-start gap-1">
								<span
									data-reading-title
									className={cn(
										"min-w-0 text-sm",
										card
											? "line-clamp-2 break-words"
											: dashboard
												? "line-clamp-2 break-words md:line-clamp-none md:truncate"
												: "truncate",
										displayedDone && "text-muted-foreground",
									)}
								>
									<span className={strikeClass(displayedDone)}>
										<bdi>{task.title}</bdi>
									</span>
								</span>
								{!bare && (
									<PriorityFlag id={priorityId} priority={task.priority} />
								)}
							</span>
							<CompletedBy
								task={task}
								done={displayedDone}
								habitDate={occurrence?.date}
								id={completionId}
							/>
							{showBadge && (
								<Badge
									id={badgeId}
									variant="outline"
									className="mt-1 text-xs text-warning"
								>
									{activationStatus === "pending"
										? m.activation_badge_pending()
										: m.activation_badge_blocked()}
								</Badge>
							)}
							{hasMeta && (
								<div
									id={metaId}
									data-reading-metadata
									className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5"
								>
									{occurrence ? (
										<span
											className="shrink-0 text-xs text-muted-foreground"
											data-testid="habit-occurrence-date"
										>
											{occurrence.status === "unavailable"
												? m.habit_occurrence_unavailable()
												: occurrence.status === "skipped"
													? m.habit_occurrence_skipped()
													: occurrence.date &&
															!(omitToday && occurrence.date === today)
														? formatDayKey(occurrence.date)
														: null}
										</span>
									) : (
										!bare && <DueChip task={task} omitToday={omitToday} />
									)}
									{parentContext && (
										<span
											data-testid="task-parent-context"
											className="min-w-0 truncate text-xs text-muted-foreground"
										>
											{parentContext}
										</span>
									)}
									{list && (
										<span
											className="min-w-0 truncate text-xs text-muted-foreground"
											title={list.title}
										>
											<bdi>{list.title}</bdi>
										</span>
									)}
									{sourceContext && (
										<TaskSourceContext
											context={sourceContext}
											workspace={sourceWorkspace}
											compact={dashboard}
										/>
									)}
									{!bare && (
										<AssigneeNames taskId={task.id} listId={task.listId} />
									)}
									{labels.map((l) => (
										<Badge
											key={l.id}
											variant="outline"
											className="h-4 border-transparent bg-muted/60 px-1.5 text-muted-foreground"
										>
											<bdi>{l.name}</bdi>
										</Badge>
									))}
									{total > 0 && kind !== "project" && (
										<SubtaskCount done={doneCount} total={total} />
									)}
								</div>
							)}
							{showProgress && (
								<div id={progressId} className="mt-1 flex items-center gap-2">
									<div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
										<div
											className="h-full rounded-full bg-kind-project"
											style={{ width: `${Math.round(progress * 100)}%` }}
										/>
									</div>
									<SubtaskCount done={doneCount} total={total} />
								</div>
							)}
						</button>
						{/* Outside the title button: the chip is itself a control when the
					    reminder is still live, and a button cannot nest in a button. */}
						{!bare && (
							<div className="mt-[calc((var(--row-slot)-2.25rem)/2)] flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
								<ReminderChip task={task} />
							</div>
						)}
					</div>
					{/* The trailing rail: the menu always sits in the same place, so
					    menus line up down the list. */}
					<div className="flex h-(--row-slot) shrink-0 items-center">
						{total > 0 && (
							<button
								type="button"
								aria-label={
									expanded ? m.subtasks_collapse() : m.subtasks_expand()
								}
								aria-expanded={expanded}
								onClick={() => setExpanded((e) => !e)}
								className="flex shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background pointer-coarse:size-11"
							>
								<ChevronRight
									className={cn(
										"size-4 transition-transform",
										expanded ? "rotate-90" : "rtl:rotate-180",
									)}
								/>
							</button>
						)}
						<RowActions
							actions={actions}
							label={actionsLabel}
							hideOnTouch={!dashboard}
						/>
					</div>
					{/* The keyboard's delete target. It cannot be the menu item: Radix
					    portals the menu content out of this row, and the item exists
					    only while the menu is open, so actOnFocused could never find
					    it. Same indirection data-kbd-action="toggle" already uses.
					    Absent without the permission, so the binding no-ops rather
					    than confirming a delete the mutator would refuse. */}
					{canDelete && (
						<button
							type="button"
							data-kbd-action="delete"
							className="sr-only"
							tabIndex={-1}
							aria-hidden
							onClick={() => void removeTask()}
						/>
					)}
				</div>
			</SwipeRow>
			{menu}
			{editError && (
				<p role="alert" className="ms-7 text-xs text-destructive">
					{editError}
				</p>
			)}
			{expanded && total > 0 && (
				<ul className="ms-6 flex flex-col border-s ps-2">
					{subtasks.map((s) => (
						<li
							key={s.id}
							data-reading-row="subtask"
							className="group/completion flex items-center gap-2 py-1 pointer-coarse:min-h-11 pointer-coarse:py-0"
						>
							<div
								data-reading-check-target
								className="flex shrink-0 items-center justify-center pointer-coarse:size-11"
							>
								<Checkbox
									disabled={!activation.canWriteTask(s.id)}
									aria-label={s.title}
									aria-describedby={`${ids}-completion-${s.id}`}
									checked={s.done ?? false}
									onCheckedChange={() => {
										if (activation.canWriteTask(s.id))
											handlers.onToggle(s.id, s.done ?? false);
									}}
									shape={checkShapeFor(kind)}
									priority={checkToneFor(kind, s.priority)}
									className="pointer-coarse:after:inset-auto pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2"
								/>
							</div>
							<button
								type="button"
								aria-label={m.task_open_details()}
								data-reading-title
								aria-describedby={`${ids}-completion-${s.id}`}
								onClick={() => handlers.onOpenDetail(s)}
								className={cn(
									"min-w-0 flex-1 text-start text-sm pointer-coarse:min-h-11 pointer-coarse:content-center",
									s.done && "text-muted-foreground",
								)}
							>
								<span className="block truncate">
									<span className={strikeClass(s.done ?? false)}>
										<bdi>{s.title}</bdi>
									</span>
								</span>
								<CompletedBy task={s} id={`${ids}-completion-${s.id}`} />
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
