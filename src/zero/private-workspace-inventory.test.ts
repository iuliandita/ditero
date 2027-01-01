import {
	type AST,
	type Condition,
	isMutator,
	isQuery,
	mustGetQuery,
	type ReadonlyJSONValue,
} from "@rocicorp/zero";
import { handleQueryRequest } from "@rocicorp/zero/server";
import { expect, test } from "vitest";
import { z } from "zod";
import {
	hasPrivateMutationId,
	PRIVATE_ID_PATTERN,
	PRIVATE_ID_PREFIX,
} from "../domain/private-id.ts";
import { PRIVATE_MUTATORS, PRIVATE_QUERIES } from "../server/private-calls.ts";
import {
	mutatorDefinitions,
	mutators as registeredMutators,
} from "./mutators.ts";
import { queries } from "./queries.ts";
import { schema } from "./schema.gen.ts";

function registeredNames(value: unknown): string[] {
	if (isQuery(value)) return [value.queryName];
	if (isMutator(value)) return [value.mutatorName];
	return value !== null && typeof value === "object"
		? Object.values(value).flatMap(registeredNames)
		: [];
}

test.each([
	["queries", queries, PRIVATE_QUERIES],
	["mutators", registeredMutators, PRIVATE_MUTATORS],
] as const)("all private %s have dispatch guards", (_, registry, guarded) => {
	expect(
		registeredNames(registry)
			.filter((name) => name.startsWith("private"))
			.sort(),
	).toEqual([...guarded].sort());
});

const reservedIdColumns: ReadonlyMap<string, string> = new Map([
	...[
		"attachment",
		"comment",
		"dashboard",
		"focus_session",
		"folder",
		"habit_log",
		"invite",
		"karma_event",
		"label",
		"list",
		"membership",
		"reminder_state",
		"task",
		"task_assignee",
		"task_label",
		"template",
		"view",
		"workspace",
		"workspace_access_scope",
	].map((table) => [table, "id"] as const),
	["task_completion_event", "task_id"],
	["task_notification_activation", "task_id"],
]);

function excludesPrivateId(
	where: Condition | undefined,
	column: string,
): boolean {
	switch (where?.type) {
		case "simple":
			return (
				where.op === "NOT LIKE" &&
				where.left.type === "column" &&
				where.left.name === column &&
				where.right.type === "literal" &&
				where.right.value === PRIVATE_ID_PATTERN
			);
		case "and":
			return where.conditions.some((part) => excludesPrivateId(part, column));
		case "or":
			return where.conditions.every((part) => excludesPrivateId(part, column));
		case "correlatedSubquery": {
			const { correlation, subquery } = where.related;
			return (
				where.op === "EXISTS" &&
				correlation.parentField.some(
					(field, i) =>
						field === column &&
						excludesPrivateId(subquery.where, correlation.childField[i]),
				)
			);
		}
		default:
			return false;
	}
}

function correlatedReads(where: Condition | undefined): AST[] {
	switch (where?.type) {
		case "correlatedSubquery":
			return [where.related.subquery];
		case "and":
		case "or":
			return where.conditions.flatMap(correlatedReads);
		default:
			return [];
	}
}

function assertStandardRead(name: string, ast: AST, inherited: string[] = []) {
	const guarded = (column: string) =>
		inherited.includes(column) || excludesPrivateId(ast.where, column);
	const column = reservedIdColumns.get(ast.table);
	if (column)
		expect
			.soft(
				guarded(column),
				`${name} must exclude private IDs in ${ast.table}.${column}`,
			)
			.toBe(true);

	for (const read of correlatedReads(ast.where)) assertStandardRead(name, read);
	// A related row can inherit a restriction across its equality join.
	for (const { correlation, subquery } of ast.related ?? []) {
		const childGuards = correlation.childField.filter((_, i) =>
			guarded(correlation.parentField[i]),
		);
		assertStandardRead(name, subquery, childGuards);
	}
}

const ctx = { id: "query-ast-account" };

async function queryAsts(
	calls: { name: string; args: readonly ReadonlyJSONValue[] }[],
) {
	const result = await handleQueryRequest({
		handler: (name, args) =>
			mustGetQuery(queries, name).fn({ ctx, args: args as never }),
		schema,
		body: ["transform", calls.map((call, i) => ({ id: String(i), ...call }))],
		query: {},
		userID: ctx.id,
	});
	if (!("queries" in result)) throw new Error(JSON.stringify(result));
	return result.queries.map((entry) => {
		if (!("ast" in entry)) throw new Error(JSON.stringify(entry));
		return entry;
	});
}

test("standard query ASTs exclude private IDs on protected tables", async () => {
	const names = registeredNames(queries).filter(
		(name) => !PRIVATE_QUERIES.has(name),
	);
	const generated = await queryAsts([
		...names.map((name) => ({
			name,
			args:
				name === "taskCompletionEvents.latest"
					? [{ taskId: "standard-task", habitDate: null }]
					: name === "taskCompletionEvents.page"
						? [{ taskId: "standard-task", cursor: null }]
						: [],
		})),
		{ name: "dashboards.mine", args: [{ workspaceIds: [] }] },
		{
			name: "dashboards.mine",
			args: [{ workspaceIds: ["standard-workspace"] }],
		},
	]);
	for (const { name, ast } of generated) assertStandardRead(name, ast);
});

test("the private workspace AST keeps the unflipped canonical seat join", async () => {
	const [{ ast }] = await queryAsts([
		{ name: "privateWorkspaces.mine", args: [] },
	]);
	expect(ast.where).toMatchObject({
		type: "and",
		conditions: expect.arrayContaining([
			expect.objectContaining({
				type: "correlatedSubquery",
				op: "EXISTS",
				flip: false,
				related: expect.objectContaining({
					correlation: {
						parentField: ["id", "id"],
						childField: ["workspace_id", "id"],
					},
					subquery: expect.objectContaining({ table: "membership" }),
				}),
			}),
		]),
	});
});

function stringPaths(schema: z.ZodType, path: string): string[] {
	if (schema instanceof z.ZodUUID || schema instanceof z.ZodString)
		return [path];
	if (
		schema instanceof z.ZodOptional ||
		schema instanceof z.ZodNullable ||
		schema instanceof z.ZodDefault
	)
		return stringPaths(schema.unwrap() as z.ZodType, path);
	if (schema instanceof z.ZodUnion)
		return schema.options.flatMap((option) =>
			stringPaths(option as z.ZodType, path),
		);
	if (schema instanceof z.ZodPipe)
		return stringPaths(
			(schema.in instanceof z.ZodTransform
				? schema.out
				: schema.in) as z.ZodType,
			path,
		);
	if (schema instanceof z.ZodObject) {
		const fields = Object.entries<z.ZodType>(schema.shape).flatMap(
			([key, value]) => stringPaths(value, path ? `${path}.${key}` : key),
		);
		if (schema.def.catchall && !(schema.def.catchall instanceof z.ZodNever))
			fields.push(
				...stringPaths(schema.def.catchall as z.ZodType, `${path}.*`),
			);
		return fields;
	}
	if (schema instanceof z.ZodArray)
		return stringPaths(schema.element as z.ZodType, `${path}[]`);
	if (schema instanceof z.ZodRecord)
		return [
			...stringPaths(schema.keyType as z.ZodType, `${path}.{key}`),
			...stringPaths(schema.valueType as z.ZodType, `${path}.{value}`),
		];
	if (
		schema instanceof z.ZodBoolean ||
		schema instanceof z.ZodNumber ||
		schema instanceof z.ZodNull ||
		schema instanceof z.ZodEnum ||
		schema instanceof z.ZodLiteral
	)
		return [];
	if (schema instanceof z.ZodCustom) return [`${path}(opaque)`];
	throw new Error(`unclassified schema ${schema.def.type} at ${path}`);
}

// A document is classified as a whole because older rows and import paths
// can contain strings outside the current write schema.
const syncedDocuments: Record<string, string> = {
	accountSetup: "latestReceipt generatedIds",
	dashboard: "panels",
	template: "content",
	userPref:
		"keymap pinnedViews karmaGoals vacation focus quietHours escalationDefaults appearance",
	view: "filter display",
};
const syncedText: Record<string, string> = {
	comment: "body historicalAuthorName",
	dashboard: "name icon",
	folder: "name",
	invite: "email",
	label: "name color",
	list: "title icon",
	task: "title notes quantity unit category",
	template: "name icon historicalCreatorName",
	user: "name image",
	view: "name icon",
	workspace: "name",
};
const syncedMetadata: Record<string, string> = {
	accountSetup: "id outcome locale",
	attachment:
		"id workspaceId parentKind parentId state filenameCiphertext contentTypeCiphertext dekWrapped ciphertextSha256 storageKey thumbnailStorageKey uploadedBy",
	comment: "id taskId authorId historicalAuthorKind",
	dashboard: "id ownerId workspaceId scope sortKey",
	focusIntervalStart: "userId intervalId",
	focusSession: "id userId taskId kind",
	folder: "id workspaceId sortKey",
	habitLog: "id habitId date status completedBy",
	invite:
		"id workspaceId role status claimedBy attachTaskId attachKind createdBy",
	karma: "userId",
	karmaEvent: "id userId date reason",
	label: "id workspaceId",
	list: "id workspaceId ownerId kind folderId sortKey completedDisplay",
	managedAccount: "id userId guardianId",
	membership: "id userId workspaceId role",
	notificationChannel: "id userId kind lastErrorCode",
	reminderState: "id taskId recipientUserId status ackedVia ackOutcome",
	task: "id listId sortKey parentId rrule reminderTime fallbackUserId",
	taskAssignee: "id taskId userId",
	taskCompletionEvent:
		"id taskId actorUserId origin action habitDate beforeHabitStatus afterHabitStatus",
	taskLabel: "id taskId labelId",
	taskNotificationActivation: "taskId status",
	template: "id workspaceId kind createdBy historicalCreatorKind",
	user: "id",
	userPref: "id keymapProfile homeViewRef timezone locale theme",
	view: "id ownerId workspaceId scope sortKey",
	workspace: "id ownerId kind",
	workspaceAccessScope: "id userId workspaceId",
};
const words = (value = "") => value.split(" ").filter(Boolean);

test("every synced string and JSON column has a reviewed classification", () => {
	const actual = Object.entries(schema.tables).flatMap(([table, { columns }]) =>
		Object.entries(columns).flatMap(([column, { type }]) =>
			type === "string" || type === "json"
				? [`${table}.${column}:${type}`]
				: [],
		),
	);
	const expected = [syncedMetadata, syncedText, syncedDocuments].flatMap(
		(group, index) =>
			Object.entries(group).flatMap(([table, fields]) =>
				words(fields).map(
					(field) => `${table}.${field}:${index === 2 ? "json" : "string"}`,
				),
			),
	);
	expect(actual.sort()).toEqual(expected.sort());
});

const taskText = "title notes quantity unit category";
const templateText = [
	"content.icon",
	...["content.task", "content.tasks[]"].flatMap((task) =>
		[task, `${task}.subtasks[]`].flatMap((row) =>
			words(taskText).map((field) => `${row}.${field}`),
		),
	),
].join(" ");

function filterPaths(filter: string, fields: string[]) {
	return Array.from({ length: 5 }, (_, depth) =>
		fields.map(
			(field) => `${filter}${".conditions[]".repeat(depth + 1)}.${field}`,
		),
	)
		.flat()
		.join(" ");
}

const viewRefs = `display.workspaceScope.ids[] display.workspaceScope.id ${filterPaths("filter", ["value", "value[]"])}`;
const viewStrings = `name icon display.sort.field ${filterPaths("filter", ["operator"])}`;

const panelSource = "panels[].source";
const panelRefs = `panels[].id panels[].habitIds[] ${panelSource}.viewId ${panelSource}.workspaceScope.ids[] ${panelSource}.workspaceScope.id ${filterPaths(`${panelSource}.filter`, ["value", "value[]"])}`;
const panelStrings = `panels[].title ${panelSource}.sort.field ${filterPaths(`${panelSource}.filter`, ["operator"])}`;

const themeColors =
	"background foreground card card-foreground popover popover-foreground primary primary-foreground secondary secondary-foreground muted muted-foreground accent accent-foreground border input control-border ring sidebar sidebar-foreground sidebar-accent sidebar-accent-foreground sidebar-border";
const appearanceStrings = ["light", "dark"]
	.flatMap((mode) =>
		words(themeColors).map(
			(color) => `appearance.documents[].document.${mode}.${color}`,
		),
	)
	.join(" ");

// First entry: identifiers or reference-shaped values. Filter values may also
// be ordinary metadata, depending on the field. Second entry: other strings,
// including structural values that could still carry text (sort keys, colors).
// dashboard.update's open fields may echo stored legacy data verbatim; new or
// modified fields must pass the complete schema inventoried by dashboard.create.
const mutatorFields: Record<string, [string, string?]> = {
	"accountSetup.apply": ["requestId"],
	"workspace.create": ["id membershipId", "name"],
	"privateList.create": ["id workspaceId", "title sortKey"],
	"privateList.update": ["id workspaceId", "title sortKey"],
	"privateList.delete": ["id workspaceId"],
	"privateTask.create": [
		"id workspaceId listId parentId",
		`${taskText} sortKey`,
	],
	"privateTask.update": ["id workspaceId", `${taskText} sortKey rrule`],
	"privateTask.move": ["id workspaceId listId", "sortKey"],
	"privateTask.delete": ["id workspaceId"],
	"privateTask.complete": ["id workspaceId"],
	"privateTask.skipOccurrence": ["id workspaceId"],
	"privateHabit.log": ["habitId workspaceId", "date"],
	"privateHabit.unlog": ["habitId workspaceId", "date"],
	"task.create": ["id listId parentId", `${taskText} sortKey`],
	"task.update": [
		"id fallbackUserId",
		`${taskText} sortKey rrule reminderTime`,
	],
	"task.move": ["id listId", "sortKey"],
	"task.delete": ["id"],
	"task.assign": ["taskId userId"],
	"task.unassign": ["taskId userId"],
	"task.complete": ["id"],
	"task.skipOccurrence": ["id"],
	"habit.log": ["habitId", "date"],
	"habit.unlog": ["habitId", "date"],
	"reminder.ack": ["id"],
	"focus.startInterval": ["intervalId"],
	"focus.logSession": ["intervalId taskId"],
	"list.create": ["id workspaceId folderId", "title sortKey icon"],
	"list.update": ["id folderId", "title sortKey icon"],
	"list.delete": ["id"],
	"folder.create": ["id workspaceId", "name sortKey"],
	"folder.update": ["id", "name sortKey"],
	"folder.delete": ["id"],
	"label.create": ["id workspaceId", "name color"],
	"label.update": ["id", "name color"],
	"label.delete": ["id"],
	"taskLabel.set": ["taskId labelIds[]"],
	"taskLabel.remove": ["taskId labelId"],
	"template.save": ["id workspaceId", `name icon ${templateText}`],
	"template.delete": ["id"],
	"template.instantiateList": ["templateId workspaceId listId", "name sortKey"],
	"template.instantiateContent": [
		"workspaceId listId folderId",
		`name sortKey ${templateText}`,
	],
	"template.instantiateTask": ["templateId taskId listId", "sortKey"],
	"invite.revoke": ["id"],
	"membership.leave": ["id"],
	"membership.setRole": ["id"],
	"membership.remove": ["id"],
	"comment.confirmAttachmentParent": ["id taskId"],
	"comment.add": ["id taskId", "body"],
	"comment.edit": ["id", "body"],
	"comment.delete": ["id"],
	"view.create": [`id workspaceId ${viewRefs}`, `${viewStrings} sortKey`],
	"view.update": [`id ${viewRefs}`, viewStrings],
	"view.reorder": ["id", "sortKey"],
	"view.delete": ["id"],
	"dashboard.create": [
		`id workspaceId ${panelRefs}`,
		`name icon sortKey ${panelStrings}`,
	],
	"dashboard.update": ["id panels[].id", "name icon panels[].*(opaque)"],
	"dashboard.reorder": ["id", "sortKey"],
	"dashboard.delete": ["id"],
	"userPref.set": [
		"homeViewRef pinnedViews[] escalationDefaults.fallbackUserId appearance.selected appearance.documents[].id",
		`keymap.{key} keymap.{value}[][] vacation.until timezone quietHours.start quietHours.end appearance.documents[].document.name ${appearanceStrings}`,
	],
};

const mutators = Object.entries(mutatorDefinitions).flatMap(
	([group, entries]) =>
		Object.entries(entries).map(([name, { inputSchema }]) => ({
			name: `${group}.${name}`,
			inputSchema,
		})),
);

test("every mutator has reviewed argument paths", () => {
	expect(mutators.map(({ name }) => name).sort()).toEqual(
		Object.keys(mutatorFields).sort(),
	);
});

function referenceArgument(path: string) {
	const canary = `${PRIVATE_ID_PREFIX}canary`;
	const parts = path
		.split(".")
		.flatMap((part) => part.match(/[^[\]]+|\[\]/g) ?? []);
	return parts.reduceRight<unknown>((value, part) => {
		if (part === "[]") return [value];
		if (part === "value") return { field: "list", value };
		if (part === "selected") return { selected: value, documents: [] };
		return { [part]: value };
	}, canary);
}

test.each(
	mutators,
)("$name has classified string inputs and guarded ID arguments", ({
	name,
	inputSchema,
}) => {
	const [refs, other] = mutatorFields[name];
	const expected = [...words(refs), ...words(other)];
	expect([...new Set(stringPaths(inputSchema, ""))].sort()).toEqual(
		expected.sort(),
	);
	for (const ref of words(refs))
		expect(hasPrivateMutationId(referenceArgument(ref)), ref).toBe(true);
});

test.each([
	["an ordinary keymap", { keymap: { [PRIVATE_ID_PREFIX]: [["a"]] } }, false],
	["a keymap inside an ID", { id: { keymap: `${PRIVATE_ID_PREFIX}x` } }, true],
	["ordinary text", { id: "a", title: `${PRIVATE_ID_PREFIX}x` }, false],
])("%s is classified", (_, args, expected) => {
	expect(hasPrivateMutationId(args)).toBe(expected);
});

test("an unknown mutator is matched anywhere in its strings", () => {
	const args = { ref: `task:${PRIVATE_ID_PREFIX}x`, notes: "secret" };
	expect(hasPrivateMutationId(args, true)).toBe(true);
	expect(hasPrivateMutationId({ notes: "ordinary" }, true)).toBe(false);
});
