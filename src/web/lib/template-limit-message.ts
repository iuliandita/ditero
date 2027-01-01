import {
	CONTENT_LIMITS,
	exceedsContentLength,
} from "../../domain/content-limits.ts";
import {
	type TemplateContent,
	templateWriteContentSchema,
} from "../../domain/template.ts";
import { m } from "../../paraglide/messages.js";
import { contentLimitMessage } from "./mutator-messages.ts";

export function templateLimitMessage(
	name: string,
	content: TemplateContent,
): string | null {
	if (
		content.kind === "list" &&
		exceedsContentLength(name, CONTENT_LIMITS.title)
	) {
		return m.template_list_title_limit({
			limit: contentLimitMessage("characters", CONTENT_LIMITS.title),
		});
	}
	const result = templateWriteContentSchema.safeParse(content);
	if (result.success) return null;
	for (const issue of result.error.issues) {
		if (issue.code !== "too_big") continue;
		const [root, row, field, child, childField] = issue.path;
		const limit = contentLimitMessage(
			issue.origin === "array" ? "items" : "characters",
			Number(issue.maximum),
		);
		if (root === "tasks" && row === undefined)
			return m.template_list_rows_limit({ limit });
		const task =
			content.kind === "task"
				? content.task
				: typeof row === "number"
					? content.tasks[row]
					: undefined;
		if (!task) continue;
		const path =
			content.kind === "task"
				? [row, field, child]
				: [field, child, childField];
		const affected =
			path[0] === "subtasks" && typeof path[1] === "number"
				? (task.subtasks?.[path[1]] ?? task)
				: task;
		const title = affected.title;
		const taskName =
			title.length > 80 ? `${title.slice(0, 80).toWellFormed()}…` : title;
		if (path[0] === "subtasks" && path[1] === undefined)
			return m.template_task_subtasks_limit({ task: taskName, limit });
		if ((path[2] ?? path[0]) === "title")
			return m.template_task_title_limit({ task: taskName, limit });
		return m.template_task_content_limit({ task: taskName, limit });
	}
	return null;
}
