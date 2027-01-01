SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
LOCK TABLE
  "habit_log",
  "karma_event",
  "list",
  "membership",
  "task",
  "workspace",
  "workspace_access_scope"
IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- 0102 scanned existing rows and has enforced the standard branch ever
-- since. NOT VALID enforces new writes without rescanning under this lock.
ALTER TABLE "habit_log"
  DROP CONSTRAINT "habit_log_standard_ids",
  ADD CONSTRAINT "habit_log_scope_ids" CHECK (((("habit_log"."id" is null or "habit_log"."id" not like 'dpriv1-%') and ("habit_log"."habit_id" is null or "habit_log"."habit_id" not like 'dpriv1-%')) or (
    ("habit_log"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and ("habit_log"."habit_id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "karma_event"
  DROP CONSTRAINT "karma_event_standard_ids",
  ADD CONSTRAINT "karma_event_scope_ids" CHECK (((("karma_event"."id" is null or "karma_event"."id" not like 'dpriv1-%') and ("karma_event"."task_id" is null or "karma_event"."task_id" not like 'dpriv1-%')) or (
    ("karma_event"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and ("karma_event"."task_id" is null or ("karma_event"."task_id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'))
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "list"
  DROP CONSTRAINT "list_standard_ids",
  ADD CONSTRAINT "list_scope_ids" CHECK (((("list"."id" is null or "list"."id" not like 'dpriv1-%') and ("list"."workspace_id" is null or "list"."workspace_id" not like 'dpriv1-%') and ("list"."folder_id" is null or "list"."folder_id" not like 'dpriv1-%')) or (
    ("list"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and ("list"."workspace_id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
    and "list"."folder_id" is null and "list"."icon" is null
    and (octet_length("list"."title") <= 2791 and "list"."title" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$')
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "membership"
  DROP CONSTRAINT "membership_standard_ids",
  ADD CONSTRAINT "membership_scope_ids" CHECK (((("membership"."id" is null or "membership"."id" not like 'dpriv1-%') and ("membership"."workspace_id" is null or "membership"."workspace_id" not like 'dpriv1-%')) or (
    ("membership"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and "membership"."id" = "membership"."workspace_id" and "membership"."role" = 'owner'
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "task"
  DROP CONSTRAINT "task_standard_ids",
  ADD CONSTRAINT "task_scope_ids" CHECK (((("task"."id" is null or "task"."id" not like 'dpriv1-%') and ("task"."list_id" is null or "task"."list_id" not like 'dpriv1-%') and ("task"."parent_id" is null or "task"."parent_id" not like 'dpriv1-%')) or (
    ("task"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and ("task"."list_id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
    and ("task"."parent_id" is null or ("task"."parent_id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'))
    and (octet_length("task"."title") <= 2791 and "task"."title" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$')
    and ("task"."notes" is null or (octet_length("task"."notes") <= 176189 and "task"."notes" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$'))
    and ("task"."category" is null or (octet_length("task"."category") <= 2791 and "task"."category" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$'))
    and ("task"."quantity" is null or (octet_length("task"."quantity") <= 317 and "task"."quantity" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$'))
    and ("task"."unit" is null or (octet_length("task"."unit") <= 231 and "task"."unit" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$'))
    and "task"."priority" between 0 and 3 and not "task"."has_import_activation"
    and "task"."fallback_user_id" is null and "task"."reminder_time" is null
    and "task"."repeat_every_min" is null and "task"."max_repeats" is null and not "task"."urgent"
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "workspace"
  DROP CONSTRAINT "workspace_standard_ids",
  ADD CONSTRAINT "workspace_scope_ids" CHECK (((("workspace"."id" is null or "workspace"."id" not like 'dpriv1-%')) or (
    ("workspace"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and "workspace"."kind" = 'shared'
    and (octet_length("workspace"."name") <= 658 and "workspace"."name" collate "C" ~ '^dtxt1[.][1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$')
  )) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE "workspace_access_scope"
  DROP CONSTRAINT "workspace_access_scope_standard_ids",
  ADD CONSTRAINT "workspace_access_scope_scope_ids" CHECK (((("workspace_access_scope"."id" is null or "workspace_access_scope"."id" not like 'dpriv1-%') and ("workspace_access_scope"."workspace_id" is null or "workspace_access_scope"."workspace_id" not like 'dpriv1-%')) or (
    ("workspace_access_scope"."id" collate "C" ~ '^dpriv1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') and "workspace_access_scope"."id" = "workspace_access_scope"."workspace_id"
  )) is true) NOT VALID;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
