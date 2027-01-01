import { beforeAll, expect, it } from "vitest";
import { mutators } from "../zero/mutators.ts";
import { deriveTextKey, sealText } from "./e2e/text.ts";
import { parsePrivateEdit } from "./private-mutation-input.ts";
import { newPrivateId } from "./private-workspace.ts";
import {
	authoredText,
	isKeptMutator,
	keptArgs,
	parsePrivateRecovery,
	privateRefusal,
	privateRefusedEditListSchema,
	refusedEditListSchema,
	TEXT_FIELDS,
} from "./refused-edit.ts";

it("names only mutators that exist", () => {
	for (const name of Object.keys(TEXT_FIELDS)) {
		const [group, action] = name.split(".");
		expect(
			(mutators as unknown as Record<string, Record<string, unknown>>)[group]?.[
				action
			],
			name,
		).toBeDefined();
	}
	expect(isKeptMutator("toString")).toBe(false);
});

it.each([
	[
		"task.update",
		{ id: "t", title: "Buy tea", notes: " ", dueAt: 1, done: true },
		[{ field: "title", text: "Buy tea" }],
	],
	["task.update", { id: "t", dueAt: 1 }, []],
	[
		"comment.add",
		{ id: "c", body: "a\u0000b" },
		[{ field: "body", text: "a\u0000b" }],
	],
	["task.create", { title: 7, notes: ["x"] }, []],
	["task.create", null, []],
	// A newer client's edit this version has no mutator for.
	[
		"task.annotate",
		{ id: "t", notes: "Later" },
		[{ field: "notes", text: "Later" }],
	],
])("finds the text in %s %j", (mutator, args, expected) => {
	expect(authoredText(mutator, args)).toEqual(expected);
});

it.each([
	["task.update", { id: "t", title: "Tea", dueAt: 1 }, { title: "Tea" }],
	[
		"template.save",
		{ id: "t", name: "Trip", content: { tasks: [] } },
		{ name: "Trip", content: { tasks: [] } },
	],
	[
		"dashboard.create",
		{ name: "Today", panels: [], notes: "Ignored" },
		{ name: "Today" },
	],
	[
		"dashboard.update",
		{ name: "Tomorrow", icon: "sun", notes: "Ignored" },
		{ name: "Tomorrow" },
	],
	[
		"template.instantiateList",
		{ name: "Trip", title: "Ignored" },
		{ name: "Trip" },
	],
	[
		"workspace.create",
		{ name: "Team", membershipId: "m", notes: "Ignored" },
		{ name: "Team" },
	],
	[
		"template.instantiateContent",
		{
			name: "Trip",
			content: {
				kind: "list",
				token: "secret",
				tasks: [
					{
						title: "Buy tickets",
						notes: { ciphertext: "secret" },
						priority: 1,
						subtasks: [{ title: "Check times", token: "secret" }],
					},
				],
			},
		},
		{
			name: "Trip",
			content: {
				tasks: [{ title: "Buy tickets", subtasks: [{ title: "Check times" }] }],
			},
		},
	],
	[
		"channel.connect",
		{ name: "Phone", token: "secret", content: { token: "secret" } },
		{ name: "Phone" },
	],
	["task.create", null, {}],
])("keeps only the text fields of %s %j", (mutator, args, expected) => {
	expect(keptArgs(mutator, args)).toEqual(expected);
});

it.each([
	"extra text",
	new Map(),
	["extra text"],
	null,
])("keeps the name of a refused template when its content is %j", (content) => {
	expect(
		keptArgs("template.instantiateContent", { name: "Trip", content }),
	).toEqual({ name: "Trip" });
});

it("turns a template into an outline and survives a malformed one", () => {
	expect(
		authoredText("template.save", {
			name: "Trip",
			content: {
				tasks: [
					{
						title: "Pack",
						notes: "light\nwarm",
						subtasks: [{ title: "Socks", quantity: "3", unit: "pairs" }],
					},
				],
			},
		}),
	).toEqual([
		{ field: "name", text: "Trip" },
		{
			field: "content",
			text: "- Pack\n  light\n  warm\n  - Socks (3 pairs)",
		},
	]);
	expect(
		authoredText("template.save", { content: { tasks: [null, 3, {}] } }),
	).toEqual([]);
});

it("reads a reason from a newer server as other", () => {
	const list = refusedEditListSchema.parse({
		owner: "u",
		edits: [
			{
				id: "e",
				mutator: "task.annotate",
				reason: "brand_new",
				limit: null,
				fields: null,
				createdAt: 1,
			},
		],
	});
	expect(list.edits[0].reason).toBe("other");
});

const privateRow = {
	workspaceId: newPrivateId(),
	id: newPrivateId(),
	keyVersion: 4,
};
const timedPrivateRow = { ...privateRow, actedAt: 1_767_225_600_000 };
let listTitle: string;
let taskTitle: string;
let notes: string;
beforeAll(async () => {
	const key = await deriveTextKey(
		new Uint8Array(32),
		privateRow.workspaceId,
		privateRow.keyVersion,
	);
	[listTitle, taskTitle, notes] = await Promise.all([
		sealText("list", key, "list.title", privateRow.id),
		sealText("task", key, "task.title", privateRow.id),
		sealText("notes", key, "task.notes", privateRow.id),
	]);
});

it("projects only supplied, non-null envelopes under their sealed field names", () => {
	const list = {
		...privateRow,
		fields: { "list.title": listTitle },
	};
	expect(
		privateRefusal("privateList.create", {
			...privateRow,
			title: listTitle,
			kind: "tasks",
			sortKey: "a0",
		}),
	).toEqual(list);
	expect(
		privateRefusal("privateList.update", {
			...privateRow,
			title: listTitle,
			completedDisplay: "hide",
		}),
	).toEqual(list);
	expect(
		privateRefusal("privateTask.create", {
			...timedPrivateRow,
			listId: newPrivateId(),
			parentId: null,
			title: taskTitle,
			sortKey: "a0",
			dueAt: 0,
			notes,
			unit: null,
		}),
	).toEqual({
		...privateRow,
		fields: { "task.title": taskTitle, "task.notes": notes },
	});
	expect(
		privateRefusal("privateTask.update", {
			...timedPrivateRow,
			notes,
			quantity: null,
			rrule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE",
			recurrenceRelative: false,
		}),
	).toEqual({
		...privateRow,
		fields: { "task.notes": notes },
	});
	expect(
		parsePrivateEdit("privateTask.update", { ...timedPrivateRow, notes: null }),
	).toEqual({ ...timedPrivateRow, notes: null });
	expect(
		privateRefusal("privateTask.update", { ...timedPrivateRow, notes: null }),
	).toBeNull();
});

it.each([
	["an unknown field", { dueAt: 0, plaintext: "unexpected" }],
	["a nested value", { notes: { envelope: "unexpected" } }],
	["a sort key with an incomplete integer", { sortKey: "b0" }],
	["an overlong sort key", { sortKey: `a0${"b".repeat(255)}` }],
	["an early due date", { dueAt: -210_866_803_200_001 }],
	["a late due date", { dueAt: 8_640_000_000_000_001 }],
	["a fractional due date", { dueAt: 0.5 }],
	["a non-numeric date", { dueAt: "2026-02-30" }],
	["an out-of-range priority", { priority: 4 }],
	["a completion", { done: true }],
	["a missing action time", { actedAt: undefined, dueAt: 0 }],
	["an early action time", { actedAt: -1, dueAt: 0 }],
	["a late action time", { actedAt: 253_402_300_800_000, dueAt: 0 }],
	["a fractional action time", { actedAt: 0.5, dueAt: 0 }],
	["a string action time", { actedAt: "0", dueAt: 0 }],
	["a count", { rrule: "FREQ=DAILY;INTERVAL=1;COUNT=4" }],
	["an end date", { rrule: "FREQ=DAILY;INTERVAL=1;UNTIL=20300101T000000Z" }],
	["an excessive interval", { rrule: "FREQ=DAILY;INTERVAL=10000" }],
	["a noncanonical rule", { rrule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=WE,MO" }],
	["an empty patch", {}],
])("rejects %s in a private task patch", (_case, patch) => {
	expect(
		parsePrivateEdit("privateTask.update", {
			...timedPrivateRow,
			...patch,
		}),
	).toBeNull();
});

it("refuses a private creation if a required ID or field is missing or malformed", () => {
	const input = {
		...timedPrivateRow,
		title: taskTitle,
		sortKey: "a0",
		listId: newPrivateId(),
	};
	expect(parsePrivateEdit("privateTask.create", input)).toEqual(input);
	expect(
		parsePrivateEdit("privateTask.create", { ...input, keyVersion: 3 }),
	).toBeNull();
	expect(
		parsePrivateEdit("privateTask.create", { ...input, title: undefined }),
	).toBeNull();
	expect(
		parsePrivateEdit("privateTask.create", {
			...input,
			parentId: [newPrivateId()],
		}),
	).toBeNull();
	expect(
		parsePrivateEdit("privateTask.create", {
			...input,
			listId: "ordinary-list",
		}),
	).toBeNull();
});

it("reads only validated recovery for the recorded private mutator", () => {
	const fields = { "task.title": taskTitle };
	const saved = { ...privateRow, fields };
	expect(parsePrivateRecovery("privateTask.create", saved)).toEqual(saved);
	for (const mutator of [
		"privateList.create",
		"task.create",
		"privateTask.other",
	]) {
		expect(parsePrivateRecovery(mutator, saved)).toBeNull();
	}
	for (const invalid of [
		{ ...saved, fields: {} },
		{ ...saved, fields: { "task.notes": notes } },
		{ ...saved, fields: { ...fields, "list.title": listTitle } },
		{ ...saved, fields: { ...fields, "task.notes": "plain text" } },
		{ ...saved, fields: { ...fields, "task.notes": null } },
		{ ...saved, fields: { ...fields, title: taskTitle } },
		{
			...saved,
			fields: JSON.parse(`{"task.title": "${taskTitle}", "__proto__":"plain"}`),
		},
		{ ...saved, keyVersion: privateRow.keyVersion - 1 },
		{ ...saved, workspaceId: "dpriv1-reserved" },
		{ ...saved, id: "ordinary-task" },
		{ ...saved, raw: { title: taskTitle } },
	]) {
		expect(parsePrivateRecovery("privateTask.create", invalid)).toBeNull();
	}
});

it.each([
	["standard", refusedEditListSchema, { mutator: "task.create", fields: null }],
	[
		"private",
		privateRefusedEditListSchema,
		{ mutator: "privateTask.create", recovery: null },
	],
])("an unknown limit unit does not hide the %s list", (_name, schema, row) => {
	const base = { id: "a", reason: "limit", createdAt: 1, ...row };
	const { edits } = schema.parse({
		owner: "u1",
		edits: [
			{ ...base, limit: { unit: "words", count: 5 } },
			{ ...base, id: "b", limit: { unit: "items", count: 5 } },
		],
	});
	expect(edits.map(({ limit }) => limit)).toEqual([
		null,
		{ unit: "items", count: 5 },
	]);
});
