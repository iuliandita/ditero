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
import { m } from "../../../paraglide/messages.js";

// Assembled form output; the caller (Workspace) turns this into a
// dashboard.create or dashboard.update mutation, owning id/sortKey/panels.
export type DashboardFormValue = {
	name: string;
	icon: string | null;
	scope: "personal" | "workspace";
	workspaceId: string | null;
};

function Field({
	label,
	htmlFor,
	children,
}: {
	label: string;
	htmlFor: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={htmlFor} className="text-xs font-medium">
				{label}
			</label>
			{children}
		</div>
	);
}

export function DashboardManager({
	open,
	onOpenChange,
	mode,
	initial,
	shareableWorkspaces,
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	mode: "create" | "edit";
	initial?: Partial<DashboardFormValue>;
	shareableWorkspaces: { id: string; name: string }[];
	onSubmit: (
		value: DashboardFormValue,
		onError: (message: string) => void,
	) => Promise<void>;
}): JSX.Element {
	const isDesktop = useIsDesktop();
	const baseId = useId();

	const [name, setName] = useState(initial?.name ?? "");
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [scope, setScope] = useState<"personal" | "workspace">(
		initial?.scope ?? "personal",
	);
	const [workspaceId, setWorkspaceId] = useState<string | null>(
		initial?.workspaceId ?? shareableWorkspaces[0]?.id ?? null,
	);

	// Scope is fixed at create time (dashboard.update carries no
	// scope/workspaceId), so the toggle only renders in create mode.
	const canSetScope = mode === "create";

	// A workspace-scoped dashboard needs a write role somewhere; dashboard.create
	// only calls requireWrite for scope "workspace".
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
					data-testid="dashboard-name"
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder={m.dashboard_name_placeholder()}
				/>
			</Field>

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
							{/* Values are the persisted dashboard scope; only labels translate. */}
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
			? m.dashboard_dialog_create_title()
			: m.dashboard_dialog_edit_title();
	const footer = (
		<Button
			type="button"
			data-testid="dashboard-save"
			disabled={!canSave || saving}
			onClick={submit}
		>
			{mode === "create"
				? m.dashboard_submit_create()
				: m.submit_save_changes()}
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
