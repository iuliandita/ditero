# Native data format

The legacy version 1 format, still the API default, identifies itself with `format: "ditero"` and
`schemaVersion: 1`. It records `exportedAt`, `sourceUserId`, explicit `boundaries`,
and named collections under `data`. The row fields are defined in
`src/domain/portability/v1.ts`. IDs belong to the source; they do not grant access
to records on another instance.

Format validation and graph validation are separate steps. Neither writes data,
creates accounts, or changes memberships. Passing these checks does not mean an
import is authorized or that attachment files can be restored.

## Required relationships

Each collection must have unique primary IDs. Workspace, list, task, label,
assignment, comment, and habit-log relationships must reference the corresponding
exported records. Folder/list and task/label relationships must stay within their
workspace. Task parents must belong to the same list, with at most one level of
subtasks and no cycles.

People referenced by relational author and owner fields must appear in
`principals`. Historical authors do not have to remain workspace members.
Active assignments require membership in the task's source workspace.
Personal views, dashboards, preferences, focus records, and Karma records belong
to `sourceUserId`. Source roles remain descriptive metadata.

## Optional references

Saved filters, dashboard panels, workspace selections, home and pinned views, and
nested escalation preferences can reference deleted or inaccessible records.
These produce warnings for the import plan to resolve explicitly. They must never
trigger an unrestricted lookup of people or content on the destination instance.

An attachment reference without its parent produces a warning. A reference to an
included parent in another workspace is invalid. JSON attachment references do
not include the file contents or decryption keys.

Validation reports use codes and structural paths, without copying task titles,
comments, or other source content into error messages. Input bytes, row counts,
and nesting are bounded before validating recursive structures. The parser accepts
at most 32 MiB, 50,000 rows, 50,000 entries in any nested array, two million values,
and 32 levels of nesting, which is checked in the byte scan before `JSON.parse`. A graph report retains at most 1,000 findings, including
a terminal limit error; exceeding the report limit fails validation, so a truncated
report cannot authorize an incomplete import plan.

Native JSON restore preserves historical text, including titles, notes, and
comments longer than the interactive write limits. The archive limits above
apply during restore. New writes validate the fields they submit, so a change
to another field can leave the original text intact.

## Version 2 history archive

An explicit `GET /api/portability/export?version=2` returns `schemaVersion: 2`.
Its types are defined in `src/domain/portability/v2.ts`; its parser and graph validator
remain separate. Settings accepts version 1 and version 2 native files. New version 2
dry runs use planner version 5 and can apply supported ordinary content and historical
comments, task and list templates, and recorded completion events after confirmation.
Settings downloads version 2; the API without a version selector remains version 1.
Existing saved plans retain their format and planner versions.

Version 2 adds `sourceNamespace`, a stable installation UUID. Comments, templates,
and completion events carry `sourceRef` with `namespace`, a canonical collection name,
and `id`. Source IDs can be empty; empty and absent references are different. Source
reference tuples must be unique within their parent task for comments and events, or
within their workspace for templates, comparing UUID namespaces without regard to letter
case. Copies under different parents can retain the same original provenance; their
local row IDs remain distinct within each collection.
These identifiers are untrusted source claims, not evidence of destination ownership.

Comment `author` replaces `authorId`; template `creator` replaces `createdBy`.
Authorship is `native_user` with a reference to an included principal, `source_claim`
with a namespace, nullable source principal ID and display name, or `unknown`.
Source-claimed names are limited to 512 characters. Native exports use current principal
names, including account anonymization. A matching name or ID never authenticates an
external author or supplies author-only permissions.

`completionEvents` records the task, action, `occurredAt`, actor, origin, and the exact
before/after task or habit state. Origin distinguishes a native member mutation from a
reminder-link recipient; external origins can be source claims or unknown, with an
optional label of at most 128 characters. A reminder recipient is not proof of who
clicked. Historical events and habit logs stay valid after the task moves to a different
list kind. Each event still requires its task to exist in the document.

`boundaries.taskHistory` is `recorded-events-only`: no older events are inferred from
current task state. The other exclusions and all parser/export limits remain unchanged.
Retained source claims reexport their original references and claimed event times;
local ingestion time does not replace historical time. Imported comments have no local
author and cannot be edited; workspace admins can delete them. A template's local
operational owner is separate from its historical creator. Redacted attribution exports
as unknown while retaining its source reference. None of these claims grants author
permissions or replays completion, Karma, or notifications.

The plan endpoint preserves normalized source claims for comments, templates, and
completion events, together with current writable-parent and replay-identity checks.
Absent tasks require an explicit dependency on a frozen ordinary task candidate.
Changed historical content conflicts; deleted historical targets remain tombstones.
New version 5 reports return `applySupported: true`. Saving writes only the immutable
plan, not imported content. Apply rechecks current write access and exact saved evidence
in atomic batches of at most 100 items. Historical content and replay identity commit
together. Ordinary notification readiness and assignment rules still apply; historical
records themselves never run completion mutators, award Karma, or send notifications.
Previously saved previews with `applySupported: false` remain immutable and cannot be
applied. Upload their original archive and save a new dry run.

Version 1 cannot represent retained comment authors or template creators. If such rows
are visible, a version 1 export fails with HTTP 409 and `history-requires-v2` before
returning a file. Use version 2 instead; no records are silently omitted or attributed
to a local account. Native-only version 1 exports remain unchanged.

## Provider content binding and upgrade

The five content adapters described in [Data portability](data-portability.md#provider-imports-with-content)
produce the existing native version 1 intermediate document and use planner 4.
They do not add an application endpoint or a second content writer. The original
file is submitted as `input.originalBase64` with `kind: "provider"`, `version: 2`,
`adapter: "provider-content"`, `adapterVersion: 1`, the provider, snapshot hash and
namespace, naming choices, timezone, the resolved Outlook `dateOrder` (`mdy`, `dmy` or
null), the Todoist recurrence `anchorDay` (or null), and bounded `{code,path,count}`
notices. Per-row notice paths use `row:N[:field]`, `card:N` or `item:N`, fold into
one `more` entry after 300, and counts saturate at 50,000. The migration is edited
in place because it has not shipped; a database that applied an earlier draft of it
must be recreated.
The server reparses the original bytes and requires an exact binding match before
planning. Notices are also returned with the saved plan and require UI approval.
The database validates immutable source/job bindings; the original file is not
retained as a replacement backup. Existing native formats and legacy provider
bindings keep their exact contracts.

Upgrade: back up the database and run the additive provider-content binding
migration before starting the updated server. Backup: retain coordinated database,
attachment ciphertext and original encryption/authentication secrets as usual;
keep original provider export files privately if another preview may be needed.
Rollback: keep the additive migration and use the previous app only after stopping
new provider imports. Older builds cannot parse these new saved bindings; use the
updated app to resume or discard their plans. Do not restore an older database
over newer content just to remove a picker. Client versions: updated browser
bundles expose the new pickers; older browser clients retain their legacy import
paths. Native Settings keeps its browser-import guard. Authentication, attachment
formats, notification activation and permissions are unchanged; native runtime
qualification remains separate.

## Saved dry runs

Settings can validate a native file, map its workspaces and people, and save a
dry-run report. Saving does not import content. New version 1 plans use planner version 4;
version 2 archives use planner version 5. Both freeze destination checks for later application. Saved version 2 and 3 plans
remain applicable with their original exclusions; save a new plan to include
newly supported task notification settings. Older version 1 plans remain
non-applicable; upload their file again to create a current plan.

Create a named import source for the first file. Explicitly select that same
source for later exports from the same account and installation. Native v1 has
no installation identifier: this selection is your assertion of continuity,
not something Ditero can prove from matching IDs or names. A source is bound to
its original format, schema version, and source user. It cannot be reassigned.

Every source workspace needs an existing writable destination. The exporting
user maps to the caller; other people can remain unmapped or map to applicable
current members. Source roles and memberships never create permissions.
Application supports folders, the exporting user's own lists, labels, tasks,
task-label links, and assignments to mapped current members. Mapping another owner
to your account does not make their lists eligible. Version 4 plans preserve task
due dates, completion, recurrence, reminder time, repeat interval and limit,
urgency, and a fallback recipient. A source fallback person must map explicitly to
a current member of the task's destination workspace. Missing or changed mapping
evidence blocks the affected task; a failed intended assignment also blocks its
notification-bearing task rather than replacing the assignee with the list owner.
Version 2 and 3 plans keep their older dated-task and notification-setting exclusions.
Version 1 archives and older planners still block comments and templates.
Qualified version 2 archives use planner 5 for comments, templates and retained
completion history, with source claims kept separate from current authorship.
Views, dashboards, focus records, preferences, Karma and habit logs remain blocked
pending their import policies. Attachment files remain excluded.
Unresolved references and mapping conflicts block affected records and their
dependents. The report distinguishes candidate records, excluded metadata, and
blocked records. Candidates are not a promise that an eventual apply will pass
its authorization and conflict checks.

Each mapped assignee and fallback recipient must be an active member of every
destination workspace in which they are used. Viewers can receive assignments.
Import creates no invitations or memberships and sends no assignment notifications.
Apply rechecks the exact saved membership and task relationship; removing and
recreating a membership requires a new plan. Existing untracked assignments are
conflicts, not adopted rows.
Imported assignments support the normal assign/unassign controls. Removing one does
not authorize a later import to restore it; source omissions never unassign anyone.

Plans store immutable ordered items and a versioned planner report. Identical
content, mappings, and destination checks under the same source return the same
plan, regardless of export timestamp or JSON key order. Changed evidence creates a new plan while
retaining stable source identities. Missing source records never imply deletion.
The dry-run API returns counts, codes, and identifiers, not stored item payloads.

Each account may retain ten sources, ten plans, and 64 MiB of serialized plan
items and reports. Unstarted, completed, and terminal-conflict plans can be
discarded to free this storage; running plans cannot. Completed source mappings
survive plan discard, and a source with retained mappings cannot be discarded.
Each account also has separate limits of 100,000 source mappings, 1,000 workspace
pins, and 64 MiB of combined retained mapping records. Account deletion removes
the import payloads and mappings. Files remain limited to 32 MiB; the settings
mapping form additionally supports up to 50 workspaces and 100 people. Request
mapping data is limited to 2 MiB. Oversized requests fail without partial plans.

The endpoints are `GET /api/portability/import/sources`,
`POST /api/portability/import/plans`, `GET /api/portability/import/plans/:id`,
and `POST /api/portability/import/{plans,sources}/:id/discard`. A plan request
contains `source` (`mode: "new"`, a UUID `id`, and `label`, or
`mode: "existing"` and `id`), the original JSON file as a `document` string,
and `mappings.workspaces`/`mappings.principals` keyed by source IDs. Unmapped
principals use explicit `null`. All routes require a session, and writes require
a same-origin request. The settings download remains an export, not a restorable backup.

## Native attachment migration API

Native app sessions can discover their own completed import jobs with
`GET /api/native/portability/import/jobs`. Optional `limit` is 1 through 64
(default 64); `afterJobId` continues from `nextAfterJobId`. The response contains
job and source identifiers, document/mapping/plan digests, and source labels.
It does not expose saved document content or another account's jobs.

For a completed job, the native routes under
`/api/native/portability/import/plans/:id` are:

- `GET /attachment-parents` for paginated destination-parent discovery.
- `GET /attachment-migrations?ordinal=N` for migration inspection.
- `GET /attachment-reservations?ordinal=N` for reservation status.
- `POST /attachment-reservations` for a checked reservation.
- `POST /attachment-recoveries` for explicit replacement of an earlier attempt.

These routes require a current native bearer session; browser session tokens,
cookies, and Origin headers are refused. Writes accept JSON bodies up to 256 KiB
and share the browser import admission limit. Existing ownership, membership,
key-grant, quota, revision, and recovery checks still apply. A reservation does
not upload or finalize a file. These server routes do not enable native import
in the app; its file selection, transfer, and recovery workflow remain guarded.

Native reservation status additionally returns `upload`, either `null` or the
current attempt's declared ciphertext sizes and SHA-256 hashes, including the
optional thumbnail pair. This witness is available only while the reservation
and current write context remain eligible. Native uploads derive their length
from this witness; a caller-supplied size does not authorize a transfer. Browser
reservation status retains its existing shape.

## CSV provider input

Ditero CSV v1 is a separate migration format, not a native backup or an adapter
for another application's CSV. Its exact ordered header is:

```csv
csv_version,text_encoding,source_namespace,list_id,list_title,task_id,parent_task_id,title,notes,done,completed_at,due_at,due_all_day,priority,sort_index
```

Every row declares version `1`, one consistent UUID namespace and `plain` or
`apostrophe-v1` text encoding. Stable, unique task IDs and stable list IDs are
required; row numbers and titles never substitute for identity. Parent tasks must
exist in the same list, with at most one subtask level. Boolean fields use exactly
`true` or `false`; priority is `0` through `3`; sort indexes are nonnegative integers.
Dates are explicit ISO timestamps with offsets, not natural language. Invalid UTF-8,
unknown columns, inconsistent metadata or graph references fail the entire file.
`plain` preserves literal text, including leading apostrophes. `apostrophe-v1`
requires a leading apostrophe on nonempty free-text/ID cells and removes exactly
that declared escape; safe CSV export uses this encoding to avoid spreadsheet formulas.

The plan endpoint accepts exactly `source`, `input` and `mappings` for this provider.
The strict `input` object contains `kind: "provider"`, `version: 1`,
`adapter: "ditero-csv"`, `adapterVersion: 1`, a lowercase `sourceNamespace` UUID,
`identityMode: "stable-ids"`, canonical `originalCsvBase64`, and `exclusions` in
this exact order: `assignments`, `labels`, `comments`, `templates`, `history`,
`attachments`, `recurrence`, `reminders`, `personal-state`, `folders`,
`list-customization`, `shopping-fields`, `task-creation-times`, `urgency`.
A provider request cannot also contain a native `document` or converted content.
Decoded CSV is limited to 23 MiB and the complete request to 32 MiB.

The server reparses the original bytes, validates their namespace and graph, and
creates an ordinary planner 4 plan. Source and job retain the immutable policy
binding, never the original file. Its document digest wraps the native semantic
digest with the binding; CSV quoting, row order and export time do not create a
new identity when content and IDs are unchanged. Native version 1 and 2 requests
retain their existing contract and NULL provider binding. A source cannot switch
between native/provider formats or change its namespace or exclusions.

## Applying a saved plan

Review the eligible, ignored, and blocked counts, then confirm application.
`POST /api/portability/import/plans/:id/apply` accepts exactly `planDigest` and
`counts` with `ensure`, `ignored`, and `blocked`. The digest and counts must match
the saved report. Each request advances at most 100 immutable items in one
transaction. `GET /api/portability/import/plans/:id/run` returns `{run: null}`
before execution, or progress with `state`, `nextOrdinal`, `appliedCount`,
`noopCount`, and optional conflict code/ordinal. The settings screen sends
successive batches after confirmation and can resume an interrupted run.

Every batch rechecks current write access and locks destination relationships.
An edited, deleted, moved, or conflicting target stops application; it is never
overwritten or redirected. Earlier committed batches remain after a conflict or
pause. A terminal conflict requires a fresh plan. Losing permission before the
first batch refuses the request; losing it during a run stops that run.

Repeated unchanged imports under the same source leave already imported rows
unchanged. Source content changes require a future explicit merge policy; they
do not overwrite edits. Applied workspace mappings remain pinned, while a later
export may add unrelated source workspaces. Existing completion state is copied
without replaying completion events, Karma awards, or notifications.

## Activation and recovery for version 4 tasks

Newly imported tasks remain **Pending** until their notification-affecting
assignments are committed and checked. A later plan that adds recipients to an
active imported task pauses it again until that recipient set is complete. A
conflict or security change can leave the task **Blocked**. While pending or
blocked, automatic task reminders and overdue alerts are paused, and edits to
task fields, completion, recurrence, assignments, and reminder settings are
refused. Authorized deletion remains available. Native tasks and saved version 2
or 3 plans retain their previous behavior.

Resume an interrupted plan when it remains valid. A terminal conflict needs a
fresh plan; resuming does not erase earlier committed batches. If the plan cannot
finish, **Finish import for this task** is a separate, explicit recovery action for
one task. A current owner, admin, or member of its workspace can review the task,
current assignees, owner or escalation fallback, and missing or changed expected
links. A viewer cannot finish it. Review remains available even if the original
source or importer is gone. Review all pages before confirming. The confirmation
accepts the current relationships without repairing missing links, rewriting
source mappings, or replaying old notifications. Review changes require a fresh
confirmation. A previously saved plan cannot resume writing assignments to the
task after manual finish; create and review a new plan if those missing links
are still wanted.

Each activation sets a cutoff for automatic occurrences. Reminders from before
the original import activation are not replayed, and a later pause skips
occurrences before the newly published cutoff for **all** recipients, including
those already assigned. A notification queued before the pause may still be
delivered. New recipients do not get an overdue alert for the task's historical
due date. Existing or returning recipients keep their previous overdue state.
An explicit change to `dueAt` clears that suppression, even if the newly chosen
date is already past; setting the same date, reopening the task, or automatic
recurrence advancement does not. Future occurrences and new due dates follow
normal notification rules once the task is active.
