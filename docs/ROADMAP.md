# Roadmap

> Updated: 2026-10-09 | Status: pre-v1, building on `develop`
>
> Priorities change with feedback. This is current intent, not a promise.

## Where We Are

Ditero is a self-hosted, local-first todo app for families, clubs, friend groups, and
small businesses: shared lists, shopping lists, projects, and habit/chore tracking, with
reminders that actually fire. Web plus native apps, mobile-first, themeable, multilingual,
with a public API and push to Discord/Slack/Telegram/ntfy.

The web application on `develop` includes shared workspaces and role-gated sync,
typed lists, views and dashboards, recurrence and habits, focus/Karma, and six
languages with RTL support. Reminders deliver through ntfy, Telegram, Discord,
Slack, and email with quiet hours, escalation, and acknowledgement. Browser-encrypted
attachments support filesystem and S3-compatible ciphertext storage.

Native JSON export, validated saved import previews, resumable apply, assignment
mapping, and explicit notification activation have landed. Task history and portable
history archives preserve transitions and attribution. Settings accepts version 2
archives through reviewed, resumable history import, with explicit source claims
and retained replay identity. Ditero and generic CSV, Todoist project CSV, TickTick
backup CSV, Microsoft To Do via classic Outlook task CSV, and Trello board JSON
imports are available with explicit exclusions, per-row notices, reuse of same-named workspace labels and immutable snapshot identity. Authenticated encrypted attachment archives
and reviewed, resumable attachment migration with explicit parent mapping and durable
replay have landed; broader runtime qualification remains pending. Direct Microsoft
PST import and provider account synchronization remain unsupported. Voice
dictation in quick add is implemented, on-device where the browser supports it and
behind a vendor-service notice otherwise and stops when the tab is hidden (see the
voice capture guide); real-device
qualification and native-app support are pending.

The web app is installable as a PWA. Android and Tauri desktop application cores,
scoped native authentication, encrypted file handling, and development artifact
builds are implemented. Android UnifiedPush and Linux system notifications have
bounded runtime checks; Google relay source and enrollment/recovery are implemented,
but real Google delivery remains unqualified. Windows and macOS prerelease installers
are published, with full runtime qualification still pending. See the
[Android](../apps/android/README.md) and [desktop](../apps/desktop/README.md)
qualification notes. Native delivery remains open in issue #346.

Development happens on `develop`. Betas remain `0.x` prereleases with breaking
changes possible, not stable releases. The first published release was
`0.0.1-alpha.1`; the latest published prerelease is
[`0.1.0-beta.6`](https://github.com/iuliandita/ditero/releases/tag/v0.1.0-beta.6),
published January 1, 2027. It updates Zero, Elysia and Bun for security, runs Zero
without a database superuser and keeps unsent offline edits across updates.
Beta 4 carries the beta 3 changes, whose tag never published: it reworks task
detail, quick add, task rows and the workspace shell, and fixes mixed-direction
text in Arabic.
The native desktop archive-import entry
remains unavailable pending transfer and recovery qualification. Broader native
device qualification remains open.
Published prereleases package containers, Helm/Kustomize/Compose deployment files and
experimental native downloads; Windows downloads are unsigned and macOS downloads
use ad-hoc
signatures. Native qualification remains open. `1.0.0` requires the complete v1
contract below.

The versioned public API provides membership-scoped discovery, expiring personal
access tokens, OpenAPI, list, task and folder CRUD, observed relationships and
placement, task comments, personal-access-token iCalendar export, list calendar
subscription feeds and list-bound inbound webhooks. CLI and stdio MCP tools expose
task, list, folder, comment, relationship, placement and webhook workflows; the
terminal UI supports task browsing, creation, completion, scalar updates, deletion
and reordering, with read-only comments. Web settings can create and revoke
calendar subscriptions and show each new URL only once. See
[API access](runbooks/public-api.md), [CLI use](cli.md), [MCP tools](mcp.md) and
[terminal UI](tui.md).

Helm and Kustomize packages target externally managed PostgreSQL, with an optional
CloudNativePG overlay. Complete cluster install, upgrade and restore qualification
remains in progress. These additions describe `develop`, not the complete feature
set of the published prereleases.

## What v1 Delivers

Useful `0.x.y` increments may ship while the complete feature set is built. `1.0.0` is reserved
for the full v1 contract.

The sections below describe the full target, including work still pending. The
current shipped subset is described above and in the [README](../README.md).

### Core

- Local-first sync: instant optimistic UI, true offline editing, reliable reconnect.
- Unified typed lists: tasks, shopping, checklist, project, and habits, each visually
  distinct, with smart per-list icons.
- Subtasks, folders, labels, priorities, due dates, saved filters and views
  (list / board / calendar / table).
- Drag-to-reorder that is concurrent-safe, with pointer, touch, and keyboard support.
- Keep-style "completed items sink and mute" as a per-list display mode.
- Shared workspaces with roles (Owner / Admin / Member / Viewer), email + link invites,
  no-account guest links, a simplified kid view, and an auto-created personal workspace for
  private lists.
- Multi-assignee tasks, @-mentions, and co-owned / rotating chores.
- Task comments and a bounded activity feed.

### Reminders that fire

- Per-item due reminders, per-habit time reminders (meds, dog walks), assignment, and
  overdue notifications.
- Per-user channel routing: ntfy, Telegram, Discord, Slack, email.
- Escalation policy (repeat N times, then fall back to another member), quiet hours, and
  acknowledgement from in-app or interactive channel buttons.

### Habits and recurrence

- Flexible recurrence (iCal RFC 5545 RRULE) shared by recurring tasks and habits.
- Habits tracked via a completion log with streaks, adherence, and history.
- Focus timer and lightweight Karma/gamification tied to completed work and habits.

### Attachments

- File attachments on tasks, stored in S3-compatible object storage (MinIO, Garage,
  Hetzner, Backblaze, Cloudflare R2, AWS, and the like) or on a plain local filesystem
  volume, behind one interface. Network shares (SMB/NFS) work by mounting them at the
  filesystem path.
- Attachments are end-to-end encrypted client-side: the server and the storage backend
  only ever see ciphertext. See Security and Privacy below.

### Import and export

- One-click JSON export of your data. You own it.
- File-based importers from Todoist, TickTick, Microsoft To Do, and Trello, built on a
  documented intermediate format so more sources are cheap to add.
- Voice capture routed through the same quick-add parser with confirmation for ambiguity.
- iCal feed export to subscribe your tasks into any calendar app.

### Surfaces

- Web / installable PWA, offline-capable.
- Native mobile (Android first, iOS later) and native desktop (Windows, Linux, macOS).
- Public REST API with OpenAPI/Swagger and personal access tokens.
- Agent-first CLI with stable `--json` output, a native MCP server for AI agents, and a
  full-screen terminal UI.

### Agent workflows

First-class agent workflows are part of the API, CLI and MCP contract. An agent
can discover authorized dashboards and backing lists, resolve dates in the user's
timezone, find people, create and assign tasks, and verify the result. Ambiguous
names and invitations that grant access require explicit decisions. Private
workspace boundaries and membership roles apply to agents just as they do to the
web interface. Track delivery in issues #511, #512 and #515.

### Polish

- Keyboard-first: command palette, single-key and sequence shortcuts, opt-in vim keymap,
  fully remappable, with a cheat-sheet overlay.
- Internationalization with right-to-left support from the start.
- Themeable via design tokens; light/dark plus named themes, shareable as JSON.

## Deployment

- Published container images.
- Docker Compose (for Docker, unraid, Synology), plus a Helm chart and bare Kustomize
  manifests for Kubernetes.
- Bundle Postgres or bring your own. An all-in-one image option eases first run.

## Exploring

Ideas under consideration for after 1.0. If any of these matter to you, open an issue or
discussion.

- **Reading / media lists.** A `books` (or general collection) list kind for TBR piles,
  watchlists, and the like, with status, rating, and optional metadata lookup. The typed-
  container model already accommodates this cleanly.
- **Two-way calendar sync.** The planned v1 iCal feed is one-way; live bidirectional sync with
  Google Calendar and Apple (CalDAV) is a larger, later step.
- **Chat commands.** Beyond reminder acknowledgement buttons, react to messages like
  `/add milk` or `/done` in a shared Telegram/Discord/Slack channel, riding the same bot
  listeners the reminder system already needs.
- **One-click live migration.** Connect an account (e.g. Todoist) and pull everything over,
  on top of the file-based importers that ship in v1.
- **Encrypted secure notes.** An opt-in end-to-end encrypted note or "vault" list kind, with
  the honest tradeoff that its contents cannot participate in server-side search or reminders.

## Future

- Opt-in offline saved copy for browser restore, with explicit freshness and account
  ownership checks.

Good ideas with no timeline yet.

- **Private workspaces (in progress).** An opt-in workspace whose task titles, notes,
  shopping details and list names are encrypted on your device before they sync. The
  first version is for one person in the browser. The server still sees due dates,
  repeat rules, priorities and completion, reminders do not name the task, and the
  API, calendar feeds, webhooks, templates and import do not cover it. Losing the
  passphrase, the recovery code and every remembered device makes the text
  unreadable for good. Sharing, comments and native apps come later.
- **Managed hosting.** A "we run it for you" offering alongside the free self-host, with
  strong per-tenant isolation (shared-DB row-tenancy first, dedicated DB per tenant for
  customers paying for isolation).
- **Standalone terminal client binaries.** Single-file CLI, MCP and TUI executables that embed
  the Bun runtime, so no Bun install is needed. They wait on complete embedded-runtime
  license and source notices; until then the clients ship as JavaScript bundles for an
  installed Bun.
- Project-management tool integrations (Trello, Linear, and friends).
- More list kinds unlocked by the typed-container model.

## Security and Privacy

Security is a first-class goal, not an afterthought.

- **Authentication:** passkeys, TOTP, social and email/password sign-in, httpOnly
  session cookies, and CSRF protection are implemented. Native device sessions use
  scoped consent and revocation; complete platform qualification remains pending.
- **Encryption at rest:** secrets and sensitive fields are encrypted with AES-256-GCM using a
  key derived via HKDF, with key rotation support.
- **End-to-end encryption for attachments:** files are encrypted in your browser before
  upload; neither the server nor the storage backend can read them. Shared attachments use
  envelope encryption (a per-workspace key wrapped for each member). Because keys derive from
  a separate E2E passphrase and there is no admin backdoor, an independent **recovery code** is
  issued at E2E enrollment; losing both means encrypted files cannot be recovered.
- **Hardening:** strict content-security-policy and security headers, rate limiting,
  validated and DNS-pinned outbound HTTP, non-root signed container images, and a recurring automated security-audit
  pipeline.

Honest scope: whoever runs the server can read task titles, notes and comments today. Private
workspaces, listed above, are meant to change that for the content you put in them. The server
will still need dates, repeat rules and membership to run reminders and sync, and you will still
have to trust the server that delivers the web app: an operator who changes it could capture a
passphrase. Reminders are not medical-grade: on non-highly-available home infrastructure a server
that is down will not fire a reminder, and ditero is never marketed otherwise.

## Shipped Highlights

- Validated import previews, resumable apply, assignment mapping, and explicit
  notification activation (PRs #292, #296, #301, #329).
- Readability presets, high contrast, bulk task actions, clearer navigation and
  settings, and durable offline edits through session transitions (PRs #376,
  #377, #390, #412, #426).
- Finite recurrence progress, task transition history, shared completion attribution,
  and portable history archives (PRs #436, #336, #445, #453).
- Installable PWA, Android and desktop cores, scoped native sessions and encryption,
  native files, release signing hooks, and development build artifacts (PRs #455-#471).
- Android UnifiedPush, task opening from notifications, Linux desktop notifications,
  and optional Google relay enrollment/recovery, with the qualification limits
  described above (PRs #478, #486, #494, #495).
- Already-open browser tabs support offline edits and sync after reconnecting.
  Opening or reloading offline requires a connection; the cached public shell
  explains this and retries automatically when the connection returns.

For user-facing change details, see [CHANGELOG.md](../CHANGELOG.md).
