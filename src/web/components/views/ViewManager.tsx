import { type JSX, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { useIsDesktop } from "@/lib/use-media-query";
import type {
	FilterGroup,
	GroupBy,
	ViewDisplay,
	ViewLayout,
	WorkspaceScope,
} from "../../../domain/view-filter.ts";
import { m } from "../../../paraglide/messages.js";
import { useUserPref } from "../../hooks/useUserPref.ts";
import { effectiveGroupBy } from "../../views/group.ts";
import { FilterBuilder } from "./FilterBuilder.tsx";
import { SORT_FIELD_LABELS, SORT_FIELDS } from "./filter-options.ts";

// Assembled form output; the caller (Workspace) turns this into a view.create or
// view.update mutation, owning the id/sortKey/pin/open side effects.
export type ViewFormValue = {
	name: string;
	icon: string | null;
	scope: "personal" | "workspace";
	workspaceId: string | null;
	filter: FilterGroup;
	display: ViewDisplay;
};

const EMPTY_FILTER: FilterGroup = { op: "and", conditions: [] };
const DEFAULT_DISPLAY: ViewDisplay = {
	layout: "list",
	groupBy: "none",
	sort: { field: "sortKey", dir: "asc" },
	workspaceScope: { mode: "all" },
};

// Every option `value` below is persisted in view.display and stays a literal;
// only the labels are translated. Thunks, not resolved strings: these maps are
// module-level, so calling `m` here would freeze the import-time locale.
const LAYOUT_LABELS: Record<ViewLayout, () => string> = {
	list: m.view_layout_list,
	board: m.view_layout_board,
	table: m.view_layout_table,
	calendar: m.view_layout_calendar,
};
const GROUP_BY_LABELS: Record<GroupBy, () => string> = {
	none: m.view_groupby_none,
	status: m.field_status,
	priority: m.task_field_priority,
	assignee: m.field_assignee,
	label: m.field_label,
	list: m.field_list,
	due: m.task_field_due,
};

const LAYOUTS = Object.keys(LAYOUT_LABELS) as ViewLayout[];
const GROUP_BYS = Object.keys(GROUP_BY_LABELS) as GroupBy[];

// With `htmlFor` the caption is a real <label> bound to one control; without it
// (a composite like FilterBuilder) it is a plain section caption, not a label
// that would associate with no single control.
function Field({
	label,
	htmlFor,
	children,
}: {
	label: string;
	htmlFor?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1">
			{htmlFor ? (
				<label htmlFor={htmlFor} className="text-xs font-medium">
					{label}
				</label>
			) : (
				<span className="text-xs font-medium">{label}</span>
			)}
			{children}
		</div>
	);
}

export function ViewManager({
	open,
	onOpenChange,
	mode,
	initial,
	lists,
	folders,
	labels,
	members,
	workspaces,
	shareableWorkspaces,
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	mode: "create" | "edit";
	initial?: Partial<ViewFormValue>;
	lists: { id: string; title: string }[];
	folders: { id: string; name: string }[];
	labels: { id: string; name: string; color?: string }[];
	members: { id: string; name: string }[];
	workspaces: { id: string; name: string }[];
	shareableWorkspaces: { id: string; name: string }[];
	onSubmit: (
		value: ViewFormValue,
		onError: (message: string) => void,
	) => Promise<void>;
}): JSX.Element {
	const { pref } = useUserPref();
	const isDesktop = useIsDesktop();
	const baseId = useId();
	const firstWorkspace = workspaces[0]?.id ?? null;

	const [name, setName] = useState(initial?.name ?? "");
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [filter, setFilter] = useState<FilterGroup>(
		initial?.filter ?? EMPTY_FILTER,
	);
	// The stored value, untouched until the user picks a layout or grouping, so
	// saving an unrelated edit never rewrites it. The select shows what the
	// view renders: a board always groups (#355).
	const [display, setDisplay] = useState<ViewDisplay>(
		initial?.display ?? DEFAULT_DISPLAY,
	);
	const shownGroupBy = effectiveGroupBy(display.layout, display.groupBy);
	const [scope, setScope] = useState<"personal" | "workspace">(
		initial?.scope ?? "personal",
	);
	const [workspaceId, setWorkspaceId] = useState<string | null>(
		initial?.workspaceId ?? shareableWorkspaces[0]?.id ?? null,
	);

	const scopeWorkspaceId =
		display.workspaceScope.mode === "one" ? display.workspaceScope.id : "";

	// Scope is fixed at create time (view.update carries no scope/workspaceId), so
	// the personal<->workspace toggle only renders in create mode.
	const canSetScope = mode === "create";

	function setLayout(layout: ViewLayout) {
		setDisplay((d) => ({
			...d,
			layout,
			groupBy: effectiveGroupBy(layout, d.groupBy),
		}));
	}
	function setGroupBy(groupBy: GroupBy) {
		setDisplay((d) => ({ ...d, groupBy }));
	}
	function setSortField(field: string) {
		setDisplay((d) => ({ ...d, sort: { ...d.sort, field } }));
	}
	function setSortDir(dir: "asc" | "desc") {
		setDisplay((d) => ({ ...d, sort: { ...d.sort, dir } }));
	}
	function setScopeMode(mode: "all" | "one") {
		setDisplay((d) => {
			const next: WorkspaceScope =
				mode === "all"
					? { mode: "all" }
					: { mode: "one", id: firstWorkspace ?? "" };
			return { ...d, workspaceScope: next };
		});
	}
	function setScopeWorkspace(id: string) {
		setDisplay((d) => ({ ...d, workspaceScope: { mode: "one", id } }));
	}

	// A workspace-scoped view needs a write role somewhere; view.create only
	// calls requireWrite for scope "workspace".
	const canShare = shareableWorkspaces.length > 0;
	const trimmed = name.trim();
	const canSave =
		trimmed.length > 0 &&
		(scope === "personal" || (canShare && workspaceId != null));

	async function submit() {
		if (!canSave || saving) return;
		setError(null);
		setSaving(true);
		try {
			await onSubmit(
				{
					name: trimmed,
					icon: initial?.icon ?? null,
					scope,
					workspaceId: scope === "workspace" ? workspaceId : null,
					filter,
					display,
				},
				setError,
			);
		} finally {
			setSaving(false);
		}
	}

	const body = (
		<div className="flex flex-col gap-4 overflow-y-auto px-4 pb-4 md:px-6">
			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}
			<Field label={m.field_name()} htmlFor={`${baseId}-name`}>
				<Input
					id={`${baseId}-name`}
					data-testid="view-name"
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder={m.view_name_placeholder()}
				/>
			</Field>

			<Field label={m.field_filter()}>
				<FilterBuilder
					value={filter}
					onChange={setFilter}
					lists={lists}
					folders={folders}
					labels={labels}
					members={members}
					timeZone={pref.timezone}
				/>
			</Field>

			<div className="grid grid-cols-2 gap-3">
				<Field label={m.view_field_layout()} htmlFor={`${baseId}-layout`}>
					<Select
						value={display.layout}
						onValueChange={(v) => setLayout(v as ViewLayout)}
					>
						<SelectTrigger id={`${baseId}-layout`} size="sm">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{LAYOUTS.map((value) => (
								<SelectItem key={value} value={value}>
									{LAYOUT_LABELS[value]()}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				<Field label={m.view_field_group_by()} htmlFor={`${baseId}-groupby`}>
					<Select
						value={shownGroupBy}
						onValueChange={(v) => setGroupBy(v as GroupBy)}
					>
						<SelectTrigger id={`${baseId}-groupby`} size="sm">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{GROUP_BYS.filter(
								(value) => display.layout !== "board" || value !== "none",
							).map((value) => (
								<SelectItem key={value} value={value}>
									{GROUP_BY_LABELS[value]()}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				<Field label={m.field_sort_by()} htmlFor={`${baseId}-sortfield`}>
					<Select value={display.sort.field} onValueChange={setSortField}>
						<SelectTrigger id={`${baseId}-sortfield`} size="sm">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{SORT_FIELDS.map((value) => (
								<SelectItem key={value} value={value}>
									{SORT_FIELD_LABELS[value]()}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				<Field label={m.field_direction()} htmlFor={`${baseId}-sortdir`}>
					<Select
						value={display.sort.dir}
						onValueChange={(v) => setSortDir(v as "asc" | "desc")}
					>
						<SelectTrigger id={`${baseId}-sortdir`} size="sm">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="asc">{m.sort_asc()}</SelectItem>
							<SelectItem value="desc">{m.sort_desc()}</SelectItem>
						</SelectContent>
					</Select>
				</Field>
				<Field label={m.view_field_task_source()} htmlFor={`${baseId}-wsscope`}>
					<Select
						value={display.workspaceScope.mode === "one" ? "one" : "all"}
						onValueChange={(v) => setScopeMode(v === "one" ? "one" : "all")}
					>
						<SelectTrigger id={`${baseId}-wsscope`} size="sm">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">{m.scope_all_workspaces()}</SelectItem>
							<SelectItem value="one">{m.scope_one_workspace()}</SelectItem>
						</SelectContent>
					</Select>
				</Field>
				{display.workspaceScope.mode === "one" && (
					<Field label={m.field_workspace()} htmlFor={`${baseId}-wsscope-one`}>
						<Select value={scopeWorkspaceId} onValueChange={setScopeWorkspace}>
							<SelectTrigger id={`${baseId}-wsscope-one`} size="sm">
								<SelectValue placeholder={m.select_placeholder()} />
							</SelectTrigger>
							<SelectContent>
								{workspaces.map((w) => (
									<SelectItem key={w.id} value={w.id}>
										{w.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
				)}
			</div>

			{canSetScope && (
				<div className="grid grid-cols-2 gap-3">
					<Field label={m.field_visibility()} htmlFor={`${baseId}-scope`}>
						<Select
							value={scope}
							onValueChange={(v) =>
								setScope(v === "workspace" ? "workspace" : "personal")
							}
						>
							<SelectTrigger id={`${baseId}-scope`} size="sm">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="personal">
									{m.visibility_personal()}
								</SelectItem>
								{canShare && (
									<SelectItem value="workspace">
										{m.visibility_workspace()}
									</SelectItem>
								)}
							</SelectContent>
						</Select>
					</Field>
					{scope === "workspace" && (
						<Field label={m.field_shared_in()} htmlFor={`${baseId}-scope-ws`}>
							<Select
								value={workspaceId ?? ""}
								onValueChange={(v) => setWorkspaceId(v)}
							>
								<SelectTrigger id={`${baseId}-scope-ws`} size="sm">
									<SelectValue placeholder={m.select_placeholder()} />
								</SelectTrigger>
								<SelectContent>
									{shareableWorkspaces.map((w) => (
										<SelectItem key={w.id} value={w.id}>
											{w.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>
					)}
				</div>
			)}
		</div>
	);

	const title =
		mode === "create"
			? m.view_dialog_create_title()
			: m.view_dialog_edit_title();
	const footer = (
		<Button
			type="button"
			data-testid="view-save"
			disabled={!canSave || saving}
			onClick={submit}
		>
			{mode === "create" ? m.view_submit_create() : m.submit_save_changes()}
		</Button>
	);

	if (isDesktop) {
		return (
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="max-h-[85dvh] gap-0 p-0 sm:max-w-lg">
					<DialogHeader className="p-4 pb-2 md:px-6">
						<DialogTitle>{title}</DialogTitle>
					</DialogHeader>
					{body}
					<DialogFooter className="mx-0 mb-0 border-t p-4 md:px-6">
						{footer}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		);
	}

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent side="bottom" className="max-h-[90dvh] gap-0 pb-0">
				<SheetHeader>
					<SheetTitle>{title}</SheetTitle>
				</SheetHeader>
				{body}
				<div className="border-t p-4">{footer}</div>
			</SheetContent>
		</Sheet>
	);
}
