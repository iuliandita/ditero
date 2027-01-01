# Notifications

Ditero can remind you about due tasks and habit occurrences, and can notify you
about assignments, `@`-mentions, and overdue tasks.

ntfy, Telegram, Discord, Slack, and email are supported. Email requires operator
SMTP configuration and a public base URL for address verification. Discord and Slack have send-only webhook modes and interactive
app modes; app modes require a public listener on your Ditero server. Settings
only offers setup for channels the server reports available. Missing or invalid
settings show repair guidance beside each affected field.

Read the [disclaimers](#disclaimers) before relying on this for anything that
matters. Especially before relying on it for medication.

## How it works

Two independent loops:

- **Scheduler** (one leader across all replicas, elected with a PostgreSQL
  advisory lock). Every tick it expands reminder-bearing tasks over the window
  `[now - grace, now]`, creates one `reminder_state` row per
  (occurrence, recipient), applies quiet hours, and drives the escalation ladder.
  Reminder candidates and their recipient preferences are loaded in ordered batches
  of 100 tasks. Each tick traverses every batch in the same fixed grace window;
  batching bounds memory and query results, not total tick duration.
  It writes to the outbox; it never sends.
- **Outbox worker** (runs on *every* replica, no leader). Claims queued rows with
  `FOR UPDATE SKIP LOCKED`, sends them, and writes the outcome back behind a
  fence that only the claiming replica can pass. A replica that dies mid-send
  has its rows reclaimed by another replica once the lease expires.
  Right before each send it checks that it still holds the row and that the
  recipient is still a member of the workspace the notice is about. If the
  recipient has left, the row fails without a send and the channel keeps its
  health status. A removal in the moment between that check and the provider call
  can still let one notice through.

Sending is deliberately outside the leader lock, so a slow or hanging provider
cannot stall the scan.

## Channel setup (ntfy)

1. Settings -> Notifications -> ntfy.
2. **Server URL** — your ntfy server. Public targets require HTTPS on port
   80 or 443; see [private ntfy servers](#private-ntfy-servers).
3. **Topic** — 1-64 characters, `A-Z a-z 0-9 _ -` only.
4. **Token** — optional ntfy access token. Printable ASCII, no spaces, max 256
   characters. It is encrypted at rest and never returned to the browser; the
   form shows a masked placeholder instead.
5. **Send test** — bounded to a burst of 5 with one refill per minute per user.
   Failures identify unreachable, rejected, timed-out, or disallowed destinations; the raw provider response is never shown, because it can contain
   your URL or token.

Pick a **high-entropy topic name** and set a token. An ntfy topic with no access
control is readable by anyone who knows or guesses its name — see
[security architecture](security.md#notification-egress-and-ntfy-topics).

Delete or disable a channel and pending sends for it fail permanently rather
than queueing forever.

### Private ntfy servers

The operator can allow specific private destinations with
`DITERO_NOTIFY_ALLOWED_PRIVATE_CIDRS`. Use the narrowest CIDR for the intended
server; it permits every instance user to send to that range, using HTTP or
HTTPS and custom ports. This is an operator grant for self-hosted listeners;
HTTP sends credentials without transport encryption. Every DNS answer must satisfy
the transport and address policy, including mixed public/private answers. Loopback, link-local,
metadata, and other never-allowed ranges remain blocked. See the
[egress boundary](security.md#notification-egress-and-ntfy-topics).

## Other channel setup

Add a channel under Settings -> Notifications and use **Send test** after saving.
Secrets are masked on read. A successful send confirms delivery to the provider;
use the test message's acknowledgement control to verify the return path too.

| Channel | Configuration | Acknowledgement |
| --- | --- | --- |
| Telegram | Bot token and chat ID or `@username` | Inline Done button; polling is the default, as described below |
| Discord webhook | Incoming webhook URL | Send-only; acknowledge in Ditero |
| Discord app | Bot token, application public key, and channel ID | Interactive button through the configured interactions URL |
| Slack webhook | Incoming webhook URL | Send-only; acknowledge in Ditero |
| Slack app | Bot token, signing secret, and channel ID | Interactive button through the configured interactions URL |
| Email | Destination address; operator sets `DITERO_SMTP_HOST` and related SMTP variables | Link opens Ditero's acknowledgement flow |

Settings supplies the Discord and Slack interactions URLs for provider setup.
App mode is refused without `DITERO_PUBLIC_URL` or a usable `BETTER_AUTH_URL`.
Discord and Slack webhook URLs require HTTPS on the default port.
Anyone holding a shared Slack app's signing secret can sign interactions for all
channels using the app, though a button press still needs the reminder's own
acknowledgement token. Use separate Slack apps to keep signing credentials separate.
Enabling or testing email is refused when SMTP or the public base URL is unavailable; disabling or removing a stored channel remains available. SMTP settings and secrets
are documented in [.env.example](../.env.example).

Email channels remain pending after saving. Use **Send test**, then open the link
in the delivered message to confirm the destination. SMTP acceptance is shown as
sent; recipient confirmation is required before reminders, escalations or events
can be queued or delivered. Previously queued mail is discarded if its address
is still unconfirmed when the worker processes it; confirming later does not
recover those discarded messages. Changing the address
clears that proof and invalidates outstanding verification links. Existing email
channels without recipient confirmation must complete this step too. Startup logs
the number of affected enabled channels; Settings and reminder warnings explain
how to confirm the address, even if another channel is working.

Verification and scheduled email share a persistent per-user budget: a burst of
20 sends, refilling one per minute. The separate test-send budget still applies.
Changing addresses or restarting a replica does not reset it. Each send reserves
a token before contacting SMTP, and a failed send refunds it. If a server stops
before refunding a reservation, the token refills on the usual schedule.
A depleted budget defers queued mail for 60 seconds without consuming a delivery
attempt. Provider failures still use the normal retry ladder. Test sends report
the exhausted mail budget before changing the stored destination or creating a
verification link. Verification and acknowledgement links are stored before
sending the message. Unused links expire, and the server releases database locks
before waiting for SMTP.

The stricter HTTPS/port policy above applies to notification channels. Native
UnifiedPush endpoints and the operator-configured relay retain their existing
HTTPS and address policies, including HTTPS listeners on nonstandard ports.

## Native system notices

Android development builds support encrypted UnifiedPush delivery, with an optional
Google flavor using a separately configured relay. Linux desktop builds can receive
system notices while open or minimized. Native notices display generic text and
resolve task navigation through the current server and account; opening or dismissing
one never completes the task or acknowledges its reminder.

Delivery depends on native permission, distributor or relay availability, and OS power
behavior. The Google path remains unqualified for real delivery; desktop Windows/macOS
notifications are unavailable. See the [Android](../apps/android/README.md) and
[desktop](../apps/desktop/README.md) guides for setup and qualification limits.

## Quiet hours

Set a start and end time (`HH:MM`) in your profile timezone. Non-urgent
reminders that land inside the window are **deferred** to the end of the window,
not dropped; the scheduler wakes them afterwards. Reminders on tasks marked
urgent ignore quiet hours entirely.

Two edge cases worth knowing:

- **`start` equal to `end` means never quiet**, not "quiet all day". The write
  path rejects equal values for exactly this reason, so you cannot save that
  state through the UI — but a row written directly to the database with equal
  values fires around the clock. If you want no notifications at all, disable
  the channel.
- A window that wraps midnight (for example `22:00` to `07:00`) is handled;
  the deferral lands on the following local day.

If your stored quiet-hours preference is unparseable, the notification **fires
anyway** and the error is logged. A broken preference must never silently
suppress a reminder.

## Escalation

Per task, or as a per-user default (task level wins):

- `repeatEveryMin` — repeat interval. Unset means no repeat: one delivery, and
  the reminder is left to expire.
- `maxRepeats` — how many repeats. Defaults to 3 when repeats are on and no
  value is set anywhere. Capped at 20.
- `fallbackUserId` — who receives the reminder once the repeats are exhausted.

Repeat interval is capped at 10080 minutes (one week). The fallback user must
still be a member of the task's workspace when the escalation fires; membership
is re-checked at fire time, and a former member terminates the reminder instead
of receiving it. A fallback that points at the original recipient terminates
rather than looping.

Escalating creates a sibling `reminder_state` row for the fallback user and
marks the original `escalated`.

## Acknowledging

Two paths, both ending in the same place:

- **In app** — the reminder's Done control. Authenticated; the only check is
  that the reminder is yours.
- **From the notification** — ntfy and Telegram provide Done buttons, Discord
  and Slack app modes receive interactions, and email provides an acknowledgement
  link. The capability is bound to the recipient; **the token is the credential**.

Either way, the ack completes the task (or logs the habit occurrence, or just
silences the reminder for a viewer), and terminates every sibling reminder on
the same occurrence — so a co-assignee's phone stops escalating something you
already handled.

Ack links **expire 24 hours after they are minted** and are single-use. A fresh
one is minted per delivery attempt. Every rejection — unknown, expired, already
used, wrong recipient — returns the same response after the same minimum delay,
so a prober cannot tell them apart. The public route is IP rate limited (burst
of 30, refilling 0.5/s).

Ack links require a public origin: `DITERO_PUBLIC_URL`, falling back to
`BETTER_AUTH_URL`. With neither set, notifications are still delivered but carry
no action button.

### Telegram's Done button

Telegram renders the ack as an inline button. How the tap gets back to the app
is `DITERO_TELEGRAM_MODE`:

| Mode | How updates arrive | Needs |
| --- | --- | --- |
| `poll` (default) | The app long-polls `getUpdates`, outbound only | Nothing. Works behind NAT, no public URL, no certificate |
| `webhook` | Telegram POSTs to the listener below | A public HTTPS origin and `DITERO_TELEGRAM_WEBHOOK_SECRET` |

**The two are mutually exclusive at the provider**: `getUpdates` does not work
while a webhook is set. So on boot the app reconciles every configured bot -
`deleteWebhook` in poll mode, `setWebhook` in webhook mode - and logs the result
per bot, by bot id:

```
telegram: transport=poll (long polling, outbound only)
telegram: bot 8100000 webhook cleared, polling for acks
```

A line missing for a bot, or an error in its place, means that bot receives
nothing. That is the failure mode to grep for after a mode switch.

Polling is **leader-elected**, like the scheduler: exactly one replica polls,
under its own Postgres advisory lock. Telegram hands each update to whichever
caller asks first, so a second poller would consume half the acks into a process
that then confirms them away.

Bot tokens are per user. The poller polls **every distinct configured bot**, up
to `DITERO_TELEGRAM_MAX_BOTS` (default 10) concurrent long polls; past that the
extra bots are not polled and the truncation is logged. One shared bot for the
whole instance is the ordinary shape and costs one connection.

Nothing stores a poll cursor. Telegram treats an update as confirmed once
`getUpdates` is called with a higher offset, so a restart simply asks with no
offset and is handed only what was never confirmed.

#### Webhook mode

1. Set `DITERO_TELEGRAM_WEBHOOK_SECRET` to a high-entropy secret and keep it on
   the server.
2. Set `DITERO_TELEGRAM_MODE=webhook` and start Ditero. It registers the same URL
   with every configured bot and gives each bot a separate delivery secret.

Ditero re-registers the webhooks on startup, including when upgrading from a
shared webhook token. Deliveries using the old token receive `400` until the
bot is re-registered. An unset deployment secret also produces a `400` on each
delivery. Check the registration log and Telegram's `getWebhookInfo` for
delivery errors.

Both transports bind a button press to the bot and chat configured for the
recipient. People who use different bots in the same group can acknowledge
through the bot that sent their reminder.

The listener has its own IP rate limit, much larger than the ack route's: all of
its traffic arrives from Telegram's own address ranges, so the whole instance
shares one bucket.

## Reminder status

`reminder_state.status` is what a reminder ended up as, and it syncs to the
client. Values:

| Status | Meaning |
| --- | --- |
| `pending` | Fired (or about to fire); waiting for an ack or the next repeat. |
| `deferred` | Held by quiet hours until the window ends. |
| `acked` | Acknowledged, in app or through a channel. Terminal. |
| `escalated` | Repeats exhausted; handed to the fallback user. Terminal for this recipient. |
| `failed` | Nothing could be queued for it. Terminal — **this reminder was not delivered.** |
| `expired` | Repeats exhausted with no fallback, or the fallback was unusable. Terminal. |

`failed` and `expired` are the statuses to look at when someone asks "why didn't
I get it".

## Configuration

Every knob, its default, and the boot-time constraints between them are in
[.env.example](../.env.example). Two cross-field rules are validated at startup
and the process refuses to boot if either is violated:

- `DITERO_SCHEDULER_LATE_THRESHOLD_MS` must be at least twice
  `DITERO_SCHEDULER_TICK_MS`, and `DITERO_SCHEDULER_GRACE_MS` must be at least
  one tick.
- A full worker batch must finish inside the lease:
  `ceil(batch / concurrency) * (deadline + 5000ms) < lease`. Violate it and a
  hanging provider gets its rows reclaimed mid-send, delivering the same
  notification once per lease interval, forever, from a single row.

## Retry behavior

A failed send is retried with exponential backoff — 1s doubling, capped at 300s,
plus up to 25% jitter — for at most **15 attempts**, a total span of roughly 33
minutes. Then the row is `abandoned`.

Not everything retries. A 4xx other than 429 is permanent. A request refused by
the outbound address policy is permanent on the first attempt. A 429 honors
`Retry-After` when it is sane, and falls back to the normal ladder when it is
not.

Terminal outbox rows and their attempt history are pruned after 30 days by
default.

## Disclaimers

### At-least-once, never exactly-once

Delivery is at-least-once. **You can receive the same notification twice.**

The window is real and is not a bug we intend to close: the worker sends, the
provider accepts, and only then does the local commit happen. A crash in
between leaves the row claimed but unrecorded, another replica reclaims it after
the lease expires, and it is sent again. The durability test rig kills a replica
in exactly that window and asserts the duplicate arrives, because pretending
otherwise would be a lie.

There is no exactly-once mode. Do not build anything that assumes one.

### And it can drop

The reassuring half of "at-least-once" is the duplicate. The half that matters
for a medication reminder is that under specific, bounded conditions a
notification is **never delivered at all**. There are four such paths:

1. **The grace window.** Each scan only looks back `DITERO_SCHEDULER_GRACE_MS`
   (default 1 hour). An occurrence older than that when the scheduler next runs
   is never materialized. If every replica is down for longer than the grace
   window, the reminders inside the outage are gone — they are not caught up on
   restart.
2. **The per-user queue cap.** `DITERO_MAX_QUEUED_PER_USER` (default 500)
   caps how many notifications one user can have queued or in flight. Past
   that, further enqueues are refused. If a reminder is refused on every one of
   its channels and has no live outbox row, its `reminder_state` is set to
   `failed`.
3. **Retry exhaustion.** After 15 attempts (~33 minutes of ladder) an outbox row
   is moved to `abandoned` and never tried again.
4. **A policy rejection.** If the channel URL resolves to a blocked address,
   uses a non-HTTP protocol, carries credentials, or returns an oversized
   response, the send is refused before or during transfer and marked permanently
   failed on the **first** attempt. No retry, because retrying re-probes the
   same target forever.

Assignment and mention notifications are queued in the same transaction as the
change that caused them, so a crash or a lost connection cannot separate the two.
If one cannot be queued because of a database error, the change is not saved either.
The queue cap above is the exception: the change is saved and the notification is
refused with a log entry.

Notices that a member is waiting for a workspace key are queued with the request
too, but they never block it: if one cannot be queued, the member still joins, the
request is saved, and the server tries the notice again every 15 seconds, or once
a minute after a failed retry. These retries need
`DITERO_BACKGROUND_JOBS` to be on, like the scheduler and the worker.

A fifth, narrower case: a single task producing an extreme number of occurrences
in one window (more than 64 distinct dates, or more than 1000 rrule iterations)
is capped, and the scheduler logs a warning naming the task. The remaining
occurrences in that window are not materialized.

`reminder_state.status` records the reminder lifecycle, not proof of delivery.
`failed` means nothing could be queued; `expired` can follow successful sends that
were never acknowledged. Provider acceptance also does not prove a device displayed it.

### Not medical-grade

Ditero's reminders are **not a medical device and not medical-grade**.

You are running this on your own hardware, with whatever uptime, power,
networking, and backup discipline you have. There is no high-availability
guarantee, no on-call, no delivery SLA, and no supplier to escalate to. A
container restart, a full disk, an expired certificate, a dead ntfy server, a
phone in do-not-disturb, or the drop paths above will each cost you reminders.

Do not use Ditero as the only thing standing between someone and a missed dose.
Use a dedicated pill dispenser, a pharmacy service, or a device intended for the
purpose, and treat Ditero as a convenience on top.

## Upgrading queued key-grant notices

Apply migration `0099` with the migration role before starting the updated app.
It adds the `key_grant_notice` table, which holds key-grant notices still to be
queued, and the `native_push_targets` function, which runs with the caller's
rights. The runtime role needs `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the
table; the default privileges in
[Database roles](runbooks/database-roles.md) already cover it. An older app can run
with the migration in place.

The migration also queues a notice for each key request that is still waiting and
has no notification in the outbox, so a notice lost before the upgrade is sent once
the updated app starts. It skips requests older than 30 days, because sent
notifications are deleted after that time by default and it could not tell whether
someone was told. The next time that member opens a client, the request is
announced again. If `DITERO_OUTBOX_RETENTION_MS` is shorter than 30 days, a key
holder may be told a second time about a request older than that setting.

An older app that keeps running after the migration still sends its own notices, but
it neither writes nor reads `key_grant_notice`. The queued notices wait for the
updated app, and a notice the older app loses in that time is not recovered until
the member opens a client.

## Upgrading channel delivery safeguards

Apply migration `0097` with the migration role before starting the updated app.
It follows landed migrations 0092 through 0096 without changing their SQL or
ledger entries. It adds the `email_unconfirmed` and `email_budget` channel error categories. Deploy
the updated server and web UI together, and reload open browser and native web
views so they recognize the new categories and confirmation warnings.

The enum additions can remain during rollback. Before starting an older UI, clear
these new health codes with the migration role:

```sql
UPDATE notification_channel
SET last_error_code = NULL, last_error_at = NULL
WHERE last_error_code::text IN ('email_unconfirmed', 'email_budget');
```

For encrypted channel credentials, also follow the rollback instructions in
[Encryption Operations](runbooks/encryption.md); older versions pass v2 envelopes
through as plaintext rather than decrypting them.
