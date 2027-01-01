-- What zero-cache may copy: the tables and columns in src/zero/schema.gen.ts, and
-- nothing else. Credentials, keys, sessions and server-only columns such as
-- invite.token stay out of the Zero replica and its backups. A later migration
-- that adds, drops or retypes a synced column must change this publication too:
-- see "Changing what Zero syncs" in docs/runbooks/database-roles.md.
CREATE PUBLICATION ditero_sync FOR TABLE
 public.account_setup (
  id, outcome, revision, catalog_version, locale, latest_receipt, generated_ids,
  created_at, updated_at
 ),
 public.attachment (
  id, workspace_id, parent_kind, parent_id, key_version, state, filename_ciphertext,
  content_type_ciphertext, dek_wrapped, declared_bytes, observed_bytes,
  ciphertext_sha256, storage_key, thumbnail_storage_key, uploaded_by,
  reservation_expires_at, created_at, committed_at, deleted_at
 ),
 public.comment (
  id, task_id, author_id, body, created_at, edited_at, historical_author_kind,
  historical_author_name, imported_at, provenance_redacted_at
 ),
 public.dashboard (
  id, owner_id, workspace_id, scope, name, icon, panels, sort_key, created_at,
  updated_at
 ),
 public.focus_interval_start (
  user_id, interval_id
 ),
 public.focus_session (
  id, user_id, task_id, kind, started_at, ended_at, duration_sec, created_at
 ),
 public.folder (
  id, workspace_id, name, sort_key
 ),
 public.habit_log (
  id, habit_id, date, status, karma_delta, completed_by, completed_at, created_at
 ),
 public.invite (
  id, workspace_id, role, email, status, expires_at, max_uses, uses, claimed_by,
  attach_task_id, attach_kind, created_by, created_at
 ),
 public.karma (
  user_id, points, level, updated_at
 ),
 public.karma_event (
  id, user_id, date, delta, reason, created_at
 ),
 public.label (
  id, workspace_id, name, color
 ),
 public.list (
  id, workspace_id, owner_id, title, kind, icon, folder_id, sort_key,
  completed_display
 ),
 public.managed_account (
  id, user_id, guardian_id, restricted, created_at
 ),
 public.membership (
  id, user_id, workspace_id, role
 ),
 public.notification_channel (
  id, user_id, kind, enabled, verified_at, ack_verified_at, last_error_at,
  last_error_code, created_at, updated_at
 ),
 public.reminder_state (
  id, task_id, occurrence_at, recipient_user_id, status, fire_count, next_attempt_at,
  deferred_until, fired_late, acked_at, acked_via, ack_outcome, created_at
 ),
 public.task (
  id, list_id, title, done, has_import_activation, notes, due_at, due_all_day,
  priority, completed_at, created_at, sort_key, parent_id, quantity, unit, category,
  rrule, recurrence_anchor_at, recurrence_consumed, recurrence_relative,
  reminder_time, repeat_every_min, max_repeats, fallback_user_id, urgent
 ),
 public.task_assignee (
  id, task_id, user_id
 ),
 public.task_completion_event (
  id, task_id, actor_user_id, recorded_at, origin, action, before_due_at,
  before_due_all_day, before_done, after_due_at, after_done, habit_date,
  before_habit_status, after_habit_status
 ),
 public.task_label (
  id, task_id, label_id
 ),
 public.task_notification_activation (
  task_id, status
 ),
 public.template (
  id, workspace_id, kind, name, icon, content, created_by, historical_creator_kind,
  historical_creator_name, imported_at, provenance_redacted_at
 ),
 public."user" (
  id, name, image
 ),
 public.user_pref (
  id, keymap, keymap_profile, home_view_ref, pinned_views, karma_goals, vacation,
  focus, timezone, timezone_chosen, quiet_hours, escalation_defaults, locale, theme,
  appearance, e2e_auto_lock_minutes, created_at, updated_at
 ),
 public.view (
  id, owner_id, workspace_id, name, icon, scope, filter, display, sort_key,
  created_at, updated_at
 ),
 public.workspace (
  id, name, owner_id, kind, rotation_required
 ),
 public.workspace_access_scope (
  id, user_id, workspace_id
 );
--> statement-breakpoint
-- A digest of the tables and columns above. Provisioning grants nothing from a
-- publication that does not match it, so every later migration that changes a
-- published table or column updates this comment.
COMMENT ON PUBLICATION ditero_sync IS 'managed by ditero migrations: sha256 de13fe43ea492974403956df6acf2b27c5d5caab0b2a4e2f61b07bd3352e9b2c';
--> statement-breakpoint
DO $$
DECLARE
 published record;
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ditero_zero') THEN
  -- Zero creates its own schemas and its metadata publication in this database.
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO ditero_zero', current_database());
  GRANT USAGE ON SCHEMA public TO ditero_zero;
  FOR published IN
   SELECT schemaname, tablename,
    (SELECT string_agg(quote_ident(name), ', ') FROM unnest(attnames) AS name) AS columns
   FROM pg_publication_tables WHERE pubname = 'ditero_sync'
  LOOP
   EXECUTE format('GRANT SELECT (%s) ON %I.%I TO ditero_zero',
    published.columns, published.schemaname, published.tablename);
  END LOOP;
 END IF;
END $$;
