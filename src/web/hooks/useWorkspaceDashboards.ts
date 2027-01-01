import type { ReadonlyJSONValue } from "@rocicorp/zero";
import { useZero } from "@rocicorp/zero/react";
import { useMemo } from "react";
import type { Panel } from "../../domain/dashboard.ts";
import { randomId } from "../../domain/random-id.ts";
import { keyBetween } from "../../domain/sort-key.ts";
import { m } from "../../paraglide/messages.js";
import { mutators } from "../../zero/mutators.ts";
import type { Dashboard, Membership, schema } from "../../zero/schema.gen.ts";
import type { DashboardFormValue } from "../components/dashboard/DashboardManager.tsx";
import { useConfirm } from "../components/ui/confirm.tsx";
import { runMutation } from "../lib/run-mutation.ts";
import { dashboardHomeRef } from "../views/home-ref.ts";
import type { UserPrefState } from "./useUserPref.ts";

// The dashboard wiring: the edit gate the surface mirrors, and the dashboard
// mutations only this surface reaches.
export function useWorkspaceDashboards({
	dashboards,
	openDashboardRow,
	memberships,
	pref,
	setPref,
	dashboardManager,
	setDashboardManager,
	onCloseDashboard,
	openDashboard,
}: {
	dashboards: Dashboard[];
	openDashboardRow: Dashboard | null;
	memberships: Membership[];
	pref: UserPrefState;
	setPref: (patch: Partial<UserPrefState>) => void;
	dashboardManager: { mode: "create" } | { mode: "edit"; id: string } | null;
	setDashboardManager: (
		next: { mode: "create" } | { mode: "edit"; id: string } | null,
	) => void;
	onCloseDashboard: (id: string) => void;
	openDashboard: (id: string) => void;
}) {
	const zero = useZero<typeof schema>();
	const confirm = useConfirm();

	// Mirrors requireDashboardEdit in the mutators: personal -> owner only,
	// workspace -> role in the write set. The server re-checks on write.
	const canEditDashboard = useMemo(() => {
		if (!openDashboardRow) return false;
		if (openDashboardRow.scope === "personal")
			return openDashboardRow.ownerId === zero.userID;
		return memberships.some(
			(row) =>
				row.userId === zero.userID &&
				row.workspaceId === openDashboardRow.workspaceId &&
				(row.role === "owner" || row.role === "admin" || row.role === "member"),
		);
	}, [openDashboardRow, memberships, zero.userID]);

	function updateDashboardPanels(
		id: string,
		panels: Panel[],
		onError: (message: string) => void,
	) {
		return runMutation(
			zero.mutate(
				mutators.dashboard.update({ id, panels: panels as ReadonlyJSONValue }),
			),
			onError,
		);
	}

	async function deleteDashboard(dashboard: Dashboard) {
		const id = dashboard.id;
		const ok = await confirm({
			title: m.dashboard_delete_title(),
			body: m.dashboard_delete_confirm({ name: dashboard.name }),
			confirmLabel: m.action_delete(),
			destructive: true,
		});
		if (!ok) return;
		void zero
			.mutate(mutators.dashboard.delete({ id }))
			.client.catch((e) => console.error("dashboard.delete failed", e));
		// Mirror deleteView: never leave the home ref dangling.
		if (pref.homeViewRef === dashboardHomeRef(id))
			setPref({ homeViewRef: null });
		onCloseDashboard(id);
	}

	async function submitDashboard(
		value: DashboardFormValue,
		onError: (message: string) => void,
	) {
		if (dashboardManager?.mode === "edit") {
			const current = dashboards.find((row) => row.id === dashboardManager.id);
			if (!current) return;
			const patch = {
				...(value.name !== current.name ? { name: value.name } : {}),
				...(value.icon !== current.icon ? { icon: value.icon } : {}),
			};
			if (
				Object.keys(patch).length > 0 &&
				!(await runMutation(
					zero.mutate(mutators.dashboard.update({ id: current.id, ...patch })),
					onError,
				))
			)
				return;
		} else {
			const id = randomId();
			const lastKey = dashboards.at(-1)?.sortKey ?? null;
			if (
				!(await runMutation(
					zero.mutate(
						mutators.dashboard.create({
							id,
							name: value.name,
							...(value.icon != null ? { icon: value.icon } : {}),
							scope: value.scope,
							workspaceId: value.workspaceId,
							panels: [],
							sortKey: keyBetween(lastKey, null),
						}),
					),
					onError,
				))
			)
				return;
			openDashboard(id);
		}
		setDashboardManager(null);
	}

	return {
		canEditDashboard,
		updateDashboardPanels,
		deleteDashboard,
		submitDashboard,
	};
}
