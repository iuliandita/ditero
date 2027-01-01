import { expect, it } from "vitest";
import { mutators } from "../zero/mutators.ts";
import {
	authoredText,
	isKeptMutator,
	keptArgs,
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
		"channel.connect",
		{ name: "Phone", token: "secret", content: { token: "secret" } },
		{ name: "Phone" },
	],
	["task.create", null, {}],
])("keeps only the text fields of %s %j", (mutator, args, expected) => {
	expect(keptArgs(mutator, args)).toEqual(expected);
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
