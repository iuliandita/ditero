import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { m } from "../../../paraglide/messages.js";
import type { Task } from "../../../zero/schema.gen.ts";
import { useTaskDraftStore } from "../../lib/TaskDraftProvider.tsx";
import { useOpenTaskPanels } from "../../lib/use-wide-content.ts";

export function TaskDraftNotice({
	tasks,
	onOpen,
}: {
	tasks: readonly Task[];
	onOpen: (task: Task) => void;
}) {
	const drafts = useTaskDraftStore();
	const ids = useSyncExternalStore(drafts.subscribe, drafts.ids);
	const panels = useOpenTaskPanels();
	const entries = ids.flatMap((id) => {
		const task = tasks.find((row) => row.id === id);
		return task && !panels.some((panel) => panel.id === id) ? [task] : [];
	});
	if (entries.length === 0) return null;
	return (
		<details className="mx-4 mt-2 text-sm" data-testid="task-draft-notice">
			<summary className="w-fit cursor-pointer rounded-sm text-muted-foreground">
				{m.task_unsaved_drafts()}
			</summary>
			<ul>
				{entries.map((task) => (
					<li key={task.id}>
						<Button
							variant="ghost"
							size="sm"
							className="h-auto min-h-8 max-w-full justify-start pointer-coarse:min-h-11"
							onClick={() => {
								for (const panel of panels) panel.dismiss();
								onOpen(task);
							}}
						>
							<bdi className="truncate">{task.title}</bdi>
						</Button>
					</li>
				))}
			</ul>
		</details>
	);
}
