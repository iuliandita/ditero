# Backup And Restore

## Backup

1. Record the running Ditero and Zero versions and deployment configuration, including
   `DITERO_E2E_ENABLED` (defaults to `false`) and attachment storage settings.
   Quiesce application writes and attachment garbage collection until the database
   and blob snapshots are complete. A blob deleted after the database snapshot
   can otherwise be missing from the restored backup set. Keep maintenance traffic
   isolated; a running process alone does not establish a quiet backup window.
2. Run `pg_dump --format=custom` with a role that can read the entire database.
   For the bundled stack, use its administrator login `postgres`. The app's
   `ditero_migrator` cannot read Zero's CDC/CVR schemas and is not a full backup
   role. For external PostgreSQL, use a superuser or an owner/backup login with explicit
   `USAGE` on all included schemas and `SELECT` on all tables/sequences (including
   Zero's internal schemas). In either case, the role must bypass row security for
   a complete dump, including tables with forced row security. Schema ownership
   alone does not bypass `FORCE ROW LEVEL SECURITY`. Keep this access separate
   from the application runtime login.
3. After the database dump finishes, snapshot the attachment filesystem volume or S3 bucket. Never
   take the blob snapshot first: a restored database row must not point at a blob that was absent
   from the snapshot. See [Attachment Storage](attachment-storage.md).
4. Back up the Zero replica volume only as an optimization; PostgreSQL remains authoritative.
5. Back up field-encryption keys separately from the database. E2E private-key and workspace-key
   envelopes are in PostgreSQL, but users still need an encryption passphrase, recovery code, or
   remembered browser to open them.
6. Encrypt the backup set, record checksums and a shared backup-set identifier, and test restoration
   on an isolated instance.

For bundled Compose, record the deployed `DITERO_IMAGE_TAG` with the backup so the
matching release can be selected during recovery. Choose a new output filename and
run from the repository root:

```sh
(
set -eC
umask 077
docker compose --env-file deploy/docker/.env \
  -f deploy/docker/docker-compose.yml --profile bundled \
  exec -T upstream-db pg_dump -U postgres -d ditero --format=custom > ditero.dump
)
```

Check the exit status, encrypt the dump and keep service secrets/role definitions
separately. `pg_dump` does not back up cluster logins or replication slots.

## Restore

1. Stop the app and Zero.
2. Prepare a compatible PostgreSQL 15+ server with `wal_level=logical`. Recreate
   separate migration, runtime and Zero logins with the original passwords before
   restoring objects owned by them; grant runtime access without owner or
   `BYPASSRLS` membership. A fresh bundled `upstream-db` initializes the migration
   and runtime roles from the original deployment secrets. Create the bundled Zero
   role with `docker compose ... --profile bundled run --rm zero-db-role`, using the
   same options as below, before restoring a dump that contains it.
3. Restore the dump using the administrator/restore role, preserving ownership,
   grants and row security. On the isolated bundled target, with app and Zero
   stopped, run:

   ```sh
   docker compose --env-file deploy/docker/.env \
     -f deploy/docker/docker-compose.yml --profile bundled \
     exec -T upstream-db sh -euc '
       shard=${DITERO_ZERO_SHARD_SCHEMA:-zero_0}
       app=${shard%_*} num=${shard##*_}
       umask 077
       dir=$(mktemp -d)
       trap "rm -rf \"$dir\"" EXIT
       cat > "$dir/dump"
       pg_restore --list "$dir/dump" > "$dir/all"
       grep -vE "(EVENT TRIGGER|PUBLICATION).* (${app}_ddl_(start|end)|_${app}_public)_$num " \
         "$dir/all" > "$dir/list"
       psql -X -U postgres -d ditero -v ON_ERROR_STOP=1 \
         -c "drop event trigger if exists ${app}_ddl_start_$num" \
         -c "drop event trigger if exists ${app}_ddl_end_$num" \
         -c "drop publication if exists _${app}_public_$num, ditero_sync"
       pg_restore -U postgres -d ditero --clean --if-exists --exit-on-error \
         --use-list="$dir/list" "$dir/dump"
     ' < ditero.dump
   ```

   A dump from before the [Zero login change](#zero-login-and-publication-upgrade)
   contains Zero's event triggers and its publication of every table. Only a
   superuser can own those, so restoring them for `ditero_zero` fails, and this
   release does not use them. The list leaves them out and keeps Zero's schemas,
   including the client records that queued edits need. Dumps from this release
   contain neither, so the same command works for both. It first drops the same
   objects from the target, so it can also be repeated after a failed attempt. It
   needs free space for one more copy of the dump inside the container.
4. Restore the matching attachment snapshot before accepting traffic. Extra unreferenced blobs
   from a newer snapshot are harmless; a database row whose blob is missing is not recoverable.
5. Restore the original deployment configuration, current and fallback field-encryption keys,
   and service secrets. Preserve `DITERO_E2E_ENABLED=true` if attachments were enabled:
   `/api/e2e/*` and `/api/attachments/*` return `404` while disabled. Keep the restored
   account/workspace key envelopes and ciphertext; do not generate replacement keys or
   reenroll accounts to work around missing configuration.
6. Back up and remove only the target's old Zero replica cache.
7. Start Ditero, let migrations finish, and wait for app health before starting
   Zero so it rebuilds from PostgreSQL. Verify health, login, TOTP, JWT issuance, RLS isolation, sync,
   one encrypted integration credential, and one attachment download and decryption.

During an upgrade, startup probes an enabled filesystem attachment directory by creating and
removing a private file. Restore its ownership and write permissions before
starting; a missing directory, `EACCES` or `EROFS` stops startup. No attachment
format migration is required, and older clients remain compatible. Keep the
original `BETTER_AUTH_SECRET` with each backup: startup also checks the stored
JWKS private key. Changing that secret requires [key rotation](key-rotation.md#authentication-secret-rotation),
not a replacement value during restore. A rollback of an authentication-secret
rotation requires reversing the rotation or restoring matching database and
secret backups together.

Never test a restore by pointing it at the production Zero replica or notification channels.
Read [E2E Key Loss](e2e-key-loss.md) before treating a successful infrastructure restore as proof
that encrypted files remain decryptable.

## Attachment transfer upgrade

Migration `0093_attachment_upload_token` adds a nullable server-only transfer token.
Before upgrade, stop application and Zero writers and take the coordinated database
and attachment backup above. Apply migrations with the migration role before starting
the updated app and Zero. Existing attachment rows need no backfill; ciphertext and
key envelopes retain their formats. Current web and native client versions remain
compatible without a client update.

Uploads now claim an exclusive token and a fresh opaque storage key before streaming.
A restart interrupts unfinished transfers; their reservations expire and the normal
sweep removes their tracked objects. Include tokens and opaque keys in database backups,
and preserve matching blob snapshots. For application rollback, stop writers and retain
the additive column, which the preceding server ignores. Let unfinished reservations
expire before accepting new uploads on the older server. Restore a complete matching
backup set if a database rollback is required; it discards subsequent writes.

The server update that changes the lock order for attachment writes uses the
same transfer rows and blobs. Keep the existing coordinated backup procedure.
This fix works with existing clients and requires no migration, attachment
rewrite or additional rollback step.

Garbage collection retries failed personal workspace removals separately from
blob deletion. It leaves workspaces with remaining members in place.

## Habit completion attribution upgrade

Migration `0091_habit_completed_by` adds a nullable user reference to each habit
log. Before upgrade, back up PostgreSQL with the recovery set above and stop app
and Zero writers. Run migrations with the migration role, then start the updated
app and Zero. Existing logs keep a null actor; new completions record the caller.
Removing a member preserves history. Account deletion explicitly clears the actor
in its transaction while retaining the anonymized user row and completed occurrence.
Reload web clients and update native clients to display attribution. The shared
rule stays one completion per habit per day across client versions. For rollback,
retain the additive column, index and foreign key: the preceding app ignores them.
Before upgrading again, stop app and Zero writers and run
`UPDATE habit_log SET completed_by = NULL;` to clear attribution the older app may
have left stale during skips and repeat completions. This also clears attribution
from before the rollback; completion status and times remain intact.
Restoring a pre-upgrade backup loses completions made after that backup.
Portable habit-log exports omit instance-local actor IDs; the `habit_set` completion
events already carry portable actor attribution.

## Kubernetes logical backup and restore

The same logical path applies to Helm, bare Kustomize and CloudNativePG. Record
an explicit context and namespace for every command. Provision a fresh namespace,
original role passwords and service secrets, verified database connections, and
empty application/Zero claims for the target. Use an administrator connection
inside the database pod or an approved backup client; the application runtime
connection cannot produce a complete backup.

For a database pod with local administrator access, use the following pattern,
substituting the recorded context, namespace and database pod:

```sh
(
set -eC
umask 077
kubectl --context CONTEXT --namespace SOURCE exec DATABASE_POD -- \
  pg_dump -U postgres -d ditero --format=custom > database.dump
)
```

For CloudNativePG, this uses the database pod's local Unix socket; it does not
require enabling remote access for the reserved `postgres` login. The operator
and managed role passwords must reconcile before restoring. A logical dump does
not contain cluster logins, replication slots, operator configuration or Secrets.
A maintained backup plugin is required for continuous WAL archival/PITR; it is
not required for this logical backup path.

After the dump, snapshot the attachment claim. For a quiet qualification stack,
stop Zero first and block user writes for the entire database/blob backup window.
The running app can supply the archive through `kubectl exec` and `tar`; an
operator may instead use its CSI snapshot mechanism. Retain and encrypt the
matching configuration and original secrets separately. Decrypt the recovery
archive and verify every recorded checksum before restoring.

On the fresh target, keep app and Zero replicas at zero while restoring. The list
leaves out obsolete Zero objects, as in [step 3 above](#restore). `WORKDIR` is a
writable directory in the pod with space for the dump, such as
`/var/lib/postgresql/data` on CloudNativePG. If you set `DITERO_ZERO_SHARD_SCHEMA`
on the app, use the same value for `shard`:

```sh
kubectl --context CONTEXT --namespace TARGET exec -i DATABASE_POD -- sh -euc '
  shard=zero_0
  app=${shard%_*} num=${shard##*_}
  umask 077
  dir=$(mktemp -d WORKDIR/restore.XXXXXX)
  trap "rm -rf \"$dir\"" EXIT
  cat > "$dir/dump"
  pg_restore --list "$dir/dump" > "$dir/all"
  grep -vE "(EVENT TRIGGER|PUBLICATION).* (${app}_ddl_(start|end)|_${app}_public)_$num " \
    "$dir/all" > "$dir/list"
  psql -X -U postgres -d ditero -v ON_ERROR_STOP=1 \
    -c "drop event trigger if exists ${app}_ddl_start_$num" \
    -c "drop event trigger if exists ${app}_ddl_end_$num" \
    -c "drop publication if exists _${app}_public_$num, ditero_sync"
  pg_restore -U postgres -d ditero --clean --if-exists --exit-on-error \
    --use-list="$dir/list" "$dir/dump"
' < database.dump
```

Restore the attachment archive into the app claim using a temporary pod with
the app's UID/GID 1000, `fsGroup: 1000`, and explicit resource requests/limits.
Wait for that writer to exit before starting the app. Keep the Zero claim empty.
Start only the app, wait for migrations and `/health`, then start Zero. Both the
Helm chart and the Kustomize base gate Zero on the current app's health through
an init container, so scaling both Deployments up together is safe; Helm uses the
release revision and Kustomize the app image reference.

Before replacing or removing a failed pod, capture its current and previous
logs, events and description. From a source checkout, the bounded read-only
collector saves private files and records truncation, timeouts and command errors:

```sh
node tests/container/kubernetes-diagnostics.mjs CONTEXT NAMESPACE NEW_PRIVATE_DIRECTORY
```

A missing previous log is recorded as an error; it does not prove that the
container never failed. Keep the first failing capture and inspect `capture.json`
before cleanup. Readiness alone is insufficient: sign in as the original user,
unlock the retained keys, decrypt the original attachment, and confirm a mutation
reaches PostgreSQL and a fresh sync client. Retain the source until these checks
pass. An image rollback does not reverse migrations; restore a matching backup
set into an isolated target when database rollback is required. Existing clients
keep the same data and attachment formats.

## Workspace Leave Upgrade

Run the membership-leave cleanup migration before deploying the application that offers
Leave workspace. It adds restricted notification-cleanup policies and triggers so every
member role can leave; existing rows, attachment ciphertext and key envelopes are unchanged.
Keep the usual coordinated database and attachment backup before migrating. Older client versions
continue to work, but only updated clients offer Leave workspace. Application rollback
can retain this additive migration; do not restore an older database over newer membership
changes. Leaving and owner removal both require remaining members to rotate file keys.

## Zero Login And Publication Upgrade

Migration 0098 adds the `ditero_sync` publication and grants; it rewrites no rows.
Take the usual coordinated backup before upgrading, because the all-in-one bundle
can roll back only by restoring it. Other deployments roll back with the settings
in the [full procedure](database-roles.md#roll-back). Existing clients keep their
data, format and queued edits. Zero replica snapshots and Litestream backups made
before this upgrade still contain session, account and key tables and usable invite
tokens: delete them when you no longer need them, or protect them like a database
dump. Restoring an older database dump needs the filtered command in
[Restore](#restore). External PostgreSQL needs the
[handoff](database-roles.md#external-postgresql-handoff) before Zero starts.

## Key-Grant Notice Upgrade

Take the usual coordinated backup, then apply migration 0099 with the migration
role before starting the updated app. It adds the server-only `key_grant_notice`
table and the `native_push_targets` function, and queues a notice for key requests
that are still waiting. Dumps include the table. It is not synced, so Zero does not
resync and client versions stay compatible without an update. For an application
rollback keep the migration in place: an older app ignores the table. See
[the upgrade notes](../notifications.md#upgrading-queued-key-grant-notices).

## Task Karma Upgrade

Take the usual coordinated backup, then apply migration 0100 with the migration
role before starting the updated app and Zero. It adds a nullable server-side
task link to Karma awards. The Zero publication, client schema, and grants stay
the same.
Existing database backups still restore through the normal migration sequence.

Existing awards keep their points because they cannot be matched reliably to a
task. New awards for a task's current done state are removed when a member
reopens it. This also takes the completion out of the recipient's daily and
weekly goal counts. Client mutation names and arguments are unchanged, so queued
edits remain in the existing client store. Karma and goal totals update when
the server confirms a reopen.

Habit history still accepts older dates. Dates more than 30 days before the
server's current UTC day earn no Karma. Undoing a scored habit occurrence
reverses the recorded points for the member who earned them, when known.

For an application rollback, leave this additive migration in place and follow
the [Zero rollback procedure](database-roles.md#roll-back) for the deployment.
Awards made by the earlier app have no task link.
If an earlier app reopens a task during rollback, its old award keeps its points
when a later completion in the updated app replaces the link.
If another member completes that task in the earlier app, reopening it in the
updated app takes the linked points from the first member.

## Refused Edits Upgrade

Take the usual coordinated backup, then apply migration 0101 with the migration role
before starting the updated app. It adds the server-only `refused_edit` table and the
`prune_refused_edits` function, and grants the function to every role that can already
run `prune_focus_intervals`. Startup fails with the exact `GRANT` if the runtime role
lacks it; see [the role guide](database-roles.md#runtime-role-and-key-grant-upgrade).
The Zero publication and the client schema stay the same, so Zero does not resync and
queued offline edits are still sent. An older client works unchanged but does not show
the list.

Dumps include the text of refused edits for up to 30 days, and a restore brings back
rows that were dismissed after the backup. The hourly job removes those that have
expired in the meantime.

Refused dashboard, workspace and list-template edits can also keep names and
template task text. They use the same storage limits and expiration as other
refused edits. Existing rows remain readable.

For an application rollback keep the migration in place. An earlier app ignores the
table: it records no refused edits and does not remove expired rows. Account deletion in
an earlier app leaves the rows of that account behind. The updated app removes them once
they are 30 days old. To remove everything during a longer rollback, run
`truncate public.refused_edit;` as the migration role.

## Focus Interval Start Upgrade

Run all focus-interval migrations before deploying the updated application.
`focus_interval_start` is an IDs-only acknowledgement table;
`server_private.focus_interval_clock`
holds server timestamps outside Zero publications and has no client schema or named query. Only
the owner's acknowledgement IDs sync read-only. The second migration invalidates
older, potentially overlapping starts; it does not rewrite recorded sessions.
Reload clients after upgrading and start a fresh interval. Keep the usual
coordinated database and attachment backup before migrating. Attachment ciphertext
and key envelopes are unchanged.

Each new online start closes that account's preceding timing span. A completion
needs the full duration plus pauses within its exclusive span, without a latency
allowance. Evidence expires after 14 days. The scheduler deletes at most 500
expired clock/acknowledgement pairs per leader tick, including dormant accounts;
large backlogs drain over multiple ticks, so expiry is not an exact deletion time.
The fixed-bound expiry function runs with the migration owner's privileges and
can delete only expired evidence; runtime callers cannot choose owners or cutoffs.

Restore both tables together, including the private schema and its grants.
Follow the [database role upgrade procedure](database-roles.md#private-server-clocks)
to preserve existing caches when upgrading from develop, which never had these
focus tables. Only local caches built from earlier branch rounds that copied the
public clock table need rebuilding. A browser's saved `serverStarted` flag does not
establish that the restored database still has the start. Clients reconcile it
against synced IDs; the server rejects a pending server-proof completion if its
clock row is missing, expired, or superseded before enough time elapsed. It never
converts that completion into an offline fallback. A genuinely offline completion
records explicit monotonic proof from its observing page. Existing queued
completions without that marker require server evidence; they may be rejected
after an upgrade or restore. An unqualified observer leaves the shared interval
unresolved for a fully observing tab or delayed sync, bounded by the acceptance
window per observed interval; a notice appears after ten seconds. Expiry never
authorizes an observer without proof to discard another tab's opportunity. Stop
can discard that interval. Auto-cycle waits for completion replay to settle before
starting its next phase, including server-clock early retries.

Rollback to the preceding published release can retain these tables: that release
ignores them. Rolling back to an intermediate focus implementation that expects
`started_at` in `focus_interval_start` requires a matching schema rollback from a
coordinated backup, and loses newer records. Do not restore an older database over
newer focus sessions merely to roll back the application. Older released clients
without interval IDs keep their legacy logging behavior; interval-ID clients must
upgrade to send the explicit proof marker for offline completion. Personal focus
records from legacy/offline clients are not tamper-proof time tracking.

Transfer leases carry a five-minute expiry inside the existing nullable upload token; no
additional migration is needed. Ordinary storage errors leave transfers retryable, and identical
thumbnail retries preserve the recorded object. After a completion error the server releases the
lease when the database is reachable; otherwise retry after its lease expires. A preceding
server treats the timestamped token as an opaque token, so drain unfinished transfers before
rollback as described above. Storage inventory reconciliation must account for streams that
finish after GC removes their row; see the attachment-storage runbook before removing orphans.

## Browser account binding

After this client upgrade, reload browser tabs. Token refresh refuses a different
account and asks for sign-in again without deleting pending offline edits. Native
clients retain their opaque host handles. Backup and rollback procedures are
unchanged: no persisted format or database migration is introduced. Rollback
removes the additional browser subject and avatar URL checks.

Signing out also deletes the account's synced copy from that browser, as
described in [the security guide](../security.md). The next sign-in loads it
again from the server. Before restoring an older database backup, let clients
finish syncing: edits that only the browser holds are not part of any server
backup. A rollback of the web client needs no data change; earlier versions
leave the copy in place at sign-out.

## Attachment accounting and grant retries

Upgrade web and native server routes together after backing up the coordinated database, blobs
and original key material. Apply `0094_attachment_gc_retry` after landed migrations 0092 and
0094 before starting the app; it adds nullable `attachment.gc_retry_at` timestamps without
changing ciphertext or key formats. Keep the existing transfer token column and role guards.
Retained soft-deleted files continue to consume workspace quota until GC removes them; migration
reservations and replacements use the configured quota. Quota refusals identify retained bytes
and the latest restore window, and updated clients explain pending cleanup. Failed GC rows back
off for five minutes and sweeps report deletion, failure and deferred counts. A rejected grant
removes only the recipient's wrap for that request's version, allowing a fresh request.

Existing web and native clients remain compatible; reload browser clients to see the detailed
quota messages and uploader deletion menu. Application rollback can retain the additive nullable
GC column. Rolling back the server restores the preceding quota and deletion rules and can leave
rejected grants blocking retries again.
Rollback does not restore a discarded wrap; use a fresh key request or a coordinated
database-plus-blob backup when restoring earlier state, accepting loss of later writes.

## Membership cleanup policy upgrade

After the landed 0092 role boundaries, 0093 upload tokens and 0094 GC retry column,
migration 0095 adds read and revoke policies for workspace administrators during
membership cleanup, bound to the transaction-local departing user. Migration 0096
permanently revokes existing webhooks whose users
have no membership in the hook workspace. Existing webhook bindings remain
immutable; credential formats do not change.

Upgrade: back up PostgreSQL, stop app and Zero writers, and apply migrations with
the migration role before starting the updated server. Keep schema ownership and
runtime grants as described in [database roles](database-roles.md).

Backup: include webhook revocation times and notification state in the coordinated
database backup. No additional secrets or export steps are needed.

Rollback: retain the policies and backfilled revocations when running the preceding
server. Previous server versions do not perform this membership cleanup. Restoring an earlier
backup also restores its earlier notification and webhook state; review pending
work and revoke departed members' webhooks before accepting traffic.

Client versions: existing browser and native clients can use the updated server.
Guardians must remove their managed accounts from a workspace before departing.

## Notification channel safeguards upgrade

Before upgrade, keep the coordinated PostgreSQL backup, original encryption keys,
and channel credentials. Apply migration `0097` with the migration role before
starting the updated server, and deploy its web UI at the same time. Reload
browser clients and native web views so they recognize the new email health codes.
Apply it after the landed role, attachment and membership migrations 0092 through
0096; do not renumber or replace their SQL, snapshots or journal entries. The
migration adds enum values; it does not rewrite encrypted credentials.

Startup counts enabled unconfirmed email channels and legacy unbound channel rows.
Users must confirm email through Send test. Previously queued unconfirmed mail is
discarded; budget-limited mail waits without consuming attempts. Run the verified
channel backfill before retiring any old encryption key or format.

For rollback, retain the additive enum values and clear the new email health codes
before starting an older UI, using the statement in
[Notifications](../notifications.md#upgrading-channel-delivery-safeguards).
Older applications pass v2 channel ciphertext through as plaintext credentials.
Restore matching application/database backups with their original keys, or re-save
affected channels with their original plaintext credentials after downgrade and
verify delivery. Restoring a pre-upgrade backup discards later changes.

## Zero 1.11.6 security upgrade

Upgrade for security reasons. Follow the [role and startup
instructions](database-roles.md#zero-1116-security-upgrade). Back up PostgreSQL,
attachments, the Zero replica and the original service secrets together.
The new per-shard secret is part of PostgreSQL. The Litestream V5 update
keeps the existing backup format. Keep the pre-upgrade backup through the
rollback window and test a restore before relying on it.

Moving from 1.11.1 to 1.11.6 alone keeps the same IndexedDB name, format 7,
schema `52.207rz3yl5lrz0` and wire protocol 53. Web, Android and desktop
clients can reopen their existing queue after either upgrade or rollback.
Keep device storage intact and verify queued edits sync. A separate change
to the synced schema can still leave edits in an earlier database.

Roll back the app and Zero images together. Keep the existing volumes for
this patch rollback. For the all-in-one bundle, restore the coordinated
pre-upgrade backup instead. Restoring a snapshot loses later writes.

## Browser offline encryption keys

After an upgrade, an online key refresh saves encrypted copies of the user's
identity and workspace-key wraps for offline unlock. The coordinated server
backup already includes those records. Restoring it still requires a usable
passphrase, recovery code, or remembered browser. New browser remembered-key
records also carry a public account ID so a delayed cleanup for an earlier
account leaves the current account's key alone. Existing records still open
with their original account and device. Android and desktop keep their
existing key storage.

Browser key errors and a failed sign-out leave saved keys available for the
next verified session. A missing session or a 401 from a key endpoint
disables offline unlock until the browser verifies the session or identity.
A valid workspace-key list replaces the saved workspace wraps, including an
empty list. A confirmed sign-out, account deletion,
account switch, or **Forget this device** clears the local keys. A valid
response with a new identity public key discards the old wraps and remembered
key. A new passphrase wrap for the same identity keeps the remembered key.

An older web client ignores these saved wraps during rollback. To remove the
wraps before rolling back, use **Forget this device** under Encrypted files.
See [Client storage and active-origin risk](../security.md#client-storage-and-active-origin-risk).

## Unsent offline edits on user devices

Edits made offline live only on the device until it reconnects. No server backup
contains them, so ask people to open Ditero online before a planned upgrade.

After an upgrade, a device that still holds unsent edits sends them the next
time Ditero opens online, as long as the synced schema is unchanged; edits left
in several places go out over several starts. Upgrade the app and Zero images
together: an older Zero image does not retry such an edit after a server error
until the page reconnects. An edit the new server no
longer accepts is refused, not applied; its author can read and copy the text in a
browser for 30 days (see [Refused Edits](../security.md#refused-edits)). If the schema changed, the edits stay in
the browser's previous local database and Ditero shows a notice; this version
cannot send them. The database is kept until they are sent or the site data is
cleared, so do not clear it while people still need those edits.

Restoring an older server backup resets sync on devices that are ahead of it.
They load the restored data and show the same notice if they held unsent edits;
those edits stay on the device but are not sent.

If the browser's local database is damaged, Ditero keeps it, starts a fresh one
and loads the data from the server again. Unsent edits in the damaged copy are
not sent, except by a tab that already had it open. The same notice appears,
says when some of them cannot be read, and offers to delete the copy. It can
also report edits that such a tab sends later. A copy is deleted without asking
only if its list of edits can be read, all of them reached the server and no tab
has used it for two days. If Ditero cannot read when it was last used, the two
days start when the damage was found. After three damaged databases within an
hour Ditero stops creating new ones. The damaged copies stay, but new edits are
kept only once they reach the server. It tries again at a later start, when an
hour has passed or a copy was deleted.

If Ditero cannot open the local database or set a damaged one aside, it also runs
without one. The notice then says if unsent edits are in it, and the next start
tries again.

If the damage only shows while Ditero runs, later edits can no longer be saved on
the device. Ditero then says "Not saved on this device" and keeps them only once
they reach the server. It says so at the next edit, or earlier if its regular
background work finds the damage first. The next start sets the damaged database
aside.

The browser also stores a list of its Ditero databases. If that list is damaged,
Ditero runs without a local database at every start, shows "Local data is
damaged" and leaves all databases untouched, because it cannot tell which ones
hold unsent edits. Sign-out then says that some data is still on the device.
Clear the site or app data to fix this; that also deletes unsent edits.
Only a list that does not exist yet counts as new; one that is stored without a
value counts as damaged.

Clients up to 0.1.0-beta.5 did not do this: any upgrade that added, removed or
renamed an action left unsent edits behind without a notice, and a local database
unused for two days was deleted even if it held some.

After an upgrade or restore, an initial sync can briefly stall while a device
processes incoming changes. Updated clients automatically retry after the Zero
cache reports a WebSocket send timeout. An older client can require reopening
the page or app after that error. Upgrading or rolling back this retry behavior
uses the same backup set and local sync data.

Open **View unsynced edits** from the notice to read the edits that Ditero can
recover for this account on this server. Compare them with what is on the
server before entering anything again. The server may have applied an edit
even if this device never received confirmation. You can copy individual
fields, use **Refresh** to read the local data again, or download a versioned
JSON file. Android and desktop open the system save dialog. The file contains
plain text and can include private task names, notes and comments. Keep it
private.

Private workspaces are not available yet. Edits in one stay sealed in the
browser's database. The viewer opens their text only after you unlock your
encryption, and only to copy it. They are never part of the JSON file, and the
viewer says so when it leaves some out.

After a rollback to a server without private workspaces, updated browsers that
may still hold private edits stop syncing that account and say so, because the
server would refuse the edits and the browser would drop them. Roll forward to a
release that supports private workspaces; the edits then sync. Accounts that
never made a private edit in that browser keep syncing, once tabs opened before
the rollback are closed or reloaded. Upgrades and backups need no extra step.

The viewer leaves the local data untouched and sends no edits. It shows
unsupported edits without their arguments and reports when the list is
incomplete, for example if a commit is missing or there is too much data to
check. The download is for reference while you re-enter missing edits by hand.
The viewer requires no database migration or change to the server backup.

If some local data cannot be read, the viewer still shows the edits it could
check. When a database exceeds its recovery limit, it keeps the newest edits
it can check in each group and lists them in their original order. A change
without text still appears in the list. Its action name is in the JSON file.

The groups with pending edits share each database's recovery limit evenly. An
edit that exceeds its group's remaining budget can be skipped while smaller
edits are recovered. The list and the JSON download contain up to 2,000 edits
across all databases and report when recovery is incomplete.

Updated clients can check whether the device stored an edit before they try it
again, so that it is not sent twice. No released feature uses this yet. The check
lives in memory only: upgrade and rollback need no migration, backup change or
sync reset, and edits already queued stay as they are.

Updated clients write an edit to the browser's database right after it is made
instead of when the browser is idle. The database format is the same: upgrade,
backup and rollback need no extra step, and older clients keep reading it.

If that database never opens, updated clients no longer wait for it forever when
the user leaves. With nothing unsaved, leaving finishes by itself after about ten
seconds. Otherwise they show how many edits are unsaved, and only the user can
discard them. Edits in other databases and on the server are not affected.

## Private Workspace ID Reservation

Take the usual coordinated backup and apply migration 0102 with the migration
role before starting the updated app. It reserves the `dpriv1-` prefix for
future private workspaces and their content. The migration scans the existing
IDs before installing the checks, and it stops and names the table if an ID
uses the prefix. It does not rewrite rows or add a new backup or restore
requirement.

The migration can stop in two ways. Both leave the database unchanged:

- `canceling statement due to lock timeout` (`55P03`): another session held one of
  the tables for more than five seconds. Stop the old app, Zero and long-running
  queries or dumps, then run it again.
- It names a table that already uses the prefix. Ditero's own clients create UUIDs,
  so such a row comes from a custom client. Find it with the query below, using the
  table from the message. Start the previous release, delete the item there, and
  upgrade again. If the table has no `id` match, the row points to an item with
  the prefix in another table; delete that item.

  ```sql
  select * from task where id like 'dpriv1-%';
  ```

The Zero publication, client schema, and queued edit format are unchanged.
Existing clients continue to sync ordinary edits. This release cannot create
private workspaces. Keep migration 0102 in place during an app rollback.

The server also excludes the reserved namespace from the public API, calendar,
webhooks, JSON exports and attachment archives. Imports, invitations and legacy
attachment transfers require standard workspaces. Follow the existing upgrade,
backup, rollback and client procedures when deploying these server guards.

After rollback from a release that supports private workspaces, update Ditero
again to delete an account associated with a private workspace or replace an
identity that holds its keys. Both operations return a conflict on this version
and preserve the existing account and keys.

### Private workspace row checks (migration 0103)

Apply migration 0103 with the migration role. It replaces seven ID checks to
allow the sealed row format for future private workspaces. If it stops with
`canceling statement due to lock timeout` (`55P03`), the database is unchanged:
stop the old app, Zero and long-running queries or dumps, then run it again. The
usual coordinated backup still applies, and the Zero schema and client queues
stay compatible. No released feature creates private rows yet.

While the database has no private rows, keep migration 0103 in place and use
the existing application rollback procedure. Once private rows exist, roll
forward with a release that supports them and disable new private workspace
creation while recovering. Keep private edits queued on their devices until
the compatible server is back. An older release cannot process those edits.

### Task and list indexes (migration 0104)

Apply migration 0104 with the migration role. It adds an index on `task.list_id`
and one on `list.workspace_id`, so syncing one person's tasks no longer reads
every task on the server. Edits to tasks and lists wait while PostgreSQL builds
the indexes. Zero adds them to its replica without a resync. No data, client or
backup format changes. Keep the indexes in place during an app rollback; an
older release works with them.
