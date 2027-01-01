import { closestCenter, DndContext, type DragEndEvent } from "@dnd-kit/core";
import {
	arrayMove,
	rectSortingStrategy,
	SortableContext,
	useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
	House,
	LayoutDashboard,
	MoreHorizontal,
	Pencil,
	Plus,
	Trash2,
	TriangleAlert,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import { type JSX, type ReactNode, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import {
	MAX_PANELS,
	type Panel,
	type PanelSize,
	panelsDisplaySchema,
	type ResolvedSource,
	resolvePanelSource,
} from "../../../domain/dashboard.ts";
import { m } from "../../../paraglide/messages.js";
import type {
	Dashboard,
	Folder,
	Task,
	Workspace,
} from "../../../zero/schema.gen.ts";
import type { SavedView } from "../../hooks/useViews.ts";
import { useIsDesktop } from "../../lib/use-media-query.ts";
import { useWideContent } from "../../lib/use-wide-content.ts";
import { effectiveGroupBy, filterMentionsDone } from "../../views/group.ts";
import { useReorderSensors } from "../list/SortableList.tsx";
import { SyncIndicator } from "../shell/SyncIndicator.tsx";
import { BackButton } from "../ui/back-button.tsx";
import { Button } from "../ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { AddPanelDialog } from "./AddPanelDialog.tsx";
import { CounterPanel } from "./CounterPanel.tsx";
import { FocusPanel } from "./FocusPanel.tsx";
import { PanelFrame, panelLabel } from "./PanelFrame.tsx";
import type { PanelData, PanelIds } from "./panel-shared.tsx";
import { PANEL_SPAN_CLASS } from "./panel-span.ts";
import { StreakPanel } from "./StreakPanel.tsx";
import { TasksPanel } from "./TasksPanel.tsx";

type PanelDialogState = { mode: "add" } | { mode: "edit"; panel: Panel } | null;

// Dangling view ref (shell doc §4): explicit warning, never silently empty.
// "Replace view" opens the panel editor for canEdit users regardless of the
// surface edit mode; viewers get the text only.
function ViewMissing({
	canEdit,
	onReplace,
}: {
	canEdit: boolean;
	onReplace: () => void;
}): JSX.Element {
	return (
		<div
			data-testid="panel-view-missing"
			className="flex flex-col items-start gap-2 text-sm text-muted-foreground"
		>
			<p className="flex items-start gap-1.5">
				<TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
				{m.panel_view_missing()}
			</p>
			{canEdit && (
				<Button
					variant="outline"
					size="sm"
					data-testid="panel-replace-view"
					onClick={onReplace}
				>
					{m.panel_replace_view()}
				</Button>
			)}
		</div>
	);
}

// One drag-sortable grid tile. The dnd transform lives on this wrapper (which
// also carries the column span); the PanelFrame header is the sole activator.
// Under prefers-reduced-motion the reflow transition drops to instant swaps.
function SortablePanel({
	panel,
	viewName,
	onEdit,
	onResize,
	onRemove,
	spanClass,
	children,
}: {
	panel: Panel;
	spanClass: string;
	viewName: string | null;
	onEdit?: () => void;
	onResize: (size: PanelSize) => void;
	onRemove: () => void;
	children: ReactNode;
}): JSX.Element {
	const reduce = useReducedMotion();
	const {
		attributes,
		listeners,
		setNodeRef,
		transform,
		transition,
		isDragging,
	} = useSortable({ id: panel.id });
	return (
		<div
			ref={setNodeRef}
			style={{
				transform: CSS.Transform.toString(transform),
				transition: reduce ? undefined : transition,
				zIndex: isDragging ? 10 : undefined,
			}}
			className={cn(spanClass, isDragging && "opacity-90")}
		>
			<PanelFrame
				panel={panel}
				editing
				handle={{ attributes, listeners }}
				viewName={viewName}
				onEdit={onEdit}
				onResize={onResize}
				onRemove={onRemove}
			>
				{children}
			</PanelFrame>
		</div>
	);
}

// Dashboard surface: page header (name, Edit/Done, actions, mobile back) plus
// the 12-col panel grid (single column below md, array order). Edit mode is
// local state; every panel change round-trips through onUpdate -> dashboard.update.
export function DashboardView({
	dashboard,
	canEdit,
	onUpdate,
	onEditDashboard,
	onDeleteDashboard,
	onSetHome,
	isHome,
	onBack,
	data,
	ids,
	views,
	folders,
	members,
	workspaces,
	onOpenTask,
	onOpenView,
}: {
	dashboard: Dashboard;
	canEdit: boolean;
	onUpdate: (
		panels: Panel[],
		onError: (message: string) => void,
	) => Promise<boolean>;
	onEditDashboard: () => void;
	onDeleteDashboard: () => void;
	// Absent on phones, which always land on Today.
	onSetHome?: () => void;
	isHome: boolean;
	onBack: () => void;
	data: PanelData;
	ids: PanelIds;
	views: SavedView[];
	folders: Folder[];
	members: { id: string; name: string }[];
	workspaces: Workspace[];
	onOpenTask: (task: Task) => void;
	onOpenView: (viewId: string) => void;
}): JSX.Element {
	const isDesktop = useIsDesktop();
	// The 12-column grid, unless the docked task detail leaves too little room.
	const [measureRef, wide] = useWideContent();
	const spanOf = (p: Panel) => (wide ? PANEL_SPAN_CLASS[p.size] : "");
	const tileSpan = wide ? "md:col-span-3" : "";
	// Effective edit mode is gated on canEdit so a mid-edit role revocation
	// drops the surface back to view chrome instead of stranding failing writes.
	const [editRequested, setEditRequested] = useState(false);
	const [panelDialog, setPanelDialog] = useState<PanelDialogState>(null);
	const [error, setError] = useState<string | null>(null);
	const sensors = useReorderSensors();
	// Panels are synced JSON a co-member could have corrupted out-of-band; a
	// malformed array renders an inline error block, never a crash. The Edit
	// toggle stays absent in that state (nothing on the surface is editable).
	const parsed = useMemo(
		() => panelsDisplaySchema.safeParse(dashboard.panels),
		[dashboard.panels],
	);
	// Round-trip stored panels without normalizing legacy filter content on resize or reorder.
	const panels = parsed.success ? (dashboard.panels as unknown as Panel[]) : [];
	const editing = editRequested && canEdit && parsed.success;

	const viewsById = useMemo(
		() => new Map(views.map((v) => [v.id, v])),
		[views],
	);
	const atCap = panels.length >= MAX_PANELS;

	// Habit tasks = tasks on lists of kind "habits" (same mechanics HabitCard's
	// surface uses); feeds the streak-panel multi-pick.
	const habitTasks = useMemo(() => {
		const habitListIds = new Set(
			data.lists.filter((l) => l.kind === "habits").map((l) => l.id),
		);
		return data.tasks
			.filter((t) => habitListIds.has(t.listId))
			.map((t) => ({ id: t.id, title: t.title }));
	}, [data.lists, data.tasks]);

	// resolvePanelSource returns a fresh object per call; resolving once per
	// panels/views change keeps each panel's `resolved` prop referentially
	// stable so usePanelEntries' memo holds across parent renders.
	const resolvedById = useMemo(() => {
		const map = new Map<string, ResolvedSource>();
		for (const p of panels) {
			if (p.type !== "tasks" && p.type !== "counter") continue;
			const resolved = resolvePanelSource(p.source, viewsById);
			if (resolved) map.set(p.id, resolved);
		}
		return map;
	}, [panels, viewsById]);

	function resizePanel(id: string, size: PanelSize) {
		void update(panels.map((p) => (p.id === id ? { ...p, size } : p)));
	}
	function removePanel(id: string) {
		void update(panels.filter((p) => p.id !== id));
	}
	function onDragEnd(e: DragEndEvent) {
		const { active, over } = e;
		if (!over || active.id === over.id) return;
		const from = panels.findIndex((p) => p.id === active.id);
		const to = panels.findIndex((p) => p.id === over.id);
		if (from < 0 || to < 0) return;
		void update(arrayMove(panels, from, to));
	}
	function update(next: Panel[]) {
		setError(null);
		return onUpdate(next, setError);
	}

	async function submitPanel(panel: Panel, onError: (message: string) => void) {
		const next =
			panelDialog?.mode === "edit"
				? panels.map((p) => (p.id === panel.id ? panel : p))
				: [...panels, panel];
		if (
			await onUpdate(next, (message) => {
				setError(message);
				onError(message);
			})
		)
			setPanelDialog(null);
	}

	// The referenced view's name feeds the derived header label (shell doc §1)
	// and the expand-dialog title; null for inline sources and dangling refs.
	function panelViewName(panel: Panel): string | null {
		if (panel.type !== "tasks" && panel.type !== "counter") return null;
		if (panel.source.kind !== "view") return null;
		return viewsById.get(panel.source.viewId)?.name ?? null;
	}

	// Typed panel-body dispatch.
	function renderPanel(panel: Panel): ReactNode {
		switch (panel.type) {
			case "tasks":
			case "counter": {
				const resolved = resolvedById.get(panel.id) ?? null;
				if (resolved === null) {
					return (
						<ViewMissing
							canEdit={canEdit}
							onReplace={() => setPanelDialog({ mode: "edit", panel })}
						/>
					);
				}
				const label = panelLabel(panel, panelViewName(panel));
				const view =
					panel.source.kind === "view"
						? viewsById.get(panel.source.viewId)
						: undefined;
				return panel.type === "tasks" ? (
					<TasksPanel
						panel={panel}
						resolved={resolved}
						label={label}
						data={data}
						ids={ids}
						byPriority={
							view != null &&
							effectiveGroupBy(view.display.layout, view.display.groupBy) ===
								"priority"
						}
						showCompleted={filterMentionsDone(resolved.filter)}
						onOpenTask={onOpenTask}
						onOpenView={onOpenView}
					/>
				) : (
					<CounterPanel
						panel={panel}
						resolved={resolved}
						label={label}
						data={data}
						ids={ids}
						onOpenTask={onOpenTask}
						onOpenView={onOpenView}
					/>
				);
			}
			case "streak":
				return (
					<StreakPanel panel={panel} data={data} onOpenTask={onOpenTask} />
				);
			case "focus":
				return <FocusPanel panel={panel} />;
			default:
				return panel satisfies never;
		}
	}

	let body: ReactNode;
	if (!parsed.success) {
		body = (
			<div
				role="alert"
				data-testid="dashboard-panels-error"
				className="rounded-lg border border-destructive/50 p-4 text-sm text-destructive"
			>
				{m.dashboard_panels_invalid()}
			</div>
		);
	} else if (panels.length === 0 && !editing) {
		body = (
			<EmptyState
				data-testid="dashboard-empty"
				icon={LayoutDashboard}
				message={m.dashboard_empty_hint()}
			>
				{canEdit && (
					<Button
						data-testid="dashboard-empty-add"
						onClick={() => {
							setEditRequested(true);
							setPanelDialog({ mode: "add" });
						}}
					>
						<Plus /> {m.panel_add()}
					</Button>
				)}
			</EmptyState>
		);
	} else {
		const grid = (
			<div
				data-testid="dashboard-grid"
				className={cn("grid grid-cols-1 gap-4", wide && "md:grid-cols-12")}
			>
				{editing
					? panels.map((p) => (
							<SortablePanel
								key={p.id}
								panel={p}
								spanClass={spanOf(p)}
								viewName={panelViewName(p)}
								onEdit={() => setPanelDialog({ mode: "edit", panel: p })}
								onResize={(size) => resizePanel(p.id, size)}
								onRemove={() => removePanel(p.id)}
							>
								{renderPanel(p)}
							</SortablePanel>
						))
					: panels.map((p) => (
							<div key={p.id} className={spanOf(p)}>
								<PanelFrame
									panel={p}
									editing={false}
									viewName={panelViewName(p)}
								>
									{renderPanel(p)}
								</PanelFrame>
							</div>
						))}
				{editing &&
					(atCap ? (
						<p
							data-testid="panel-limit-reached"
							className={cn(
								"flex min-h-28 items-center justify-center px-4 text-center text-sm text-muted-foreground",
								tileSpan,
							)}
						>
							{m.panel_limit_reached()}
						</p>
					) : (
						<button
							type="button"
							data-testid="add-panel"
							onClick={() => setPanelDialog({ mode: "add" })}
							// A quiet fill, not a dashed outline: the slot is an action,
							// and it reads as one without pretending to be a panel.
							className={cn(
								"flex min-h-28 items-center justify-center gap-2 rounded-xl bg-muted text-sm font-medium text-muted-foreground transition-colors duration-(--motion-fast) ease-(--motion-ease) hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none",
								tileSpan,
							)}
						>
							<Plus className="size-4" /> {m.panel_add()}
						</button>
					))}
			</div>
		);
		body = editing ? (
			<DndContext
				sensors={sensors}
				collisionDetection={closestCenter}
				onDragEnd={onDragEnd}
			>
				<SortableContext
					items={panels.map((p) => p.id)}
					strategy={rectSortingStrategy}
				>
					{grid}
				</SortableContext>
			</DndContext>
		) : (
			grid
		);
	}

	return (
		<section
			aria-label={dashboard.name}
			data-testid="dashboard-surface"
			ref={measureRef}
		>
			<div className="mb-3 flex items-center gap-2">
				{!isDesktop && <BackButton size="compact" onClick={onBack} />}
				<h1 className="min-w-0 flex-1 wrap-anywhere text-lg font-semibold">
					{dashboard.name}
				</h1>
				{!isDesktop && <SyncIndicator placement="header" />}
				{canEdit && parsed.success && (
					<Button
						variant={editing ? "default" : "outline"}
						size="sm"
						className="min-h-11 min-w-11 md:min-h-0 md:min-w-0"
						data-testid="dashboard-edit"
						aria-pressed={editing}
						onClick={() => setEditRequested(!editing)}
					>
						{editing
							? m.dashboard_edit_mode_done()
							: m.dashboard_edit_mode_start()}
					</Button>
				)}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={m.dashboard_actions()}
							className="size-11 md:size-7"
							data-testid="dashboard-actions"
						>
							<MoreHorizontal />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{onSetHome && (
							<DropdownMenuCheckboxItem
								data-testid="dashboard-set-home"
								checked={isHome}
								onSelect={onSetHome}
							>
								<House /> {m.dashboard_set_home()}
							</DropdownMenuCheckboxItem>
						)}
						<DropdownMenuItem
							data-testid="dashboard-rename"
							onSelect={onEditDashboard}
						>
							<Pencil /> {m.dashboard_menu_edit()}
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							data-testid="dashboard-delete"
							className="text-destructive"
							onSelect={onDeleteDashboard}
						>
							<Trash2 /> {m.dashboard_delete()}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{body}
			{error && !panelDialog && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}

			{panelDialog && (
				<AddPanelDialog
					// Remount per target so edit prefill never leaks between panels.
					key={panelDialog.mode === "edit" ? panelDialog.panel.id : "add"}
					open
					onOpenChange={(o) => {
						if (!o) setPanelDialog(null);
					}}
					mode={panelDialog.mode}
					atCap={atCap}
					initial={panelDialog.mode === "edit" ? panelDialog.panel : undefined}
					views={views.map((v) => ({ id: v.id, name: v.name }))}
					lists={data.lists.map((l) => ({ id: l.id, title: l.title }))}
					folders={folders.map((f) => ({ id: f.id, name: f.name }))}
					labels={data.labels.map((l) => ({
						id: l.id,
						name: l.name,
						color: l.color ?? undefined,
					}))}
					members={members}
					workspaces={workspaces.map((w) => ({ id: w.id, name: w.name }))}
					habitTasks={habitTasks}
					onSubmit={submitPanel}
				/>
			)}
		</section>
	);
}
