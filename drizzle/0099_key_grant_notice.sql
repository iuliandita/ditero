CREATE TABLE "key_grant_notice" (
	"request_id" text PRIMARY KEY NOT NULL,
	"requester_id" text NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "key_grant_notice" ADD CONSTRAINT "key_grant_notice_request_id_key_grant_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."key_grant_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "key_grant_notice_due" ON "key_grant_notice" USING btree ("next_attempt_at");--> statement-breakpoint
-- Live push registrations for many recipients in one statement. Runs with the
-- caller's rights and reads each recipient's rows in that recipient's context,
-- so native_push_registration_owner still decides what is visible.
CREATE FUNCTION public.native_push_targets(recipients text[])
RETURNS TABLE (recipient_id text, registration_id text)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
 previous_user text := current_setting('ditero.user_id', true);
 recipient text;
BEGIN
 FOREACH recipient IN ARRAY recipients LOOP
  PERFORM set_config('ditero.user_id', recipient, true);
  RETURN QUERY
   SELECT r.user_id, r.id
   FROM public.native_push_registration r
   JOIN public.session s ON s.id = r.session_id AND s.user_id = r.user_id
   JOIN public.native_session_link l
     ON l.session_id = s.id AND l.user_id = r.user_id AND l.device_id = r.device_id
   JOIN public.user_device d ON d.id = r.device_id AND d.user_id = r.user_id
   WHERE r.user_id = recipient AND s.expires_at > now() AND d.revoked_at IS NULL
   ORDER BY r.id;
 END LOOP;
 PERFORM set_config('ditero.user_id', coalesce(previous_user, ''), true);
END;
$$;
--> statement-breakpoint
-- Requests that were already waiting may have lost their notice. Row security is
-- forced on the key tables, so even their owner reads each member's requests in
-- that member's context.
DO $$
DECLARE
 previous_user text := current_setting('ditero.user_id', true);
 announced text[];
 member text;
BEGIN
 -- Any queued row, in any state, means the request was announced: one
 -- transaction writes them all.
 SELECT coalesce(array_agg(DISTINCT split_part(o.idempotency_key, ':', 2)), '{}')
 INTO announced
 FROM public.notification_outbox o WHERE o.idempotency_key LIKE 'key\_grant:%';
 FOR member IN SELECT DISTINCT m.user_id FROM public.membership m LOOP
  PERFORM set_config('ditero.user_id', member, true);
  INSERT INTO public.key_grant_notice (request_id, requester_id)
  SELECT r.id, r.user_id
  FROM public.membership m
  JOIN public.key_grant_request r ON r.membership_id = m.id AND r.user_id = m.user_id
  JOIN public.workspace_key k
    ON k.workspace_id = r.workspace_id AND k.version = r.requested_version AND k.active
  WHERE m.user_id = member AND r.state = 'key_pending'
   -- Sent rows are pruned after 30 days by default. Past that, no row does not
   -- mean no notice. Opening a client asks again for those.
   AND r.requested_at > now() - interval '30 days'
   AND r.id <> ALL (announced)
   -- A key rotation opens a request, in the same transaction as the new key, for
   -- a member who has not enrolled. Nobody can grant that one yet.
   AND (r.requested_at <> k.created_at OR EXISTS (
    SELECT 1 FROM public.user_key u
    WHERE u.user_id = r.user_id AND u.state = 'ready' AND u.retired_at IS NULL))
  ON CONFLICT (request_id) DO NOTHING;
 END LOOP;
 PERFORM set_config('ditero.user_id', coalesce(previous_user, ''), true);
END;
$$;
