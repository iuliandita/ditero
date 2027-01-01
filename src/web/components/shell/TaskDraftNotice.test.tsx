import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { Task } from "../../../zero/schema.gen.ts";
import { markTaskPanelOpen } from "../../lib/use-wide-content.ts";
import { TaskDraftNotice } from "./TaskDraftNotice.tsx";

const fixture = vi.hoisted(() => ({ ids: ["editing", "other", "missing"] }));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
}));
vi.mock("../../lib/TaskDraftProvider.tsx", () => ({
	useTaskDraftStore: () => ({
		ids: () => fixture.ids,
		subscribe: () => () => {},
	}),
}));

test("the notice keeps other draft links visible and does not render an empty list", () => {
	const release = markTaskPanelOpen({
		id: "editing",
		docked: true,
		dismiss: () => {},
	});
	try {
		const editing = { id: "editing", title: "Current editor" } as Task;
		const other = { id: "other", title: "Other draft" } as Task;
		const render = (tasks: Task[]) =>
			renderToStaticMarkup(<TaskDraftNotice tasks={tasks} onOpen={() => {}} />);
		expect(render([editing, other])).toContain("Other draft");
		expect(render([editing, other])).not.toContain("Current editor");
		expect(render([editing])).toBe("");
	} finally {
		release();
	}
});
