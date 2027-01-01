-- Hold off writers during the collision scan, while ordinary reads can continue.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
LOCK TABLE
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
  "workspace_access_scope"
IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  target record;
  collision boolean;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('attachment', $check$"attachment"."id" not like 'dpriv1-%' and "attachment"."workspace_id" not like 'dpriv1-%' and "attachment"."parent_id" not like 'dpriv1-%'$check$),
      ('comment', $check$"comment"."id" not like 'dpriv1-%' and "comment"."task_id" not like 'dpriv1-%'$check$),
      ('dashboard', $check$"dashboard"."id" not like 'dpriv1-%' and "dashboard"."workspace_id" not like 'dpriv1-%'$check$),
      ('focus_session', $check$"focus_session"."id" not like 'dpriv1-%' and "focus_session"."task_id" not like 'dpriv1-%'$check$),
      ('folder', $check$"folder"."id" not like 'dpriv1-%' and "folder"."workspace_id" not like 'dpriv1-%'$check$),
      ('habit_log', $check$"habit_log"."id" not like 'dpriv1-%' and "habit_log"."habit_id" not like 'dpriv1-%'$check$),
      ('invite', $check$"invite"."id" not like 'dpriv1-%' and "invite"."workspace_id" not like 'dpriv1-%' and "invite"."attach_task_id" not like 'dpriv1-%'$check$),
      ('karma_event', $check$"karma_event"."id" not like 'dpriv1-%' and "karma_event"."task_id" not like 'dpriv1-%'$check$),
      ('label', $check$"label"."id" not like 'dpriv1-%' and "label"."workspace_id" not like 'dpriv1-%'$check$),
      ('list', $check$"list"."id" not like 'dpriv1-%' and "list"."workspace_id" not like 'dpriv1-%' and "list"."folder_id" not like 'dpriv1-%'$check$),
      ('membership', $check$"membership"."id" not like 'dpriv1-%' and "membership"."workspace_id" not like 'dpriv1-%'$check$),
      ('reminder_state', $check$"reminder_state"."id" not like 'dpriv1-%' and "reminder_state"."task_id" not like 'dpriv1-%'$check$),
      ('task', $check$"task"."id" not like 'dpriv1-%' and "task"."list_id" not like 'dpriv1-%' and "task"."parent_id" not like 'dpriv1-%'$check$),
      ('task_assignee', $check$"task_assignee"."id" not like 'dpriv1-%' and "task_assignee"."task_id" not like 'dpriv1-%'$check$),
      ('task_label', $check$"task_label"."id" not like 'dpriv1-%' and "task_label"."task_id" not like 'dpriv1-%' and "task_label"."label_id" not like 'dpriv1-%'$check$),
      ('template', $check$"template"."id" not like 'dpriv1-%' and "template"."workspace_id" not like 'dpriv1-%'$check$),
      ('view', $check$"view"."id" not like 'dpriv1-%' and "view"."workspace_id" not like 'dpriv1-%'$check$),
      ('workspace', $check$"workspace"."id" not like 'dpriv1-%'$check$),
      ('workspace_access_scope', $check$"workspace_access_scope"."id" not like 'dpriv1-%' and "workspace_access_scope"."workspace_id" not like 'dpriv1-%'$check$)
    ) AS guarded(table_name, predicate)
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT FROM public.%I WHERE NOT (%s))',
      target.table_name, target.predicate) INTO collision;
    IF collision THEN
      RAISE EXCEPTION 'Cannot reserve the dpriv1- ID prefix: existing IDs in public.% use the reserved namespace.',
        target.table_name
        USING HINT = 'Resolve the ID collision before rerunning the migration.';
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- The scan above used the same predicates with writers excluded. NOT VALID
-- keeps PostgreSQL from scanning again while it holds ACCESS EXCLUSIVE.
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_standard_ids" CHECK ("attachment"."id" not like 'dpriv1-%' and "attachment"."workspace_id" not like 'dpriv1-%' and "attachment"."parent_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_standard_ids" CHECK ("comment"."id" not like 'dpriv1-%' and "comment"."task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "dashboard" ADD CONSTRAINT "dashboard_standard_ids" CHECK ("dashboard"."id" not like 'dpriv1-%' and "dashboard"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "focus_session" ADD CONSTRAINT "focus_session_standard_ids" CHECK ("focus_session"."id" not like 'dpriv1-%' and "focus_session"."task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_standard_ids" CHECK ("folder"."id" not like 'dpriv1-%' and "folder"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "habit_log" ADD CONSTRAINT "habit_log_standard_ids" CHECK ("habit_log"."id" not like 'dpriv1-%' and "habit_log"."habit_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "invite" ADD CONSTRAINT "invite_standard_ids" CHECK ("invite"."id" not like 'dpriv1-%' and "invite"."workspace_id" not like 'dpriv1-%' and "invite"."attach_task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "karma_event" ADD CONSTRAINT "karma_event_standard_ids" CHECK ("karma_event"."id" not like 'dpriv1-%' and "karma_event"."task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "label" ADD CONSTRAINT "label_standard_ids" CHECK ("label"."id" not like 'dpriv1-%' and "label"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "list" ADD CONSTRAINT "list_standard_ids" CHECK ("list"."id" not like 'dpriv1-%' and "list"."workspace_id" not like 'dpriv1-%' and "list"."folder_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_standard_ids" CHECK ("membership"."id" not like 'dpriv1-%' and "membership"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "reminder_state" ADD CONSTRAINT "reminder_state_standard_ids" CHECK ("reminder_state"."id" not like 'dpriv1-%' and "reminder_state"."task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_standard_ids" CHECK ("task"."id" not like 'dpriv1-%' and "task"."list_id" not like 'dpriv1-%' and "task"."parent_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "task_assignee" ADD CONSTRAINT "task_assignee_standard_ids" CHECK ("task_assignee"."id" not like 'dpriv1-%' and "task_assignee"."task_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "task_label" ADD CONSTRAINT "task_label_standard_ids" CHECK ("task_label"."id" not like 'dpriv1-%' and "task_label"."task_id" not like 'dpriv1-%' and "task_label"."label_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "template" ADD CONSTRAINT "template_standard_ids" CHECK ("template"."id" not like 'dpriv1-%' and "template"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "view" ADD CONSTRAINT "view_standard_ids" CHECK ("view"."id" not like 'dpriv1-%' and "view"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_standard_ids" CHECK ("workspace"."id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
ALTER TABLE "workspace_access_scope" ADD CONSTRAINT "workspace_access_scope_standard_ids" CHECK ("workspace_access_scope"."id" not like 'dpriv1-%' and "workspace_access_scope"."workspace_id" not like 'dpriv1-%') NOT VALID;--> statement-breakpoint
-- All pending migrations share one transaction, so end the limit here.
SET LOCAL lock_timeout TO DEFAULT;
