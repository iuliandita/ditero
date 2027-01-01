CREATE INDEX "list_workspace_id_idx" ON "list" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "task_list_id_idx" ON "task" USING btree ("list_id");