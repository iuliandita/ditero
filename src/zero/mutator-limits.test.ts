import { randomUUID } from "node:crypto";
import { defineMutator, defineMutators, Zero } from "@rocicorp/zero";
import { expect, test } from "vitest";
import { z } from "zod";
import { CONTENT_LIMITS } from "../domain/content-limits.ts";
import { panelsUpdateSchema } from "../domain/dashboard.ts";
import { mutatorContentLimit } from "../domain/mutator-error.ts";
import { parseMutatorInput } from "../domain/mutator-input.ts";
import { templateWriteContentSchema } from "../domain/template.ts";
import { mutatorDefinitions, mutators } from "./mutators.ts";
import { schema } from "./schema.gen.ts";

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function requireBound(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error(`unbounded input: ${path}`);
	return value;
}

// Derive a JSON byte upper bound from every accepted field and every union
// branch. Escaped characters can use six bytes per code point.
function maxJsonBytes(schema: z.ZodType, path: string): number {
	if (schema === panelsUpdateSchema) {
		// Only stored legacy content can bypass the strict panel schema, which
		// is covered by dashboard.create. The update envelope still caps both.
		requireBound(
			z.toJSONSchema(schema, { unrepresentable: "any" }).maxItems,
			path,
		);
		return CONTENT_LIMITS.mutationBytes;
	}
	if (schema instanceof z.ZodUUID) return 38;
	if (schema instanceof z.ZodString)
		return schema.format === "uuid"
			? 38
			: 2 + 6 * requireBound(schema.maxLength, path);
	if (schema instanceof z.ZodBoolean) return 5;
	if (schema instanceof z.ZodNumber) return 25;
	if (schema instanceof z.ZodNull) return 4;
	if (schema instanceof z.ZodLiteral)
		return Math.max(...[...schema.values].map(jsonBytes));
	if (schema instanceof z.ZodEnum)
		return Math.max(...schema.options.map(jsonBytes));
	if (schema instanceof z.ZodNullable)
		return Math.max(4, maxJsonBytes(schema.unwrap() as z.ZodType, path));
	if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)
		return maxJsonBytes(schema.unwrap() as z.ZodType, path);
	if (schema instanceof z.ZodUnion)
		return Math.max(
			...schema.options.map((option, i) =>
				maxJsonBytes(option as z.ZodType, `${path}[${i}]`),
			),
		);
	if (schema instanceof z.ZodPipe)
		return maxJsonBytes(
			(schema.in instanceof z.ZodTransform
				? schema.out
				: schema.in) as z.ZodType,
			path,
		);
	if (schema instanceof z.ZodObject) {
		const fields = Object.entries<z.ZodType>(schema.shape);
		return (
			2 +
			Math.max(0, fields.length - 1) +
			fields.reduce(
				(total, [name, field]) =>
					total + jsonBytes(name) + 1 + maxJsonBytes(field, `${path}.${name}`),
				0,
			)
		);
	}
	if (schema instanceof z.ZodArray) {
		const item = maxJsonBytes(schema.element as z.ZodType, `${path}[]`);
		const max = requireBound(
			z.toJSONSchema(schema, { unrepresentable: "any" }).maxItems,
			path,
		);
		return 2 + max * item + Math.max(0, max - 1);
	}
	if (schema instanceof z.ZodRecord) {
		const key = maxJsonBytes(schema.keyType as z.ZodType, `${path} keys`);
		const value = maxJsonBytes(schema.valueType as z.ZodType, `${path} values`);
		const max = requireBound(schema.meta()?.maxProperties, path);
		return 2 + max * (key + 1 + value) + Math.max(0, max - 1);
	}
	throw new Error(`unsupported input schema at ${path}: ${schema.def.type}`);
}

const args = Object.entries(mutatorDefinitions).flatMap(([namespace, group]) =>
	Object.entries(group).map(([name, definition]) => ({
		mutation: `${namespace}.${name}`,
		input: definition.inputSchema,
	})),
);

test.each(args)("$mutation has bounded input fields", ({ mutation, input }) => {
	expect(maxJsonBytes(input, mutation)).toBeGreaterThan(0);
});

test("a template can reach the mutation byte limit but cannot exceed it", () => {
	const argsSchema = mutatorDefinitions.template.save.inputSchema;
	const templateSchema = templateWriteContentSchema.options[0];
	const taskSchema = templateSchema.shape.tasks.element;
	const notesLimit = requireBound(
		taskSchema.shape.notes.unwrap().maxLength,
		"template notes",
	);
	const payload = {
		id: "template",
		workspaceId: "workspace",
		name: "Template",
		kind: "list" as const,
		content: {
			kind: "list" as const,
			listKind: "tasks" as const,
			tasks: [] as { title: string; notes: string }[],
		},
	};
	const row = { title: "Task", notes: "x".repeat(notesLimit) };
	const budget = CONTENT_LIMITS.mutationBytes - jsonBytes(payload);
	const count = Math.floor(budget / (jsonBytes(row) + 1));
	payload.content.tasks = Array.from({ length: count }, () => ({ ...row }));
	const tail = { title: "Tail", notes: "" };
	payload.content.tasks.push(tail);
	const remainder = CONTENT_LIMITS.mutationBytes - jsonBytes(payload);
	expect(remainder).toBeGreaterThanOrEqual(0);
	expect(remainder).toBeLessThan(notesLimit);
	tail.notes = "x".repeat(remainder);

	expect(jsonBytes(payload)).toBe(CONTENT_LIMITS.mutationBytes);
	expect(parseMutatorInput(argsSchema, payload)).toEqual(payload);
	tail.notes += "x";
	expect(() => parseMutatorInput(argsSchema, payload)).toThrow(
		`[limit:bytes:${CONTENT_LIMITS.mutationBytes}] [code:content_limit]`,
	);
});

test("a task can replace exactly the supported number of labels", () => {
	const input = mutatorDefinitions.taskLabel.set.inputSchema;
	const labelIds = Array.from(
		{ length: CONTENT_LIMITS.taskLabels },
		(_, i) => `label-${i}`,
	);
	const payload = { taskId: "task", labelIds };
	expect(parseMutatorInput(input, payload)).toEqual(payload);
	labelIds.push("one-more");
	expect(() => parseMutatorInput(input, payload)).toThrow(
		`[limit:items:${CONTENT_LIMITS.taskLabels}] [code:content_limit]`,
	);
});

test.each([
	{
		field: "title",
		value: "x".repeat(CONTENT_LIMITS.title + 1),
		limit: CONTENT_LIMITS.title,
	},
	{
		field: "notes",
		value: "x".repeat(CONTENT_LIMITS.notes + 1),
		limit: CONTENT_LIMITS.notes,
	},
] as const)("Zero reports an optimistic $field refusal without queuing it", async ({
	field,
	value,
	limit,
}) => {
	const registry = defineMutators(mutators, {
		test: {
			next: defineMutator(z.object({ ok: z.boolean() }), async () => {}),
		},
	});
	const userID = randomUUID();
	const zero = new Zero<typeof schema>({
		cacheURL: null,
		context: { id: userID },
		kvStore: "mem",
		logLevel: "error",
		logSink: { log() {} },
		mutators: registry,
		schema,
		userID,
	});
	try {
		const refused = await zero.mutate(
			registry.task.update({ id: "task", [field]: value }),
		).client;
		expect(refused).toMatchObject({ type: "error", error: { type: "app" } });
		if (refused.type !== "error")
			throw new Error("expected optimistic refusal");
		expect(mutatorContentLimit(refused.error.message)).toEqual({
			unit: "characters",
			limit,
		});
		expect(await zero.pendingMutations()).toBe(0);
		expect(
			await zero.mutate(registry.test.next({ ok: true })).client,
		).toMatchObject({ type: "success" });
		expect(await zero.pendingMutations()).toBe(1);
	} finally {
		await zero.close();
	}
});
