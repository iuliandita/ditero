import { expect, test } from "vitest";
import {
	type FilterGroup,
	type FilterNode,
	filterGroupSchema,
	taskMatchesFilter,
} from "../domain/view-filter.ts";
import { omitPrivateSurfaceReferences } from "./private-surface-references.ts";

const now = new Date("2027-01-01T00:00:00Z");
const ordinary = {
	id: "task",
	listId: "list",
	workspaceId: "workspace",
	done: false,
	dueAt: null,
	priority: 0,
	kind: "task",
	folderId: "folder",
	labelIds: ["label"],
	assigneeIds: [],
};
const p = "dpriv1-";
const lacksPrivate: FilterNode = {
	field: "label",
	operator: "excludes",
	value: `${p}label`,
};
const inPrivate: FilterNode = {
	field: "list",
	operator: "eq",
	value: `${p}list`,
};
const isDone: FilterNode = { field: "done", operator: "is", value: true };
const group = (op: "and" | "or", ...conditions: FilterNode[]): FilterGroup => ({
	op,
	conditions,
});

test.each([
	["private list", group("and", inPrivate)],
	[
		"private lists",
		group("and", { field: "list", operator: "in", value: [`${p}list`] }),
	],
	[
		"mixed folders",
		group("and", {
			field: "folder",
			operator: "in",
			value: [`${p}folder`, "folder"],
		}),
	],
	[
		"private label",
		group("and", { ...lacksPrivate, operator: "includes" } as FilterNode),
	],
	["without a private label", group("and", lacksPrivate)],
	["excluded or done", group("or", lacksPrivate, isDone)],
	["excluded and done", group("and", lacksPrivate, isDone)],
	["nested private list", group("and", group("or", inPrivate))],
	["nested exclusion", group("or", isDone, group("and", lacksPrivate))],
])("a cleaned filter still means the same for ordinary tasks: %s", (_, filter) => {
	const ctx = { userId: "me", now, membershipWorkspaceIds: ["workspace"] };
	const row = { filter: structuredClone(filter), display: null };
	omitPrivateSurfaceReferences("views", row);
	expect(JSON.stringify(row)).not.toContain(p);
	expect(() => filterGroupSchema.parse(row.filter)).not.toThrow();
	expect(taskMatchesFilter(ordinary, row.filter, ctx)).toBe(
		taskMatchesFilter(ordinary, filter, ctx),
	);
});
