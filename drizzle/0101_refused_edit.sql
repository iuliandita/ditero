CREATE TABLE "refused_edit" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"mutation_id" bigint NOT NULL,
	"mutator" text NOT NULL,
	"args" json,
	"args_bytes" integer NOT NULL,
	"reason" text NOT NULL,
	"limit_unit" text,
	"limit_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refused_edit_mutation_unique" UNIQUE("user_id","client_id","mutation_id")
);
--> statement-breakpoint
ALTER TABLE "refused_edit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "refused_edit" ADD CONSTRAINT "refused_edit_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refused_edit_created_at" ON "refused_edit" USING btree ("created_at");--> statement-breakpoint
CREATE POLICY "refused_edit_owner_select" ON "refused_edit" AS PERMISSIVE FOR SELECT TO public USING ("refused_edit"."user_id" = current_setting('ditero.user_id', true));--> statement-breakpoint
CREATE POLICY "refused_edit_owner_insert" ON "refused_edit" AS PERMISSIVE FOR INSERT TO public WITH CHECK ("refused_edit"."user_id" = current_setting('ditero.user_id', true));--> statement-breakpoint
CREATE POLICY "refused_edit_owner_delete" ON "refused_edit" AS PERMISSIVE FOR DELETE TO public USING ("refused_edit"."user_id" = current_setting('ditero.user_id', true));--> statement-breakpoint
-- Row security hides other users' rows from the app, so expiry runs as the owner.
CREATE FUNCTION public.prune_refused_edits() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
 WITH expired AS MATERIALIZED (
  SELECT id FROM public.refused_edit
  WHERE created_at < now() - interval '30 days'
  ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED
 ), removed AS (
  DELETE FROM public.refused_edit r USING expired e WHERE r.id = e.id RETURNING 1
 ) SELECT count(*)::integer FROM removed
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.prune_refused_edits() FROM PUBLIC;
--> statement-breakpoint
-- Same roles as the existing cleanup function, whatever their names.
DO $$
DECLARE runtime_role record;
BEGIN
 FOR runtime_role IN
  SELECT oid, rolname FROM pg_roles
  WHERE NOT rolsuper
    AND has_function_privilege(oid, 'public.prune_focus_intervals()', 'EXECUTE')
 LOOP
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.prune_refused_edits() TO %I', runtime_role.rolname);
 END LOOP;
END $$;
