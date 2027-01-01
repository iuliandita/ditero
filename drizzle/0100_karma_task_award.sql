ALTER TABLE "karma_event" ADD COLUMN "task_id" text;--> statement-breakpoint
ALTER TABLE "karma_event" ADD CONSTRAINT "karma_event_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karma_event" ADD CONSTRAINT "karma_event_task_id_unique" UNIQUE("task_id");
