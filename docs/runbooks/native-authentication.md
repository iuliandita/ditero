# Native authentication handoff

Android and desktop development runtimes use this API and browser approval screen.
Their native hosts retain credentials in Android Keystore or the operating system
credential store. Complete native application delivery remains in progress; see
[Android development](../../apps/android/README.md) and
[desktop development](../../apps/desktop/README.md) for build and qualification limits.

Workspace invitations use the server's HTTPS `/accept#token=...` web page.
Previously sent `/accept?token=...` links remain accepted and move the token into
the fragment after capture; preview sends it in a POST body. Encrypted invitation
fragments retain their existing key-binding and reload recovery behavior.
New redemptions and fragment claims require the creator's current membership to
permit the invited role under the server's member-invitation policy. Removal and
role changes revoke pending, unclaimed invites the creator can no longer issue.
A previously reserved fragment claim may still resume and finalize while its
invitee remains a member; removal prevents finalization and task assignment.
Email addresses are matched without regard to case. Invite creation accepts a
positive integer use cap up to 32767 and a future timestamp within the supported
date range; invalid fields return 400. Email invites default to one use. Existing
server-side callers can explicitly pass a null cap for unlimited uses.
Workspace invitations and managed accounts require a workspace in the standard
namespace. A token linked to the reserved private workspace namespace is
unavailable in preview, redemption and invitation email.
These are browser links. The Android and desktop `ditero://task` handlers accept
task navigation only; invitation changes do not add native scheme destinations.

`POST /api/invite/create` for the `owner` or `admin` role, every
`POST /api/account/managed` and every `POST /api/membership/role` need a one-use
confirmation from the browser session. Without it they return 403 with
`PASSWORD_CONFIRMATION_REQUIRED` or `SIGN_IN_CONFIRMATION_REQUIRED`; the page confirms
the `create-admin-invite`, `create-managed-account` or `raise-member-role` action and
repeats the request. All three need a browser: the Android and desktop apps have no
native operation for them. `POST /api/membership/role` takes `{ "id", "role" }` with a
membership ID and `owner` or `admin`. Sync refuses those raises with
`role_confirmation_required`. See
[security](../security.md#authentication).

Adding a notification channel or changing its delivery configuration, including a
test that saves changes, uses the `change-notification-channel` confirmation in the
browser. Unchanged saves and tests, toggling and deletion do not need it.

The client generates a random PKCE verifier with 43 to 128 unreserved ASCII
characters, then computes its SHA-256 challenge in canonical unpadded base64url.
Only S256 is supported. The verifier stays with the client.

| Endpoint | Request | Credentials |
| --- | --- | --- |
| `POST /api/native/grants` | `{ "challenge": "...", "deviceLabel": "Phone" }` | No Cookie, Origin, or Authorization header |
| `GET /api/native/grants/preview?grantId=...` | No body | Browser session cookie; no Authorization header |
| `POST /api/native/grants/approve` | `{ "grantId": "..." }` | Browser session cookie and an allowed Origin; no Authorization header |
| `POST /api/native/grants/exchange` | `{ "grantId": "...", "verifier": "..." }` | No Cookie, Origin, or Authorization header |
| `GET /api/native/session` | No body | Native session token in the Bearer header; no Cookie or Origin header |
| `GET /api/native/token` | No body | Native session token in the Bearer header; no Cookie or Origin header |
| `POST /api/native/session/revoke` | No body, or an empty JSON object `{}` | Native session token in the Bearer header; no Cookie or Origin header |

Creation returns `grantId` and `expiresAt`. Grants expire after five minutes.
Open `/native/authorize?grantId=...` on the selected server in the system browser.
Email sign-up returns a neutral result without a session. Sign in separately to
continue the pending native approval; the grant ID stays in the page URL. SMTP is
not required. See [email registration](sign-in-providers.md#email-registration).
The page uses the existing sign-in flow, shows the device and signed-in account,
and requires an explicit approval. It returns no session token to the browser.
That browser sign-in uses separate IP-plus-email buckets and a household-sized
per-IP ceiling checked before any email bucket is created; see
[Trusted Proxy](trusted-proxy.md) for NAT and VPN limits.

Each social or OpenID Connect provider appears only when the operator has
configured it; the page reads the same server-driven list as the web sign-in. A
provider sign-in is the system browser's ordinary sign-in, so the approval step and
the grant ID are unchanged. A registration-policy refusal returns to this page with
the neutral localized `PROVIDER_SIGN_IN_REFUSED` message and retains the grant ID.
New provider accounts require a provider-verified email in every registration mode.
A provider email is never linked to an existing account automatically; link providers from browser
settings. See [sign-in providers](sign-in-providers.md).
The password credential stays linked to the account. Other provider accounts can
still be unlinked from browser settings.
SAML single sign-on, when configured, appears on the same page and returns to it
with the grant ID intact; it uses the browser flow described in
[SAML single sign-on](sign-in-providers.md#saml-single-sign-on) and adds no native
credential path. A refused or unlinked identity returns here with a readable error.
When local TOTP is enrolled, every sign-in provider requires the local second
factor in the system browser before a session is returned. Provider-asserted MFA
is not accepted in its place. The `/two-factor` page preserves the same-origin
native approval URL and grant ID; the grant remains pending until verification
and explicit device approval succeed. No native bearer or Zero token is available
from the pending challenge. Keep the server and web bundle together when upgrading;
reload open sign-in pages. Backup and rollback guidance is in
[local second factor](sign-in-providers.md#local-second-factor-after-provider-sign-in).
Preview exposes only the device label, expiry, request age and remaining time in
seconds, and pending or approved status.
An approved grant is visible only to its approving account while the original
approving session remains live. Cancel leaves the request unapproved.
"Forgot your password?" on that sign-in page starts a reset by email. The mailed
link always opens the web reset page (`/reset-password`), never a native target
supplied by the requesting client, so it works in any browser. It also works
while a browser session is already signed in. The reset creates
no session and the pending grant is not carried through it: start sign-in from
the app again afterwards. A completed reset ends every browser and native session
of the account and revokes its access tokens, calendar feed links, passkeys,
linked provider sign-ins, other reset links and pending account-bound sign-in proofs
(including two-factor challenges and trusted-device grants) in the same transaction.
It also marks the email verified because the mailed token proves mailbox access.
A password change requires the current password. It ends all previous browser
and native sessions, revokes access tokens and calendar feed links, and clears
pending account proofs in the same transaction. The browser making the change
receives a new session cookie. Start any pending device sign-in again if its
approval was tied to an ended session. See [security](../security.md) for the
additional recovery steps that run on a password reset.
Approval needs fresh proof from the account owner. Without it the endpoint returns
403 with `SIGN_IN_CONFIRMATION_REQUIRED`. The page then calls
`POST /api/auth/confirm-sign-in-factor` with `{ "action": "approve-device",
"grantId": "..." }` and repeats the approval. That call succeeds without a password
when the browser completed a sign-in, including any local second factor, after the
grant was created, so signing in for the request adds no step. In a browser that was
already signed in, it returns `PASSWORD_CONFIRMATION_REQUIRED` and the page asks for
the password. An account without a password needs a sign-in from the last five
minutes, otherwise it gets `SESSION_NOT_FRESH`; **Use a different account** signs
out and returns to the same request. The proof works once, for that grant and
browser session only. Cancel needs no proof, and devices that are already approved
are unaffected. Reload approval pages that were open during the upgrade. See
[security](../security.md#authentication).
Approval derives the user and approving session from the browser, not from
request fields. A native session cannot approve another grant. There is no
caller-supplied callback URL.

Better Auth 1.7 keeps Google's `/api/auth/callback/google` redirect URI and the
pending native approval URL; the other providers use `/api/auth/callback/<provider>`.
Account-existence and registration-policy refusals share `PROVIDER_SIGN_IN_REFUSED`
and omit `error_description`; clients localize the code. Other errors may retain a
readable description. A registration-policy check that cannot run (for example during a database outage) returns the same way
with `REGISTRATION_UNAVAILABLE`, so the system browser returns to the sign-in page
with a localized error. The unapproved native grant still expires normally.
TOTP enrollment explicitly requests the `totp` method
and accepts setup keys from any response that carries them, including the method-less
reply of a rolled-back 1.6 server.
Before deploying 1.7, apply the additive JWT key migration described in
[database roles](database-roles.md#better-auth-17-upgrade). Browser and native
session credentials and the explicit approval step retain their existing format.

Exchange consumes the approved grant before session creation. It releases its
database transaction before calling the session adapter, then checks the live
browser session, user, and original grant expiry again before linking the new
session to a device. Credentials are returned only after that link commits.
The response contains `token`, `sessionId`, `userId`, `deviceId`, and `expiresAt`.
The token is intended for native credential storage, not browser storage or logs.

A wrong verifier does not consume a valid grant. `authorization-pending` returns
409. Lock contention before consumption returns `busy` with 503 and Retry-After.
Once a claim is consumed, an issuance or binding failure requires a new grant
and approval. An uncertain commit returns no credential. Cleanup attempts delete
the created session; an unlinked orphan cannot authenticate through this API.

Native lookup requires an unexpired session, a persisted native link, a matching
unrevoked device, and a user that has not been deleted. A browser token alone does
not qualify. These checks are authoritative database reads on every lookup.
Grant and native-link tables are excluded from Zero synchronization.

The token endpoint returns a signed Zero JWT tied to the session and device.
Browser Zero tokens also carry their session identity. Both kinds expire within
five minutes, or when their session expires if sooner. The Zero query and mutation
endpoints verify the configured issuer and audience and check live session and
user state. Native tokens additionally require the exact linked, unrevoked device.
Revocation stops new query and mutation requests. It does not immediately evict
rows already cached in a client. Shipped deployments set
`ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS=30`: an existing stream can receive rows
until the next `/api/zero/query` revalidation rejects it, normally within 30 seconds
plus request and scheduling latency. There is no immediate per-session disconnect.
See [Security](../security.md) for the bound and deployment override implications.

Previously issued subject-only JWTs are refused. Existing signed-in browser
clients can refresh through the usual cookie-authenticated token endpoint.

The browser `GET /api/auth/token` endpoint returns 503 with `Retry-After: 5`
when its session lookup is unavailable, so temporary database failure does not
invalidate a signed-in client's session. Missing, expired and revoked sessions
still return 401, and no token is issued without successful session verification.
See [database outage recovery](database-roles.md#recovering-from-a-database-outage)
for client upgrade and queued-edit recovery guidance.

Keep `BETTER_AUTH_SECRET` stable and at least 32 characters in production.
Startup verifies that retained JWT signing keys decrypt with the configured
secrets. Changing `BETTER_AUTH_SECRET` requires the stopped-replica maintenance
procedure in [key rotation](key-rotation.md), including
`bun run security:rotate-auth-secrets`; replacing it directly prevents startup.

All authentication requests are rate limited. Their JSON bodies are bounded to
4 KiB and reject unexpected fields. Responses carry `Cache-Control: no-store`. The existing
browser origin checks and cookie authentication remain in place.

## Native application operations

Two endpoints let a signed-in native client prepare its account before sync.
Both authenticate only a native session token in the Bearer header, using the
same live check as `GET /api/native/session`: an unexpired session, a native
link, an unrevoked matching device, and a user that is not deleted.

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /api/native/profile` | No body; query parameters are ignored | `{ "id", "name", "email" }` |
| `POST /api/native/bootstrap` | No body, or an empty JSON object `{}` | `{ "workspaceId" }` |

Profile reads the current user fresh and returns those three fields for the
session's own user only. It never returns database rows, session or device
records, tokens, or secrets. A user deleted since authentication gets 401.

Bootstrap holds a live-user lock through the existing personal-workspace
helper, so account deletion cannot leave a newly provisioned workspace behind.
It is idempotent: repeating it returns the same workspace, and it restores a missing
owner membership, which in turn restores the sync access projection through the
existing trigger. The caller supplies no user, account, or workspace id; any
JSON key, array, non-object, malformed or non-JSON body is refused (400, or 415
for the wrong content type, 413 over 4 KiB).

Admission and errors, in order: a Cookie or Origin header of any value, even an
empty one, returns 400 `credentials-not-allowed`; the native rate limiter returns
429; a missing, malformed, browser, orphan, expired, revoked, or deleted-user
credential returns 401 `unauthorized`; then body validation. Errors use the same
`{ "code" }` shape as the rest of this API, and an unexpected failure returns a
500 category without detail. Every response carries `Cache-Control: no-store`
and none sets a cookie.

The credential boundary stays native. These endpoints do not enable a global
Bearer plugin, synthesize Cookie or Origin headers, or expose a generic
authenticated fetch. The native session token and Zero JWT remain in native
credential storage; only the profile fields above may reach JavaScript.

The development runtimes use these endpoints during verified sign-in and startup.
Platform qualification and complete application delivery remain unfinished.

Managed-account provisioning rechecks the guardian's live user, workspace and
membership under ordered share locks before adding the managed marker and shared
membership. A concurrent guardian departure either waits for provisioning and is
refused, or finishes first and causes provisioning to reject shared admission.

## Native encryption operations

`/api/native/e2e` exposes the existing identity, workspace-key provisioning,
key-grant, rewrap, recovery, and rotation operations under native device-session
authentication. The suffixes and payloads match the browser `/api/e2e` API.
Permission checks, user-context RLS, live-user write locks, and the deployment's
encryption flag use the same handlers. Browser paths retain cookie and origin
guards; a native bearer cannot authenticate there.

A Cookie or Origin header of any value is refused before native admission.
Requests are rate limited and must carry a live native session. Only its verified
user id reaches the encryption handlers. Native responses carry
`Cache-Control: no-store`, set no cookie, and unexpected failures expose no
internal details. Parameterized workspace routes share a fixed rate-limit
identity, including their trailing-slash forms.

The native bridges select named encryption operations and keep session credentials
in native storage. These routes do not authorize an arbitrary authenticated URL
fetch or embedded remote pages.

## Native attachment operations

Enable `DITERO_E2E_ENABLED` on the server before using encrypted attachments.
`/api/native/attachments` reuses the browser attachment payloads, quotas,
reservation expiry, uploader checks, and parent-record permissions. The following
routes require a live native session in the Bearer header:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/native/attachments/config` | Read enabled storage and upload limits |
| `POST /api/native/attachments/reserve` | Reserve attachment metadata and ciphertext sizes |
| `POST /api/native/attachments/:id/upload` | Stream encrypted file bytes |
| `POST /api/native/attachments/:id/thumbnail` | Stream encrypted thumbnail bytes |
| `POST /api/native/attachments/finalize` | Commit a completed reservation |
| `POST /api/native/attachments/abort` | Abort the caller's reservation |
| `POST /api/native/attachments/delete` | Delete an authorized attachment |
| `GET /api/native/attachments/:id/download` | Stream authorized file ciphertext |
| `GET /api/native/attachments/:id/thumbnail` | Stream authorized thumbnail ciphertext |

Cookie or Origin headers are refused, requests are rate limited, and every
response carries `Cache-Control: no-store`. JSON controls reject unexpected fields
and have a 2 MiB server limit for escaped opaque metadata. Only the native bridge's
reserve control permits that larger envelope; other controls remain bounded to
8 KiB. Upload and download capabilities expose at most 32 KiB per chunk, monotonic
sequence numbers, and cancellation, without caller-selected URLs or headers.
Session credentials remain native.

Each transfer captures its server and verified account/session/page owner.
Changing ownership or revoking, forgetting, or draining that context cancels its
I/O and capabilities, including stale save-dialog completions. The system save
picker returns an opaque destination capability. Complete encrypted-stream
integrity is checked before plaintext save writes. Desktop downloads stage only
ciphertext in private scoped temporary files and commit the final selected save
atomically. Native image previews render inside the app.

Bounded Android and Linux desktop upload/save journeys have passed. Other document
providers, platforms, large-file and interruption cases still require qualification.

## Native sign-out

`POST /api/native/session/revoke` revokes the authenticated native device and
deletes its session in one live-user transaction. It accepts no caller-selected
session or device. Success returns `{ "revoked": true }`; already invalid,
expired, revoked, or deleted-user credentials return 401. Browser sessions and
other devices remain usable. New native lookups and previously issued Zero JWTs
lose authorization after commit; the existing cache-stream limitation above
still applies. Revocation does not wait for a push that is being sent; see
[Native push delivery](native-push.md) for what can still arrive.

The native client must retire its local sync client before changing account
ownership and report network or local credential-cleanup failures truthfully.
If local storage has failed, retirement waits for the actual pending mutation
queue to reach the server. A blocked transition keeps the current sync client
and its credentials active, reports the unsynced count, and permits retry after
acknowledgement. It must not restart the provider or clear key material on failure.
Local forgetting alone does not prove server revocation. The endpoint retains
the same admission, no-store, and empty-body contract as native bootstrap.

## Checking where a request came from

Anyone can create a grant with any device label and send its link to a signed-in
user. The consent page therefore shows a matching code, how long ago the request was
made, and the device name marked as claimed by the requester. The app shows the same
code and its selected server address while it waits for the browser. Allow the
request only when the app on your own device shows that code and that server address;
a code that arrives in a message proves nothing.

The code is six Crockford base32 characters taken from the SHA-256 hash of
`ditero-native-sign-in-code:v1:<origin>:<grantId>`
(`src/domain/native-sign-in-code.ts`). The app uses the origin of the authorize URL
its host built from the selected server; the consent page uses the origin in its own
address bar. Both are the lowercase origin without a default port or trailing slash.
The apps show that same origin, and refuse to select a numeric host that a browser
would rewrite, such as `127.1`; enter the full address, `127.0.0.1`.
The public URL in the server's configuration is not used, so a proxy or a second
public address does not change the code. If a proxy redirects the consent page to
another address, the codes differ: select the final address in the app.

The code is a comparison aid, not a credential: no endpoint accepts it, and exchange
still requires the PKCE verifier. It is not derived from the verifier or from the
challenge, which the requester chooses. The origin stops a server from relaying a
grant ID from another server unchanged. It does not stop a hostile server that
searches for a grant ID with the same short code, because the app accepts the ID its
selected server returns. That is why both screens ask for the server address too.

The request age and expiry come from the database clock and then advance on a timer
that clock changes do not affect. The remaining time counts from when the page asked
for the preview, so a slow response does not extend it. The page withdraws **Allow
this device** when the request expires, checks again when you return to the page and
before it sends the approval, and asks the server again after the device slept or its
clock changed.

Version differences:

- An older app shows no code. A closed note on the page tells its users to continue
  only if the server address matches and their app opened this browser tab for this
  attempt.
- An older server shows no code in the browser. A newer app says so, and tells its
  users to continue only in the tab it opened and to check the server address there.
- A new consent page refuses a preview from an older server and reports that the
  request could not be checked.
- An old consent page that is still open or cached accepts a preview from a new
  server and offers approval without a code. Upgrade the server and web bundle
  together and reload open consent pages.

## Choosing a different browser account

The consent page shows the browser account that will authorize the device.
Use **Use a different account** to sign out of that browser session and return to
sign-in with the same native request. The replacement account must still explicitly
allow the device. A sign-out failure stays on consent and offers a retry; it never
approves the request. The native app session and browser session are independent.

## Portability admission and errors

Native and browser import/export requests share three active portability slots per
app process, with one operation per account. Busy requests return 429 with a retry
delay. Retry after the active operation finishes; saved plans and applied content
retain their existing idempotency rules. See [portability limits](data-portability.md#limits).

Unexpected portability failures return a generic message, a `correlationId`, and an
`X-Correlation-ID` response header. Operators can match that identifier to server
logs containing only the error class and, when available, PostgreSQL SQLSTATE.
Expected error identifiers retain their existing meaning.

## Email invitation confirmation

The HTTPS accept page shows a masked address; enter the full invited address.
Email/password registration on closed or bootstrapped instances requires the link's
token. When SMTP is configured, email-bound invitations grant membership only to
verified accounts. The page can send a single-use confirmation link valid for 15
minutes. Keep the original invitation tab open. The email only confirms your
address: sign in to the same account there, confirm, then return to the original
invitation tab and choose Join. Reopen the original invitation link if you closed
its tab. The email contains neither the invitation token nor the encrypted key
fragment; confirmation creates no membership and leaves the invitation redeemable.
Resends are limited to one per minute per invitation/address and keep existing valid links usable.
Mail remains detached, and delivery failures are logged.

Without SMTP, the token and matching account address still grant the invited role.
Mailbox ownership cannot be checked, so a leaked link can grant its role to someone
who registers that address. Configure SMTP when mailbox confirmation is required.
The global optional-verification policy and native task-link destinations do not
change. See [invitation handling](../security.md#email-invitation-confirmation).
