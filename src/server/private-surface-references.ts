import { hasPrivateMutationId, isPrivateId } from "../domain/private-id.ts";
import {
	type FilterGroup,
	type FilterNode,
	isGroup,
	type ViewDisplay,
} from "../domain/view-filter.ts";

// Keeps what the filter means for ordinary tasks. None of them is in a private
// list or folder or has a private label, so requiring one matches nothing and
// excluding one always holds. An empty group matches every task.
function standardFilter(group: FilterGroup): FilterGroup {
	const conditions: FilterNode[] = [];
	for (const node of group.conditions) {
		if (!hasPrivateMutationId(node)) conditions.push(node);
		else if (isGroup(node)) conditions.push(standardFilter(node));
		else if (Array.isArray(node.value))
			conditions.push({
				...node,
				value: node.value.filter((id) => !isPrivateId(id)),
			});
		else if (node.operator !== "excludes")
			conditions.push({ field: "list", operator: "in", value: [] });
		else if (group.op === "or") return { op: "or", conditions: [] };
	}
	return { op: group.op, conditions };
}

export function omitPrivateSurfaceReferences(
	kind: "views" | "dashboards",
	row: Record<string, unknown>,
): void {
	if (kind === "dashboards") {
		if (Array.isArray(row.panels))
			row.panels = row.panels.filter((panel) => !hasPrivateMutationId(panel));
		return;
	}
	if (hasPrivateMutationId(row.filter))
		row.filter = standardFilter(row.filter as FilterGroup);
	const display = row.display as ViewDisplay | null;
	const scope = display?.workspaceScope;
	if (display && scope?.mode === "one" && isPrivateId(scope.id))
		display.workspaceScope = { mode: "subset", ids: [] };
	if (scope?.mode === "subset")
		scope.ids = scope.ids.filter((id) => !isPrivateId(id));
}
