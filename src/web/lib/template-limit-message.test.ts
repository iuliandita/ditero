import { expect, test } from "vitest";
import { CONTENT_LIMITS } from "../../domain/content-limits.ts";
import type { TemplateContent } from "../../domain/template.ts";
import { templateLimitMessage } from "./template-limit-message.ts";

const empty: TemplateContent = { kind: "list", listKind: "tasks", tasks: [] };

test("template refusals distinguish the list title, total rows, and an individual task's subtasks", () => {
	expect(
		templateLimitMessage("x".repeat(CONTENT_LIMITS.title + 1), empty),
	).toContain("list title");
	const tasks = Array.from({ length: CONTENT_LIMITS.templateRows }, () => ({
		title: "Task",
		subtasks: [{ title: "Child" }],
	}));
	expect(templateLimitMessage("List", { ...empty, tasks })).toContain(
		"too many tasks and subtasks",
	);
	const subtasks = Array.from(
		{ length: CONTENT_LIMITS.templateSubtasks + 1 },
		() => ({ title: "Child" }),
	);
	expect(
		templateLimitMessage("List", {
			...empty,
			tasks: [{ title: "Groceries", subtasks }],
		}),
	).toMatch(/Groceries.*too many subtasks/);
});
