// Pure dashboard panel model. Panels persist as JSONB on the dashboard table;
// the write and read schemas share the panel shape. The renderer consumes
// PANEL_SPANS and resolvePanelSource.
import type { ReadonlyJSONValue } from "@rocicorp/zero";
import { z } from "zod";
import { CONTENT_LIMITS } from "./content-limits.ts";
import { parseMutatorInput } from "./mutator-input.ts";
import {
	type FilterGroup,
	filterGroupSchema,
	filterWriteSchema,
	type ViewDisplay,
	type WorkspaceScope,
	workspaceScopeSchema,
	workspaceScopeWriteSchema,
} from "./view-filter.ts";

export type PanelSize = "s" | "m" | "l" | "full";
export const PANEL_SPANS: Record<PanelSize, number> = {
	s: 3,
	m: 6,
	l: 8,
	full: 12,
};
export const MAX_PANELS = 20;
export const DEFAULT_PANEL_LIMIT = 10;
// Tasks-panel row cap bounds; the editor renders and validates against these.
export const MIN_PANEL_LIMIT = 1;
export const MAX_PANEL_LIMIT = 50;

export type PanelSource =
	| { kind: "view"; viewId: string }
	| {
			kind: "inline";
			filter: FilterGroup;
			sort: { field: string; dir: "asc" | "desc" };
			workspaceScope: WorkspaceScope;
	  };

export type Panel =
	| {
			id: string;
			type: "tasks";
			source: PanelSource;
			size: PanelSize;
			title?: string;
			limit?: number; // 1..50, default applied at render
	  }
	| {
			id: string;
			type: "counter";
			source: PanelSource;
			size: PanelSize;
			title?: string;
	  }
	| {
			id: string;
			type: "streak";
			habitIds: string[]; // 1..10
			size: PanelSize;
			title?: string;
	  }
	| {
			id: string;
			type: "focus";
			range: "today" | "week";
			size: PanelSize;
			title?: string;
	  };

const sortSchema = z
	.object({
		field: z.string().min(1).max(40),
		dir: z.enum(["asc", "desc"]),
	})
	.strict();

const panelSource = (
	filter: z.ZodType<FilterGroup>,
	scope: z.ZodType<WorkspaceScope>,
) =>
	z.discriminatedUnion("kind", [
		z
			.object({ kind: z.literal("view"), viewId: z.string().min(1).max(64) })
			.strict(),
		z
			.object({
				kind: z.literal("inline"),
				filter,
				sort: sortSchema,
				workspaceScope: scope,
			})
			.strict(),
	]);

const panelId = z.string().min(1).max(64);
const panelTitle = z.string().max(CONTENT_LIMITS.panelTitle).optional();
const panelSize = z.enum(["s", "m", "l", "full"]);

const panelSchemaFor = (source: ReturnType<typeof panelSource>) =>
	z.discriminatedUnion("type", [
		z
			.object({
				id: panelId,
				type: z.literal("tasks"),
				source,
				size: panelSize,
				title: panelTitle,
				limit: z
					.number()
					.int()
					.min(MIN_PANEL_LIMIT)
					.max(MAX_PANEL_LIMIT)
					.optional(),
			})
			.strict(),
		z
			.object({
				id: panelId,
				type: z.literal("counter"),
				source,
				size: panelSize,
				title: panelTitle,
			})
			.strict(),
		z
			.object({
				id: panelId,
				type: z.literal("streak"),
				habitIds: z.array(z.string().min(1).max(64)).min(1).max(10),
				size: panelSize,
				title: panelTitle,
			})
			.strict(),
		z
			.object({
				id: panelId,
				type: z.literal("focus"),
				range: z.enum(["today", "week"]),
				size: panelSize,
				title: panelTitle,
			})
			.strict(),
	]);

export const panelSchema = panelSchemaFor(
	panelSource(filterGroupSchema, workspaceScopeSchema),
);

const panelsOf = <P extends { id: string }>(panel: z.ZodType<P>) =>
	z
		.array(panel)
		.max(MAX_PANELS)
		.superRefine((panels, refCtx) => {
			const seen = new Set<string>();
			for (const panel of panels) {
				if (seen.has(panel.id)) {
					refCtx.addIssue({
						code: "custom",
						message: `dashboard: duplicate panel id '${panel.id}'`,
					});
				}
				seen.add(panel.id);
			}
		});

export const panelsSchema = panelsOf(panelSchema);
export const panelsDisplaySchema = panelsOf(
	panelSchemaFor(
		panelSource(
			filterGroupSchema,
			z.discriminatedUnion("mode", [
				workspaceScopeSchema.options[0],
				workspaceScopeSchema.options[1].extend({ ids: z.array(z.string()) }),
				workspaceScopeSchema.options[2],
			]),
		),
	),
);
export const panelsWriteSchema = panelsOf(
	panelSchemaFor(panelSource(filterWriteSchema, workspaceScopeWriteSchema)),
);

const panelUpdateSchema = z
	.object({ id: panelId, size: panelSize })
	.catchall(z.custom<ReadonlyJSONValue>());
export const panelsUpdateSchema = panelsOf(panelUpdateSchema);
const changedPanelsSchema = z.object({ panels: panelsWriteSchema });

// Compare to the stored JSON, whose object key order may differ after JSONB
// round-tripping. Recursion follows the stored value's shape.
function samePanelValue(stored: unknown, submitted: unknown): boolean {
	if (stored === submitted) return true;
	if (
		stored === null ||
		submitted === null ||
		typeof stored !== "object" ||
		typeof submitted !== "object" ||
		Array.isArray(stored) !== Array.isArray(submitted)
	)
		return false;
	const keys = Object.keys(stored);
	return (
		keys.length === Object.keys(submitted).length &&
		keys.every(
			(key) =>
				Object.hasOwn(submitted, key) &&
				samePanelValue(
					(stored as Record<string, unknown>)[key],
					(submitted as Record<string, unknown>)[key],
				),
		)
	);
}

export function validatePanelChanges(
	stored: unknown,
	panels: z.output<typeof panelsUpdateSchema>,
): unknown[] {
	const previous = new Map<string, z.output<typeof panelUpdateSchema>>();
	if (Array.isArray(stored)) {
		for (const value of stored) {
			const parsed = panelUpdateSchema.safeParse(value);
			if (parsed.success) previous.set(parsed.data.id, parsed.data);
		}
	}
	return panels.map((panel) => {
		const old = previous.get(panel.id);
		if (old) {
			const resized = { ...old, size: panel.size };
			if (samePanelValue(resized, panel)) return resized;
		}
		return parseMutatorInput(changedPanelsSchema, { panels: [panel] })
			.panels[0];
	});
}

export type ResolvedSource = {
	filter: FilterGroup;
	sort: { field: string; dir: "asc" | "desc" };
	workspaceScope: WorkspaceScope;
};

// null => dangling view ref ("view missing"); render surfaces it, never throws.
export function resolvePanelSource(
	source: PanelSource,
	viewsById: ReadonlyMap<string, { filter: FilterGroup; display: ViewDisplay }>,
): ResolvedSource | null {
	if (source.kind === "inline") {
		return {
			filter: source.filter,
			sort: source.sort,
			workspaceScope: source.workspaceScope,
		};
	}
	const view = viewsById.get(source.viewId);
	if (view === undefined) return null;
	return {
		filter: view.filter,
		sort: view.display.sort,
		workspaceScope: view.display.workspaceScope,
	};
}
