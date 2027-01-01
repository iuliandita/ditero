# External Database Roles

Configure verified connections using the [database TLS guide](database-tls.md);
private CA configuration differs between the application and Zero.

PostgreSQL 15 or newer is required. Use `wal_level=logical`, sufficient replication
slots/WAL senders, and direct connections. The bundled stack uses PostgreSQL 18.

Use three database logins:

- A migration owner that owns the database schema but is not a superuser.
- A runtime login with DML privileges but no RLS-table ownership, privileged role membership, `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, or `REPLICATION`.
- A direct Zero login that is not a superuser, reads only the synced tables, and holds `REPLICATION` and `BYPASSRLS`. See [Zero login and publication](#zero-login-and-publication).

Create the owner and runtime roles before the first migration. As a database administrator, adapt and run:

```sql
create role ditero_migrator login password 'replace-me'
  nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
create role ditero_runtime login password 'replace-me'
  nosuperuser nocreatedb nocreaterole noinherit nobypassrls;

alter database ditero owner to ditero_migrator;
alter schema public owner to ditero_migrator;
grant connect on database ditero to ditero_runtime;
grant usage on schema public to ditero_runtime;
create schema server_private authorization ditero_migrator;
revoke all on schema server_private from public;
grant usage on schema server_private to ditero_runtime;
alter default privileges for role ditero_migrator in schema server_private
  grant select, insert, update on tables to ditero_runtime;
alter default privileges for role ditero_migrator in schema public
  grant select, insert, update, delete on tables to ditero_runtime;
alter default privileges for role ditero_migrator in schema public
  grant usage, select, update on sequences to ditero_runtime;
```

Membership removal does not require database `TEMP` privilege. Keep the runtime
role restricted during an upgrade; no schema or stored-data migration is needed for
this fix. Existing coordinated database/blob backups and client versions remain
compatible. Application rollback can restore the former TEMP requirement
and the 403 response for foreign attachment downloads; current downloads return
404 for both foreign and missing IDs. Rollback needs no data conversion.

## Runtime role and key-grant upgrade

Migration `0092_database_role_boundaries` binds every new membership key to the
recipient's actual membership, user and workspace, and requires the caller as
granter even for self-grants. Request updates can change
only `state`, `granted_at` and `failure_reason`; a trigger enforces this even
when a custom or inherited role retains table-wide UPDATE. Existing rows are
preserved. Membership-key updates can change only `enc`, `ciphertext` and
`recipient_public_key`, matching identity rotation. The named runtime role also
receives column-level UPDATE grants on both tables.

The migration removes PUBLIC execution of the bounded focus expiry function.
It automatically grants execution to every existing non-superuser role with
DELETE on `public.focus_interval_start`, including custom runtime role names
and roles receiving that privilege through inheritance. Read-only roles do not
receive it. The built-in entrypoints migrate and then start the server, so this
preserves existing cleanup authority without an intervening manual grant.

Before upgrading Compose or Helm, stop app and Zero writers and back up the
coordinated PostgreSQL, attachment and replica recovery set with the original
secrets. Apply migrations with the existing migration owner. Initialization
scripts do not rerun on retained database volumes; this migration applies the
changes to existing databases as well as fresh installs. Deployment logins and
Zero publications are unchanged. Helm does not provision database roles.

For a runtime role created after migration, or a custom role whose previous
grants did not include DELETE on `public.focus_interval_start`, grant cleanup
execution before deploying the updated application. Adapt these commands to the
runtime role name and run them as the migration owner:

```sql
revoke update on public.key_grant_request, public.membership_key from ditero_runtime;
grant update (state, granted_at, failure_reason)
  on public.key_grant_request to ditero_runtime;
grant update (enc, ciphertext, recipient_public_key)
  on public.membership_key to ditero_runtime;
grant execute on function public.prune_focus_intervals() to ditero_runtime;
grant execute on function public.prune_refused_edits() to ditero_runtime;
```

The last function exists from migration 0101 on, which grants it to every
non-superuser role that can already run `prune_focus_intervals`.

Do not restore blanket UPDATE grants over existing tables. Check inherited and
PUBLIC grants too; PostgreSQL privileges are additive. Startup verifies cleanup
EXECUTE access and names the exact GRANT to run when it is missing. A later
pruning failure is logged independently and does not prevent reminder scanning.

Production boot now rejects membership in any role with `SUPERUSER`, `BYPASSRLS`,
`CREATEROLE` or `REPLICATION`, including indirect and NOINHERIT memberships. It
also rejects direct ownership or owner membership for every RLS-enabled table,
including private schemas. Hosted database consoles may automatically enroll new
logins in provider administration roles, including roles with CREATEROLE. Check
memberships before upgrading, and remove unintended grants before restart; do
not disable the check to accommodate operator drift. See PostgreSQL's
[role membership rules](https://www.postgresql.org/docs/18/role-membership.html).

Verify startup, a recipient's key request, co-member fulfilment and scheduler
expiry through the runtime login. No client format or encrypted-data conversion
is involved; existing web and native client versions remain compatible. On app
rollback, retain the migration, column grants and function ACL. The previous
writers already use only the permitted columns and scheduler function. Restore
the coordinated backup only if required; restoration discards newer changes.

## Better Auth 1.7 upgrade

Before upgrading, check for duplicate provider account keys. Resolve any results
against the provider's verified identities; do not merge different users:

```sql
select provider_id, account_id, count(*) from account
group by provider_id, account_id having count(*) > 1;
```

The `account_provider_unique` migration adds a unique index on
`(provider_id, account_id)` so concurrent link flows cannot create the duplicates
Better Auth 1.7 rejects. It runs this same check first and fails with a message
pointing here, without changing or deleting any row; fix the rows and rerun
`bun run db:migrate`. The index is additive: the 1.6.23 app ignores it, so leave it
in place on application rollback.

Stop app replicas and Zero, then take a coordinated database and attachment backup
with the original authentication secret and encryption keys. Run `bun run db:migrate`
using the migration owner before starting the updated app and then Zero. The
`better_auth_jwks` migration adds nullable `alg` and `crv` text columns to `jwks`;
it preserves existing key rows and needs no account-schema or key conversion.
Keep the runtime login `NOSUPERUSER NOBYPASSRLS`; existing table DML grants cover
the added columns. Verify sign-in and token issuance after the upgrade.

The previous app version using Better Auth 1.6.23 tolerates both added columns
on rollback: it ignores them and continues using the same Ed25519 keys and
encrypted private-key format. Leave the additive migration in place when rolling
back the app. Restore a database backup only with its matching service secrets
and attachment backup; do not replace the original keys. An older database
snapshot also discards newer sessions and other changes.

Existing web, Android and desktop client versions retain their session and native
consent protocols. Reload web clients to load the updated TOTP enrollment caller;
the Google callback stays `/api/auth/callback/google`. Reload web clients after
an app rollback too, so their TOTP caller matches the server's response format.
Retain browser storage until queued edits sync, and verify sign-in again.

## Zero 1.11.6 security upgrade

Upgrade the app and Zero images for security reasons. Zero 1.11.6 fixes
[published security issues](https://github.com/rocicorp/mono/security/advisories).
The Ditero Zero image also backports the
[WebSocket handoff fix](https://github.com/rocicorp/mono/security/advisories/GHSA-hm3m-qmpp-vg84).
A stock 1.11.6 image lacks that fix.

For an upgrade from 1.11.1, stop Zero and the app and take a coordinated
[backup](backup-restore.md#zero-1116-security-upgrade). Keep the same app ID,
shard, publication, slot and replica volume. Run migrations as the migration
owner, start the app, then start Zero. Check that existing data loads and a
new edit reaches PostgreSQL and a second client. The previous app already
returns the authenticated user ID for queries and mutations, including
application errors. Both packaged Zero entry points now enforce this with
`ZERO_AUTH_REQUIRE_SERVER_USER_ID=true`.

Keep the change streamer internal. Publish only Zero's client port (4848 by
default). The single-node server generates its change-streamer secret in
memory at each start. It needs no writable secret file or operator setting.
Zero also records a separate secret in the shard's `publishedSchema` table
to verify schema events. Leave that table intact. Zero reinstalls event
triggers where PostgreSQL permits it. The restricted replication role cannot
create them and needs no new grants. With that role, stop Zero before changing
published columns. On restart the entrypoint checks the replica and requests a
resync when the columns changed. Verify the new columns reached the replica.

For emergency rollback to 1.11.1, stop both services, back up current data and
restore the previous image pair with the same volumes and settings. Verify a
fresh write in both directions. This reopens the security issues. Keep access
restricted until you upgrade again. The all-in-one bundle requires the
coordinated pre-upgrade backup for rollback.

## Zero 1.11 upgrade and rollback

The following procedure covers the earlier move from Zero 1.9 to 1.11.1.
Read the [1.11 release notes](https://zero.rocicorp.dev/docs/release-notes/1.11)
and [1.10 notes](https://zero.rocicorp.dev/docs/release-notes/1.10) before upgrading
from 1.9.

Before replacing any client bundle, bring every browser, Android and desktop
client online and verify its pending edits reach PostgreSQL. The 1.9-to-1.11
client upgrade creates a new local database and does not carry unsent mutations
forward. Keep offline clients on their existing bundle until they reconnect and
sync; preserving browser storage alone cannot transfer those queued edits. Do
not force a reload, clear site data, or uninstall an offline native client.

Native clients carry their bundle: an Android or desktop update installs the new
client immediately, so sync each device before installing it. The web bundle
comes from the app image, so browsers change when the server does.

Zero names each local IndexedDB database after the account, storage scope and
client schema version (`rep:zero-<user>-<key>:7:<schema>`). 1.9 used schema
`51.<hash>` and 1.11 uses `52.<hash>`; the hash also changes whenever a release
changes the synced schema, which creates the same boundary. Zero runs without
mutation recovery, so it never sends edits left in an earlier database, and its
collector deletes an earlier database about five minutes after each start, and
every 12 hours after that, once that database has had no client heartbeat for 48
hours. Pending edits do not prevent this.

On start, the app reads Zero's database registry and any earlier database for
the same account and scope, without writing or creating databases. If an earlier
database still holds unacknowledged edits, it shows a persistent warning asking
the user to close the app, keep its data, and contact the operator. The check
cannot run in browsers without `indexedDB.databases()` and logs that failure.
Recovering those edits requires running the previous client against a server it
can sync with, which means the rollback procedure below on that device's
deployment. There is no in-place transfer. Without that, the edits are lost once
the collector runs.

Stop the app and Zero and take coordinated PostgreSQL, attachment and Zero replica
backups with the original service secrets and encryption keys. Run application
migrations, start the healthy app, and start the 1.11 Zero server before serving
1.11 clients. Keep ingress in maintenance mode until both services are ready;
the app image also serves the new browser bundle. New clients cannot connect to
the old server. Allow startup time for replica migration and replication catch-up before declaring
readiness. Keep the
existing replication slot, app ID, shard and ZERO_APP_PUBLICATIONS configuration.
Healthy 1.9 server replicas have incremental SQLite and upstream shard migrations;
this upgrade does not require deleting the replica or resnapshotting PostgreSQL.
Missing slots, incompatible publications or corrupt replicas can still require a
reset. Monitor startup logs and verify both existing data and a new write sync.
Queries rehydrate once after upgrade and again after rollback; allow for a burst
of requests to the app query endpoint.

Zero 1.11 mutation success results include a `data` field, including `undefined`
for mutators without a return value. Preference saves and the export journal
accept this result shape and still wait for both local and server success before
reporting Saved or clearing pending-write markers.

Keep the restricted runtime and migration role grants described below. CVR and
CDC schema migrations run under Zero's privileged service login. Use a direct
connection, and budget at least five change-database connections plus one per
view-syncer; `ZERO_CHANGE_MAX_CONNS` no longer caps all these connections.

Litestream V5 is now the default backup format. Custom backup configurations need
`ZERO_LITESTREAM_CONFIG_PATH_V5` path and V5 format; retain the legacy
configuration for legacy restores. Backup URLs need a trailing slash. Give each replica its own folder and
retain both formats through the rollback window. Fork commands use `-fork-to-url`;
removed VFS options must be removed from custom configuration. Test a restore
before replacing an established backup workflow.

For rollback, first stop serving 1.11 clients and deploy the previous client
bundle, then stop the cache. Back up current data before changing server versions.
Keep the retained replica together with its upstream shard and slot state. Test
the exact downgrade against a restored copy first; a fresh 1.9 cache is not proof
that an older binary can use a migrated upstream shard. If the retained downgrade
fails, restore the coordinated pre-upgrade backup, or qualify Zero's documented
shard/slot reset against a separate copy before using it. Never delete live
PostgreSQL data or browser queues as a guessed repair. A full backup restoration
needs the matching PostgreSQL,
attachments, replica and secrets, and discards changes made after that snapshot.
Verify sign-in, fresh-client sync and queued-write replay after rollback. Rolling
back the client also has a local-database version boundary, so drain its queue
first. Do not assume an old client can recover unsent 1.11 edits.

## Private server clocks

Migrations move focus timing evidence to `server_private.focus_interval_clock`.
The migration owner owns this schema and table. The runtime needs schema `USAGE`
and table `SELECT`, `INSERT`, `UPDATE`, with owner-scoped RLS; it needs no `DELETE`,
`CREATE`, or ownership. The bounded expiry function deletes expired rows with the
migration owner's privileges. For custom runtime role names, apply after migration:

```sql
grant usage on schema server_private to ditero_runtime;
revoke all on server_private.focus_interval_clock from ditero_runtime;
grant select, insert, update on server_private.focus_interval_clock to ditero_runtime;
```

Do not grant Zero access to this schema or include it in any publication.
`ditero_sync` below publishes only the synced tables in `public`. Before
upgrading, back up the full database, stop Zero, apply migrations and verify role
grants. Deployments upgrading from develop need no cache rebuild: develop never
had these focus tables. Only local caches built from earlier branch rounds that
copied the public clock table need rebuilding; a schema move does not erase those
old cache files. Verify fresh-client sync and absence from `pg_publication_tables`. Preserve PostgreSQL and pending
browser edits. Intermediate builds querying the old public table need a matching
database rollback from backup; the preceding published release ignores the table.

## Zero login and publication

Zero copies every published table into its replica file and any Litestream
backup of it. Migration `0098_zero_sync_publication` therefore creates the
publication `ditero_sync` with exactly the tables and columns in the client's sync
schema. Sessions, accounts, tokens, `user_secret`, `user_key_secret` and
`membership_key` are not in it, and neither are the server-only columns of synced
tables, such as `invite.token`, `notification_channel.config`,
`attachment.upload_token` and `user.email`. The Zero image uses `ditero_sync`
unless `ZERO_APP_PUBLICATIONS` names something else.

| Deployment | Who creates `ditero_zero` | Password |
| --- | --- | --- |
| Bundled Compose | the one-shot `zero-db-role` service, on every start; the app waits for it to succeed | `DITERO_ZERO_DB_PASSWORD` or `DITERO_ZERO_DB_PASSWORD_FILE` |
| CloudNativePG | `managed.roles` and the bootstrap SQL | Secret `ditero-db-zero` |
| All-in-one bundle | PostgreSQL initialization | `ZERO_DATABASE_PASSWORD_FILE` |
| Helm, Kustomize or Compose with external PostgreSQL | you, with the SQL below | in the Zero DSN |

For external PostgreSQL, run this as an administrator connected to the `ditero`
database, before the application migrates:

```sql
create role ditero_zero login password 'replace-me'
  nosuperuser nocreatedb nocreaterole noinherit replication bypassrls;
```

The migration grants a role with this name `CONNECT` and `CREATE` on the
database, `USAGE` on `public`, and `SELECT` on the published columns. If the role
has another name or was created after the migration, grant them as the migration
owner:

```sql
grant connect, create on database ditero to ditero_zero;
grant usage on schema public to ditero_zero;
select format('grant select (%s) on %I.%I to ditero_zero',
    (select string_agg(quote_ident(name), ', ') from unnest(attnames) as name),
    schemaname, tablename)
  from pg_publication_tables where pubname = 'ditero_sync' \gexec
```

Create the shard and grants in the next section before the first Zero start, and
set `DITERO_ZERO_DATABASE_URL` to this login's percent-encoded DSN.

Why Zero 1.11.6 needs each privilege:

- `REPLICATION` creates and reads the logical replication slot.
- `BYPASSRLS` keeps the initial copy complete. Five synced tables have row
  security; without it PostgreSQL silently leaves their rows out. Zero refuses to
  start in that case.
- Database `CREATE` lets Zero create its own schemas (`zero`, `zero_0`,
  `zero_0/cdc`, `zero_0/cvr`) and its metadata publication.
- `SELECT` on the published columns is for the initial copy.

It does not need superuser. PostgreSQL 18 allows only superusers to create event
triggers, so Zero cannot install its schema-change triggers and logs that it runs
in a degraded mode. The entrypoint compares the synced columns with the replica at
each start and rebuilds the replica after a migration changed them. Run
migrations before starting Zero, as every packaged deployment does. Keep
automatic reset enabled (Zero's default); a migration applied under a running
Zero makes it exit with `MissingEventTriggerSupport` and resync on restart.

**The Zero credential is still sensitive.** The login cannot query the
unpublished tables and columns, write application tables or run administrative commands. But
PostgreSQL does not limit `REPLICATION` to a publication: whoever holds the
password can open a slot with another output plugin and decode later changes to
any table, or stream a physical base backup through a database replication
connection. PostgreSQL offers no narrower privilege that still runs Zero. Keep
the credential out of the application and restrict who can reach the port.

Bundled Compose refuses to adopt objects it did not create. `zero-db-role` stops,
changes nothing and names the problem when `ditero_sync` does not come from the
migrations or was changed by hand, when an existing `ditero_zero` is a member of
another role, or when it owns or can use anything beyond Zero's schemas and the
published columns. Remove a table added by hand with
`alter publication ditero_sync drop table ...`.

If you keep Zero's CVRs or change log in another database of the bundled server,
set the same DSN on both Zero services in your Compose override. `zero-db-role`
then grants `ditero_zero` `CONNECT` and `CREATE` there and accepts those grants:

```yaml
services:
  zero-db-role:
    environment: &zero-databases
      ZERO_CHANGE_DB: postgres://ditero_zero:PASSWORD@upstream-db:5432/zero_change
  zero-cache:
    environment: *zero-databases
```

### Changing what Zero syncs

`tests/integration/zero-publication.test.ts` fails when the publication and the
generated Zero schema differ, and prints the expected column list. A published
table needs a primary key, and the list must contain it: PostgreSQL otherwise
rejects every update and delete on that table. Leave a server-only column out of
`drizzle-zero.config.ts` and it stays out of Zero without a publication change.

PostgreSQL cannot edit one column list, so replace the table's entry. To add a
synced column, append this to the migration that creates it, with the complete
list, repeat the grant for the new column, and record the result:

```sql
alter publication ditero_sync drop table public.list;
alter publication ditero_sync add table public.list (id, workspace_id, /* ... */ new_column);
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'ditero_zero') then
    grant select (new_column) on public.list to ditero_zero;
  end if;
end $$;
comment on publication ditero_sync is 'managed by ditero migrations: sha256 ...';
```

- The comment holds a digest of every published table and column. `zero-db-role`
  refuses a publication that does not match it, which is how it notices a change
  made by hand. The test prints the comment it expects; copy it from there after
  any change to a published name, including a renamed table or column.
- A new synced table needs only `add table` and the grant.
- To stop syncing a column, publish the list without it and
  `revoke select (old_column) on public.list from ditero_zero` in the same
  conditional block. Otherwise `zero-db-role` refuses the leftover grant.
- PostgreSQL refuses to drop or retype a published column. Drop the table from the
  publication first, change the column, then add the table again. Never use
  `drop column ... cascade`: it silently removes the whole table from the
  publication. Renaming a column needs only the new comment.

All statements of a release's migrations run in one transaction, so Zero never
sees the table missing. Zero resyncs its replica at the next start.

## Zero login upgrade and rollback

Earlier releases connected Zero as a superuser and published every table in
`public`. Upgrading moves existing installs to the login and publication above.
The new publication makes Zero rebuild its replica once. Browser data and queued
edits stay valid, because the upgrade keeps Zero's client records in place
instead of recreating the shard. Client versions and formats are unchanged.

1. Take the coordinated PostgreSQL, attachment and secret backup.
2. Prepare the role:
   - Bundled Compose: use this release's Compose file and add
     `DITERO_ZERO_DB_PASSWORD` to the existing private environment file. Choose a
     new random value; keep every existing secret. Without it, `zero-db-role`
     stops with a message naming the variable, before changing anything.
   - CloudNativePG: apply the updated manifests. The operator changes the role.
   - All-in-one: nothing to add. The bundle changes the role at the next start.
   - External PostgreSQL: follow [the handoff below](#external-postgresql-handoff)
     instead of steps 3 and 4. Do not keep a superuser or shared administrator
     login such as `postgres` in the Zero DSN.
   - `ZERO_APP_PUBLICATIONS=ditero_public` from an older version of this guide
     stays in effect and still copies every table. Remove the setting, then clean
     up below.
3. Stop the app and Zero, then start the new release. Migrations run first, then
   Zero logs `Zero now replicates only ditero_sync; resyncing`.
4. Verify that a new edit reaches a second browser.

### External PostgreSQL handoff

Use this whether Zero connected as `postgres`, as another administrator or as a
`ditero_zero` superuser. Zero's event triggers and its old publication belong to
that administrator; `ditero_zero` cannot remove them, and Zero does not start until
they are gone.

1. Stop the app and Zero.
2. Create `ditero_zero` with the SQL [above](#zero-login-and-publication) if it
   does not exist.
3. Connect to the `ditero` database with `psql` as the administrator that owns
   Zero's objects, or as a superuser, and run the following. It stops without
   changes if Zero is still connected.

   If you set `ZERO_APP_ID` or `ZERO_SHARD_NUM` on Zero, put those values in the
   two `\set` lines here and in step 5.

   ```sql
   -- Administrator: hand Zero's objects to ditero_zero. Zero must be stopped.
   \set app_id zero
   \set shard_num 0
   \set ON_ERROR_STOP on
   select :'app_id' || '_' || :'shard_num' as shard,
     :'app_id' || '_ddl_start_' || :'shard_num' as ddl_start,
     :'app_id' || '_ddl_end_' || :'shard_num' as ddl_end,
     '_' || :'app_id' || '_public_' || :'shard_num' as every_table \gset
   begin;
   select 'do $$ begin raise exception ''Zero is still connected; stop it first''; end $$'
     from pg_replication_slots
     where active and starts_with(slot_name, :'shard' || '_') limit 1 \gexec
   drop event trigger if exists :"ddl_start";
   drop event trigger if exists :"ddl_end";
   drop publication if exists :"every_table";
   alter role ditero_zero nosuperuser nocreatedb nocreaterole noinherit
     replication bypassrls;
   with zero as (
     select oid, nspname from pg_namespace
     where nspname in (:'app_id', :'shard', :'shard' || '/cdc', :'shard' || '/cvr')
   )
   select format('alter schema %I owner to ditero_zero', nspname) from zero
   union all
   select format('alter %s %I.%I owner to ditero_zero',
       case c.relkind when 'S' then 'sequence' else 'table' end, nspname, relname)
     from pg_class c join zero on zero.oid = c.relnamespace
     where c.relkind in ('r', 'p', 'S') and not exists (
       select 1 from pg_depend d where d.classid = 'pg_class'::regclass
         and d.objid = c.oid and d.deptype in ('a', 'i'))
   union all
   select format('alter routine %s owner to ditero_zero', p.oid::regprocedure)
     from pg_proc p join zero on zero.oid = p.pronamespace
   union all
   select format('alter publication %I owner to ditero_zero', pubname)
     from pg_publication where pubname = '_' || :'app_id' || '_metadata_' || :'shard_num'
   \gexec
   grant usage on schema :"shard" to ditero_runtime, ditero_migrator;
   alter default privileges for role ditero_zero in schema :"shard"
     grant select, insert, update, delete on tables to ditero_runtime, ditero_migrator;
   alter default privileges for role ditero_zero in schema :"shard"
     grant usage, select, update on sequences to ditero_runtime, ditero_migrator;
   commit;
   ```

   If `ZERO_CVR_DB` or `ZERO_CHANGE_DB` names another database, also run the
   `\set` lines, the `\gset` query and the `with zero as ... \gexec` statement
   there, and grant `ditero_zero` `CREATE` on it.
4. Set `DITERO_ZERO_DATABASE_URL`, or the matching Kubernetes Secret values, to the
   `ditero_zero` DSN. Start only the app of the new release and wait until it is
   healthy; its migrations create `ditero_sync` and grant its columns.
5. Before starting Zero, connect with exactly that DSN and check the login. Every
   column must show `t`:

   ```sql
   -- Zero's login: every column must be t.
   \set app_id zero
   \set shard_num 0
   select :'app_id' || '_' || :'shard_num' as shard \gset
   select current_user = 'ditero_zero' and not rolsuper and rolreplication
       and rolbypassrls as role,
     has_database_privilege(current_database(), 'CREATE') as creates_schemas,
     not exists (select 1 from pg_namespace
       where nspname in (:'app_id', :'shard', :'shard' || '/cdc', :'shard' || '/cvr')
         and nspowner <> r.oid) as owns_schemas,
     not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in (:'app_id', :'shard', :'shard' || '/cdc', :'shard' || '/cvr')
         and c.relowner <> r.oid) as owns_tables,
     not exists (select 1 from pg_event_trigger
         where starts_with(evtname, :'app_id' || '_ddl_'))
       and not exists (select 1 from pg_publication
         where pubname = '_' || :'app_id' || '_public_' || :'shard_num')
       as old_objects_gone,
     exists (select 1 from pg_publication where pubname = 'ditero_sync')
       and not exists (select 1 from pg_publication_tables p, unnest(p.attnames) as name
         where p.pubname = 'ditero_sync' and not has_column_privilege(
           format('%I.%I', p.schemaname, p.tablename), name, 'SELECT'))
       as reads_published_columns
   from pg_roles r where rolname = current_user;
   ```
6. Start Zero. It logs `Zero now replicates only ditero_sync; resyncing`. Verify
   that a new edit reaches a second browser.
7. If the previous Zero login was a dedicated superuser with another name, drop it
   or remove its `SUPERUSER` attribute.

### Clean up

If you ran the older recipe in this guide, remove its broad grants as an
administrator once Zero runs on `ditero_sync`:

```sql
drop publication if exists ditero_public;
alter default privileges for role ditero_migrator in schema public
  revoke select on tables from ditero_zero;
revoke select on all tables in schema public from ditero_zero;
select format('grant select (%s) on %I.%I to ditero_zero',
    (select string_agg(quote_ident(name), ', ') from unnest(attnames) as name),
    schemaname, tablename)
  from pg_publication_tables where pubname = 'ditero_sync' \gexec
```

Zero drops the superseded replication slot after it has been unused for five
minutes. Old copies are not rewritten: **replica volume snapshots and Litestream
backups made by an earlier release still contain the sensitive tables and usable
invite tokens.** Delete
them once you no longer need them for rollback, or protect them like a database
dump.

### Roll back

Stop the app and Zero before starting the previous release and its deployment
files. Leave the migration, the role and `DITERO_ZERO_DB_PASSWORD` in place.

- Bundled Compose: the previous release connects Zero as `postgres` unless told
  otherwise. Add both lines to the private environment file, with the password
  percent-encoded:

  ```sh
  DITERO_ZERO_DATABASE_URL=postgres://ditero_zero:PASSWORD@upstream-db:5432/ditero
  ZERO_APP_PUBLICATIONS=ditero_sync
  ```

  Remove both again when you return to this release.
- Helm, Kustomize and external PostgreSQL: keep the `ditero_zero` DSN and set
  `ZERO_APP_PUBLICATIONS=ditero_sync` on Zero.
- CloudNativePG: set `ZERO_APP_PUBLICATIONS=ditero_sync` on Zero. The previous
  manifests make `ditero_zero` a superuser again.
- All-in-one: the previous bundle needs a superuser Zero login and does not accept
  `ZERO_APP_PUBLICATIONS`. Restore the backup from step 1; that discards later
  changes.

Without `ZERO_APP_PUBLICATIONS`, the previous release drops Zero's shard schema,
which rejects queued edits and removes the application's grants on it.

## Zero's shard schema

zero-cache stores per-client sync bookkeeping in a shard schema (`zero_0` by default), owned by `ditero_zero`. Bundled Compose, CloudNativePG and the all-in-one bundle set it up; do it yourself for external PostgreSQL. Both application roles need access to it:

- The runtime role writes each client's `lastMutationID` there inside the mutation's own transaction. Without access, the stack reports every container healthy and then fails **every** mutation with `permission denied for schema zero_0`.
- The migration role needs it only where Zero connects as a superuser: Zero then installs a DDL event trigger that executes as the role issuing the DDL.

Grant both roles before the first boot. Create the schema yourself so the default privileges can be scoped to it, since zero-cache creates its tables later:

```sql
create schema zero_0 authorization ditero_zero;
grant usage on schema zero_0 to ditero_runtime, ditero_migrator;
alter default privileges for role ditero_zero in schema zero_0
  grant select, insert, update, delete on tables to ditero_runtime, ditero_migrator;
alter default privileges for role ditero_zero in schema zero_0
  grant usage, select, update on sequences to ditero_runtime, ditero_migrator;
```

Run these as an administrator. Default privileges apply to objects created by
`ditero_zero`, including its future shard tables; existing tables need equivalent
explicit DML grants. If zero-cache uses a non-default app id, substitute its schema
name here and set `DITERO_ZERO_SHARD_SCHEMA` to match, or the application's boot
check looks at the wrong schema.

The application verifies this at startup in production and refuses to boot if the schema exists but is unreachable. A schema that does not exist yet is accepted: on a first boot the application can win the race against zero-cache creating it.

Set `DITERO_MIGRATION_DATABASE_URL` to the owner DSN and `DITERO_DATABASE_URL` to the runtime DSN. Never point application runtime traffic at the migration or Zero login.

After migration, verify `user_secret` has both row security flags and that the runtime role cannot read it without `SET LOCAL ditero.user_id`.

## Recovering from a database outage

Clients retry temporary API and database failures and replay queued edits when the
stack recovers. Invalid or revoked sessions still require sign-in; permission and
protocol errors are not treated as successful writes.

The bundled Zero 1.11.6 package patch keeps temporary PushFailed and
TransformFailed transport errors, database transaction failures and recognized
cache database-connectivity errors on Zero's reconnect loop. It preserves
authentication refusals and malformed-request failures. Persistent database faults
still need operator repair; retrying does not grant missing privileges.

The durable-close patch blocks new writes immediately, waits for accepted local
commits and forces persistence before closing storage. Network shutdown follows
that preflight on the first successful close attempt; callbacks still cannot
accept reentrant mutations. Failed persistence retains handles for explicit retry
and blocks account navigation. Zero 1.11's paused background persistence does not
bypass that final durability check.

Zero reports local storage failures once per client through `onStorageFailure`:
`cannot-open` and `full` when the database cannot open, after which the client
runs in memory for the session, and `io-error` or `full` after opening, after
which it stops persisting. The package patch also classifies native IndexedDB
quota and transaction DOMExceptions after a successful open. The sync indicator
then shows that changes are not saved on this device and are kept only once they
reach the server, and a notice above the page content repeats that instruction
with a Details button for the indicator's popover. The notice is display only:
it never offers a reload. Storage warnings take precedence over rejection and expired
session messages; none promises device saving in this state. While the client is
offline in that state, new edits are refused rather than accepted into memory.

Accepted edits stay in the running client and continue to sync. Sign-out,
sign-in-again, language changes and account switches are blocked while storage
has failed and the actual local mutation queue remains unacknowledged. The
localized warning gives the queue count and asks the user to keep the app open,
let the server acknowledge the edits, then retry. Reconnection alone is not proof
of acknowledgement. The close barrier also checks failures first discovered
while persisting, before stopping sync. After the queue drains, retirement can
close a memory-only client without requiring its unavailable storage.
Initialization and memory fallback retries wait only for a predecessor client
to close. Closing during a slow initial open still settles. With no accepted
edits it closes;
unacknowledged accepted edits retain the same storage-failure refusal. Pending
queue inspection also settles or rejects if initialization fails. There is
no discard action. Closing a tab or terminating a process can still lose
memory-only edits; free storage, let pending edits sync, then restart.

The earlier-data scan checks at most 20 databases, with a five-second limit per
request and a 30-second overall budget. Findings appear incrementally. Blocked,
unreadable or timed-out data produces an incomplete-check warning; a clean result
is not claimed for data that could not be inspected. Scan connections yield to
version changes and close even if an open finishes after its timeout.

Follow the upgrade and rollback procedure above when moving from 1.9; that client
storage boundary applies even though the retry patch itself does not change data
formats. Verify pending edits reach the server after an outage.

## Bundled secrets and incomplete initialization

Compose `_FILE` inputs must be readable by the receiving container user, with
search permission on every parent directory. Local Compose file secrets are
bind mounts; declaring a secret does not change its host ownership or mode.
Use a dedicated group/ACL or a container-UID-owned private directory, not globally
readable passwords. PostgreSQL's `postgres` UID differs between image variants;
inspect the pinned image's `id postgres`. The application runs as UID 1000.
The AIO bundle has stricter per-role directories; follow its own guide.

`DITERO_MIGRATION_DB_PASSWORD`, `DITERO_RUNTIME_DB_PASSWORD`,
`DITERO_ZERO_DB_PASSWORD` and `POSTGRES_PASSWORD` are raw passwords. The app and Zero entrypoints percent-encode them in generated
DSNs, including `@:/%#?`. Explicit database URLs must already encode credentials.

The bundled initializer validates both app passwords before SQL and creates all
roles/grants in one transaction. PostgreSQL still retains its data directory if
an init script fails, and skips initialization scripts on the next start. Changing
file permissions after that failure does not create the missing roles. The bundled
database healthcheck reports the missing `ditero_migrator`/`ditero_runtime` roles
and blocks dependent services. An app authentication error also names the login;
`28P01` can mean either a missing role or an incorrect password.

Stop app and Zero, fix secret readability, and back up the database volume before
recovery. For a fresh install with no user data, recreate only the failed database
volume and start with the original service secrets. For an existing installation,
restore a known-good backup or have an administrator repair the roles/grants using
the original passwords and correct ownership. Never delete an existing database
as a generic authentication fix, and do not widen runtime privileges or disable RLS.

See [Zero's PostgreSQL guide](https://zero.rocicorp.dev/docs/connecting-to-postgres)
for upstream details; managed providers may impose additional replication limits.

## Startup and retained Zero replicas

Start the application and wait for `/health` before starting Zero. Compose gates
Zero on app health; the AIO bundle additionally waits for its migration service.
The Helm chart waits for the app belonging to the current release revision, and
the Kustomize base waits for the app serving the current image reference.
When migrating manually, stop Zero first and wait for app migrations to finish.

`ZERO_AUTO_RESET=true` handles supported replication/schema-change resets; it is
not a repair guarantee for a replica initialized from a partially migrated schema.
A partial initial-sync replica containing an existing `account` table still exits
255 on repeated starts with auto-reset enabled.
If Zero repeatedly exits with `SQLITE_ERROR: table "account" already exists`, stop
Zero, back up its replica volume, and recreate only that cache volume (the Helm
Zero PVC for Kubernetes). Preserve PostgreSQL, attachments and every service secret.
Start the healthy, migrated app, then Zero, and verify sync from a fresh browser.
PostgreSQL is authoritative; discard no browser-local pending mutations during recovery.
