# Security Architecture

## Trust Boundaries

- Zero sync reads are filtered server-side and writes use custom mutators. Raw CRUD mutations are disabled.
- Better Auth owns identity tables. Workspace membership and roles remain Ditero domain data.
- Backend-owned secret tables are excluded from Zero, use a non-owner database role, and force row-level security.
- User-configured outbound URLs must use `safeFetch`; it validates every DNS answer and pins the socket to an approved address. See [Notification Egress](#notification-egress-and-ntfy-topics).

Unhandled HTTP failures return a generic message and correlation identifier. Server
logs retain that identifier, the error class and PostgreSQL SQLSTATE when available;
they exclude exception messages, SQL, parameters and row details. The invitation,
managed-account, assignment-invitation and mention-invitation dialogs show a localized
failure message for server errors. Expected client error codes remain available.

Authentication bodies are capped at 64 KiB before dispatch, with a 1 MiB allowance
for SAML assertion callbacks. Ordinary JSON has a 1 MiB cap and a five-second idle
read timeout. Authenticated Zero pushes retain the transport's larger limit so an
offline queue can drain. Uploads, imports and signed notification callbacks use
their dedicated readers and admission rules. Early body refusals retain the
deployment's security headers and CORS policy. Auth dispatch reuses the bounded
bytes across header sanitization so fixed-length and chunked bodies remain readable
on the packaged Bun runtime; peer identity still comes from the original request.

Import sources and saved-plan status reads retry temporary 429 admission refusals
up to twice, within a 15-second request budget. Retry-After delays up to five seconds
are honored; leaving the import panel cancels pending reads and retries. Persistent
refusals retain the explicit status retry action. Apply requests still require
confirmation and explicit recovery rather than automatic replay. The shared limit
of three portability database operations per process and one per account is unchanged.

## Authentication

Email/password, passkeys, TOTP, and recovery codes are supported. Cookie-authenticated mutations require an exact configured origin. Sensitive auth routes use PostgreSQL-backed rate limits. Proxy headers are ignored unless the direct peer is within `DITERO_TRUSTED_PROXIES`.

Accounts with enrolled local TOTP must complete the local second factor on every
sign-in path, including passkeys, all social providers, generic OpenID Connect,
SAML and native sign-in through the system browser. A recovery code can complete
the same local challenge. Provider-asserted MFA (including OIDC `acr`/`amr` or SAML
AuthnContext) is not accepted as a substitute; there is no operator exemption.
Remembered-device cookies do not bypass the challenge. Better Auth deletes the
callback's provisional session and clears its cookies before returning the
challenge; no authenticated session, Zero token or native bearer is returned.
A password reset invalidates federated challenges through the same account-bound
verification cleanup as password challenges, while keeping the enrollment.

Email sign-in combines an atomic `rate_bucket` token bucket per client IP and
trimmed, lowercased email (capacity five, refill five per minute) with Better Auth's
30-per-minute per-IP ceiling. The bounded JSON body clone is limited to 4 KiB;
bucket keys hash the address and email, and the limiter never looks up or logs
the email. Known and unknown accounts have identical bucket and 429 behavior.
IPv4-mapped addresses and IPv6 /64 allocations share identity buckets. Missing
socket peers use the unknown-client bucket and cannot supply forwarding headers.

The per-IP ceilings are 10 per minute for email sign-up, 30 per minute for each
two-factor route, and 600 per minute each for session and token refresh. Other
routes retain the default 100 per minute and existing sensitive-route overrides.
Passkey ceremonies remain at 10 per minute; the exact passkey-list read rule
precedes the wildcard and allows 100 per minute. TOTP account lockout remains at
five failures for 15 minutes. Shared-address ceilings still bound abuse across
accounts; see [Trusted Proxy](runbooks/trusted-proxy.md) for NAT and VPN guidance.

Production defaults to `DITERO_REGISTRATION_MODE=bootstrap`: only the first account
can register without an invitation. `closed` disables uninvited registration,
including the first account; eligible invitations can still admit accounts.
Optional provider sign-in (Google, generic OpenID Connect, Microsoft, GitHub,
Discord, Apple, Facebook) creates accounts through the same registration check, so
a first provider sign-in needs the same admission as an email signup. Every
new Ditero account created through a provider also requires a provider-verified
email, in every mode.
Microsoft and Facebook emails are always treated as unverified, so account holders
must link those providers explicitly. Only a provider-verified email can satisfy an
invitation, and a provider account is never linked to an existing account by email: the signed-in owner links it explicitly.
Provider accounts are keyed on the provider's immutable ID (issuer plus subject for
OpenID Connect). See
[Sign-in providers](runbooks/sign-in-providers.md).

Adding or removing a passkey, linking a provider, and unlinking a provider
require a one-use confirmation for that action in the same live session and
browser. Users with a password confirm it in Settings. Users without a
password confirm the action with proof from a sign-in completed in that
browser in the last five minutes, including any required local second factor.
Only completed browser sign-ins issue this proof. After an upgrade, reload any
open Settings tab before changing your sign-in methods. Existing passwordless
sessions need a new sign-in.
Restart any provider-link or two-factor sign-in already in progress during an
upgrade. An expired provider link returns to Settings so it can be started again.

Deleting the account, creating a personal access token or calendar feed link, and
approving a native device require the same confirmation. The server checks and
spends it in the transaction that performs the action, under the user lock that a
password change or session revocation also takes, so either of them ends an
unused confirmation first or waits for the action. A refused action keeps the
confirmation until it expires. A device confirmation is valid for that one request.
A sign-in completed in that browser after the device made its request also confirms
it, even for an account with a password. An earlier sign-in does not confirm it for
an account with a password; without one, any sign-in from the last five minutes
does. Leaving a request unapproved needs no confirmation. Personal access tokens, existing calendar
links and approved devices keep working without one. Inbound webhooks are created
with a write token, so they have no separate confirmation.

Creating an invitation for an Owner or Admin and creating a managed account need
the same confirmation. Without it the server returns 403, creates nothing, sends no
mail and leaves the invitation limit untouched. An invitation that is refused for
another reason keeps the confirmation until it expires. A managed account spends it
just before the account is created, so a later failure asks again. Member and
Viewer invitations and revoking an invitation need no confirmation. Closing either
dialog stops a request that was not sent yet. One the server already accepted stays:
the invitation is listed as pending, the account as a member. Reload tabs that were open during the upgrade.

Adding a notification channel or changing its destination or credentials requires
the same confirmation, including a test send that saves a changed configuration.
The server spends it with the channel change. An unchanged save or test, enabling,
disabling and deleting a channel need no confirmation. Browser and native device
push enrollment remain available for the current browser or device.

Raising an existing member to Admin or Owner, including Admin to Owner, needs the same
confirmation. It goes through `POST /api/membership/role`, which applies the rules of
every other role change and spends the confirmation in the transaction that changes
the role. Sync cannot carry a confirmation, so the server refuses a raise that arrives
there, whichever client sent it, and the member keeps the earlier role. A raise that an
older client queued while offline is refused the same way and appears under refused
edits. Lowering a role and changing between Member and Viewer need no confirmation and
still work offline. A raise needs a connection. The browser first waits until the server
has answered the edits queued in that browser, so that an older role change cannot undo
the raise, and sends nothing if that takes more than ten seconds. The Android and desktop apps cannot
confirm it and offer to open the browser instead.

Passkey enrollment checks the confirmation before issuing and before accepting
the WebAuthn challenge. Browser cookies carry the confirmation only to the
routes of the confirmed action, and only the hashes of their random secrets are stored.
Provider linking spends confirmation before leaving Ditero. The callback
uses the initiating session recorded in the sign-in flow and rechecks it
under the same user lock used for password changes and resets.
Under that lock, browser sign-in rechecks the verified password hash, passkey
or linked provider before creating a session. Two-factor management rechecks the
session it replaces, and finishing a sign-in challenge requires that the
challenge still be valid after any concurrent password change or reset.

Without a password, a recent browser sign-in also authorizes two-factor
management. Authenticated password checks share a burst of three attempts per
session and five per account across sessions, with one attempt replenished
every three minutes per session and every minute per account. The confirmation
endpoint also limits each account at one IPv4 address or IPv6 /64 to a burst of
five password attempts with one replenished every five minutes. A correct
password returns the attempt it reserved. These caps can still delay a
confirmation. Another client using the same session shares its allowance, and
several sessions can use the account allowance.

The rate-limit message offers **Sign out other sessions**. From an older
session, sign out and sign in again with your password and complete any second
factor. Use the button if confirmations are still rate-limited. Browser
session revocation requires a recent password sign-in in that browser, or a
recent existing-factor sign-in for an account without a password. It leaves
the confirmation rate limits in place.

Provider callback account-existence and registration-policy refusals share a neutral
code and omit the underlying description. Timing can still differ; allowed
verified-email registration can reveal admission through success versus refusal.
This does not claim to prevent every provider registration side channel.

Email sign-up returns HTTP 200 with `{"token":null,"user":null}` for both a
new account and an existing email when admission is allowed. Neither response
issues cookies or a session. Sign in separately with the account password;
verification mail is optional and SMTP is not required. Existing account details
and passwords are never changed by a duplicate sign-up.

Public email sign-up accepts only email, password and display name. Avatar,
callback, remember-me and extra fields are ignored; names are normalized and
validated before account lookup. New-account persistence failures return the
same neutral response, without cookies, under the same timing floor. The server
logs persistence failures, including underlying storage errors; operators must
monitor those logs and database health because a neutral response does not
confirm that an account was created. Internal managed-account creation retains
its explicit error handling.

Registration policy is checked before account lookup, including for existing
emails. Closed and invitation-only refusals keep their localized policy codes;
they reveal admission policy (including eligible email invitations), not whether
an account exists. First-account creation remains serialized in bootstrap mode.
Valid-password attempts hash a password on new, duplicate and policy-refused
paths, and HTTP sign-up responses have a common 500 ms minimum duration.
This is timing equalization, not a constant-time guarantee: database contention,
hashing or server overload beyond that floor can still produce different latency.
Optional verification mail reaches only newly created accounts; someone with
access to that mailbox or the mail infrastructure can observe delivery. Without
proof of mailbox ownership, SMTP-free registration cannot prevent an attacker
from creating an unused address and subsequently proving that creation by signing
in with their chosen password. Rate limits bound attempts; the neutral response
does not claim to eliminate that active registration side channel.

"Forgot your password?" on the sign-in page requests a reset link. The answer is
the same whether or not the address has an account, and a server without SMTP
refuses the request with an explanation instead. The mailed link always opens the
web reset page (`/reset-password`), also for Android and desktop users, whose
sign-in already runs in the system browser. The link works once and expires
after an hour. The page keeps the token out of browser history, sets the new
password, and then sends the user to sign in: the reset itself creates no
session.

A completed reset assumes the old password may be compromised. In one database
transaction with the token use and the password change, it:

- ends every session of the account, browser and native;
- revokes every personal access token and calendar feed link;
- deletes every passkey;
- unlinks every Google or other provider sign-in, keeping only the password;
- invalidates every other outstanding reset link and pending sign-in proof of the
  account, including two-factor challenges, trusted-device grants, email OTPs and
  magic links, and account-bound passkey and provider-link challenges;
- marks the account email verified, since redeeming the emailed token proves
  control of that mailbox, in the same transaction.

If any step fails, none of them happen and the link stays usable. A reset also
succeeds when there are no other credentials or sessions to revoke. A request
that was already authenticated before the reset committed can still finish
creating a credential, so review the lists after a reset if the account was
actively in use by someone else. The reset page
lists the kinds of credentials that were removed. Sync access ends within the
revocation bound described below: new Zero tokens and requests are refused
immediately and open subscriptions close at the next revalidation. A session
started with the new password is unaffected. A provider sign-in can link again
only when the server permits implicit account linking and the provider supplies
a matching verified email for the verified local account. A server that disables implicit linking requires an explicit link from a
new authenticated session; password reset does not override that policy.

A reset does not touch inbound webhooks or notification channel credentials,
which belong to lists and workspaces rather than to signing in, or workspace
membership and encryption keys. It also keeps two-factor authentication (TOTP and
backup codes). Removing it would let anyone who controls the mailbox defeat a
second factor the owner set up. The cost: someone who had the old password could
also have enrolled their own authenticator, and the owner is then asked for a
code they don't have. Once the reset commits, a saved sign-in challenge or trusted
device cannot bypass a fresh password and second-factor check. An attacker who
knows only the old password cannot finish that pending sign-in. Password sign-in
still needs the enrolled factor or operator recovery. An operator recovers the account
after verifying the owner out of band, by deleting the account's `two_factor` row
and setting `two_factor_enabled` to false for the user. After a reset, review
inbound webhooks and channel settings for anything you did not create.

A routine password change requires the current password. In the same transaction
as the update, it ends all previous browser and native sessions, revokes personal
access tokens and calendar feed links, and clears pending account-bound sign-in
proofs and reset links. A pending SAML link still requires its original session
and will be refused after a change or reset. The browser making the change
receives a new session cookie. A native device approval tied to a previous session must be started again.
Use a password reset to also revoke passkeys and linked providers when recovering
a potentially compromised account.

Browser sync tokens must name the account that opened the replica. A refresh for
another account leaves the original replica in the sign-in-required state and
never forwards that token to Zero. Member avatars load only from the app origin
or inline data URLs; other image URLs fall back to initials.

Android and desktop use explicit system-browser consent to obtain a device-bound
native session. The consent page shows a matching code, the age of the request and the
device name claimed by the requester. Allow a request only if the app on your own
device shows the same code and the same server address. The code alone does not protect
you if the app is connected to a hostile server. A link or code that someone sent you
is not evidence that the request is yours. If you know that your app is an
older version without a code, the server address must still match, and that app must
have opened the browser tab for this attempt. Credentials remain in native storage. After sign-out or session/device
revocation commits, subsequent HTTP requests (including Zero query and mutation
requests) reject the old session. Already-open Zero subscriptions revalidate through
`/api/zero/query` every 30 seconds in shipped Compose, AIO, Helm and Kustomize
configurations (`ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS=30`). They may receive new
rows until that check rejects the session and closes the connection. Allow for query
request and server scheduling latency beyond the 30-second interval; this is not an
instantaneous disconnect or a hard real-time deadline. Increasing or disabling the
interval lengthens that window. Previously synced or downloaded data cannot be erased.
There is no per-session server disconnect hook in the pinned Zero integration.
See [Native authentication](runbooks/native-authentication.md)
for the grant, device-session, and transport boundaries.

Invitations and managed-account admission require a shared workspace. Outstanding personal-workspace
invites cannot be redeemed or used to bypass registration restrictions. A personal workspace's
owner can remove legacy members, but cannot transfer its ownership or change membership roles.
Removing a member still requires key rotation before new encrypted uploads.
Membership removal works with the documented runtime grants, without database TEMP
privilege, and preserves assignment and notification cleanup in the same transaction.
Removal and leave abandon queued or leased task and workspace notifications,
expire pending, deferred and escalated reminders, and permanently revoke that member's inbound
webhooks. Rejoining does not reactivate old webhook secrets. A delivery already
handed to an external provider cannot be recalled. Remove a guardian's managed
accounts from the workspace before removing the guardian or leaving; membership
administration names those accounts and refuses the departure while their managed
memberships remain. Workspace administrators sync the managed-account markers
needed to apply the same refusal optimistically. Managed-account provisioning
locks and rechecks the guardian before adding shared membership, so it serializes
with guardian removal.

New invitation links carry their bearer in `/accept#token=...`, keeping it out of
HTTP request URLs and referrers. Preview uses `POST /api/invite/preview` with a JSON
`token` body and a non-cacheable response. Previously sent `?token=` links still
work; the accept page replaces that query field with a fragment after capture.
The first navigation of a legacy link can still reach request logs, so existing
logs and already-shared links remain sensitive.

Encrypted invites combine `token` and `e2e` fragment fields. The accept page moves
the encrypted key fragment into its existing tab cache, retaining only the bearer
fragment for authentication reloads and interrupted claim/grant/finalize recovery.
The AEAD binding and fallback key-request flow are unchanged. Treat the complete
link as a credential; fragments can still appear in browser history and copied links.

## Stored Secrets

TOTP seeds, backup codes, OAuth tokens, JWT private keys, and backend integration credentials use AES-256-GCM envelopes. A key fingerprint identifies rotation state without storing key material. PATs are high-entropy bearer tokens and are stored only as SHA-256 hashes.

Inbound webhook secrets are separate high-entropy bearer capabilities (`ditero_whk_` prefix), stored only as SHA-256 hashes and shown once. They are accepted only in the `Authorization` header, never in URLs, and cannot authenticate as personal access tokens. A webhook can only create tasks in its fixed list, with no assignees, labels, parents or reads. Each delivery revalidates the hook, live account, membership and list under row locks, so revocation, expiry, demotion, list moves and account deletion take effect for later requests, replays included. Authentication lookup is limited by row-level security to the presented hash; failures return fixed responses that do not reveal which check failed.

Set secrets directly or with the corresponding `_FILE` variable. When `_FILE` is used, the direct variable must be empty. Container secret files must be mounted into each service that reads them.

## Operator-Blind Attachments

Attachment content, thumbnails, filenames, declared media types, per-file data keys, and
workspace data keys are encrypted on the client. The server and blob store receive ciphertext
and cannot decrypt it. The server deliberately retains the parent reference, workspace, uploader,
key version, lifecycle state, observed byte counts, ciphertext hash, storage key, and timestamps;
those fields are required for authorization, quota enforcement, integrity checks, and garbage
collection. Task and comment text remain server-readable so sync, filters, and reminders work.
Notification payloads may contain the server-readable parent task title, but never a decrypted
attachment filename.
Attachment reads recheck current membership and return the same 404 response for
foreign and missing IDs, including thumbnails and native routes.

Any current workspace member, including a Viewer, may download committed files. After
enrollment or unlock, members automatically request a grant for an existing active workspace
key they lack. A current member who already holds that key fulfills the request while Ditero
is open, visible and unlocked, checking about every 15 seconds, or when they next open Ditero and
unlock encryption. A file selection waiting for that grant checks its request for up to ten
minutes and uploads once the key arrives, without a reload, to the workspace and task or comment
where it was picked. Moving elsewhere or reaching the time limit stops the wait and says so;
nothing is attached until you try again (pick the file again, or press Send again in a comment). Only Owners and Admins may provision or rotate
workspace keys; joining before encryption is provisioned does not change file-read access.

Each user has an X25519 identity keypair. The private key is wrapped independently under an
encryption-passphrase key and a recovery-code key. Each workspace and key version has a random
256-bit workspace data key, distributed to members with RFC 9180 HPKE base mode using
DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, and ChaCha20-Poly1305. Each attachment has a fresh
256-bit data-encryption key. These stored formats are versioned and context-bound:

| Protected value | Construction | Context binding |
| --- | --- | --- |
| Private key under passphrase | AES-256-GCM | `ditero:sk-pass:v1 \| userId` |
| Private key under recovery code | AES-256-GCM | `ditero:sk-recovery:v1 \| userId` |
| Private key on a remembered device | AES-256-GCM with a non-extractable local key | `ditero:sk-device:v1 \| userId \| deviceId` |
| Workspace data key for a member | RFC 9180 HPKE base mode | `ditero:wdk:v1 \| workspaceId \| keyVersion \| recipientUserId \| recipientPublicKeyFingerprint` |
| Attachment data key | AES-256-GCM | `ditero:dek:v1 \| workspaceId \| keyVersion \| attachmentId` |
| Filename or declared media type | AES-256-GCM | `ditero:meta:v1 \| attachmentId \| fieldName` |

The passphrase and recovery-code keys use Argon2id with independent 16-byte salts, NFC text
normalization, 64 MiB memory, three iterations, parallelism 1, and a 32-byte output. The purpose is
also included in the KDF input, so one wrap does not help attack the other. Changing the account
password does not change either E2E wrap.

File and thumbnail streams use separate AES-256-GCM keys derived with HKDF-SHA256 from the
attachment data key. Every segment binds the versioned stream header as additional data, and the
counter plus final flag form the 96-bit nonce. Downloads authenticate the complete stream before
exposing any plaintext to the user. In-memory downloads and previews have a 64 MiB cap.
Larger downloads use a user-selected file destination where the browser supports it: ciphertext
is staged in OPFS and fully authenticated in a first pass, then the same File snapshot is
decrypted again into the destination. No plaintext is staged in origin storage. A failed write
aborts the destination stream instead of committing a partial file.

### Client storage and active-origin risk

Checking "remember on this device" stores the private key encrypted in IndexedDB under a
non-extractable WebCrypto key. This weakens the protection provided by memory-only storage.
Same-origin code can decrypt the stored record and copy the reusable private identity key even
while the UI is locked. Remembering the device avoids repeated mobile passphrase prompts that train
users to choose weaker secrets. Confirmed sign-out and account deletion clear the record in the
browser performing the action. The server cannot remotely erase IndexedDB on another offline browser.

For offline unlock, the browser also saves the server's passphrase-wrapped identity and the
account's own workspace-key wraps and commitments in local storage, scoped to this server and
account. Unwrapped workspace keys stay in memory. A stolen device or browser profile lets someone
guess the passphrase offline using the saved wrap. Argon2id makes guesses more expensive. The
remembered-device option can open the identity without the passphrase on that device.

The browser locks keys after 15 minutes of inactivity by default and counts activity across open
tabs for the same account where the browser supports cross-tab messaging. An open page hides
private text when that time is over. A suspended tab does so when it wakes. Confirmed sign-out,
account deletion, switching accounts, and **Forget this device** clear the local wraps and the
remembered key. A valid identity response with a new public key also discards the old copy and
requires a new unlock. Refused or invalid identity responses lock the browser and keep the
saved keys. If an identity error locks an unlocked tab, that tab asks for the passphrase again
after it reconnects, even on a remembered device. Reloading can restore the remembered key.
A lost connection, including one that interrupts the response body, can use the saved copy
if the last identity check did not refuse access.
A temporary workspace-key list failure also leaves the verified identity eligible for offline
unlock when the connection drops. The app backs off until it can finish reconciling workspace keys.
During provisioning backoff, unlocking opens the workspace wraps from the last successful key list.
An HTTP 401, 403, or 404 from the identity or workspace-key list endpoint locks the browser.
A 401 while checking pending grants also locks it. A passphrase change keeps the remembered key.
The tab making a confirmed change stays unlocked and other tabs lock when they see the new wrap.
During invite enrollment and native sign-in approval, the browser pauses account actions while
it checks the signed-in account. It shows the check and retries failed requests. The invite
recovery code stays visible, and confirmation resumes once the check succeeds. A session check
times out after 15 seconds, including time spent waiting for the response body.

If the recovery save reply is lost or unclear, the app checks both wraps before finishing.
If it cannot verify the save, it keeps showing the replacement code and asks the user to keep
both codes. The user can retry or close the dialog. When the previous code still works, the
app explains this and returns to the reset form. If another device replaced the recovery code,
the app asks for that device's code.

An HTTP 401 from one of these key endpoints, including one sent by a sign-in proxy, disables
offline unlock until the browser verifies the account's session or identity again. A confirmed
missing session also disables offline unlock. Both cases keep the saved wraps and remembered key.
A valid workspace-key list replaces the saved workspace wraps, even when the list is empty. This removes
revoked workspace wraps while preserving the identity wrap and remembered key. A disconnected
device cannot learn that access has been removed. With the app shell cached, the reconnect screen
can unlock saved keys for the last signed-in account after a reload. Files that must be fetched
still need a connection. After **Forget this device**, unlock again while connected to save a
fresh copy.

Private workspaces are not available yet. The browser is ready to save their wrapped keys in a
separate entry with the same scope, so neither key list can overwrite the other. A failed request
for private keys, including an HTTP 401, 403 or 404, keeps the saved wraps and does not lock the
browser. A valid private key list decides which keys stay, even when it is empty. A new wrap for a
key this device already has replaces the saved one only after it opens. Until the next unlock both
are kept. If it does not open, the saved one stays. Everything above that clears the local wraps
clears this entry too.

The browser is also ready to show the saved private lists while the server cannot be reached. They
are to appear below the connection notice, for reading only, after an unlock has opened a saved
private key of the last signed-in account. The app then opens the synced copy on this device without
contacting the sync server, and says when that copy may be incomplete. Locking takes the text off the
page at once. When the server answers again, the app checks the account, closes that copy, and opens
the same one again to sync it, with the edits that wait in it. A browser reports a failed certificate
check in the same way as a lost connection, so the saved lists can open then too. They send nothing
to that server.

Before the app accepts the first private edit in a browser, it is to save a marker in local storage
that holds only the account ID. If the browser refuses the marker, the app refuses the edit. Signing
out and **Forget this device** keep the marker, because edits can still wait on the device. When the
server does not offer private workspaces, the app does not sync while another open tab can still
make private edits, and offers a retry, because the server's refusal would discard them. On a device
with the marker it also looks for waiting private edits first, and does not sync if it finds one or
cannot tell. If the browser does not let the marker be read, only an edit that is found stops the
sync. Without the marker the saved data is not searched.

If the browser refuses to remove the saved keys, the site's storage settings can clear them.
Android and desktop use their existing key storage and bridges. They still
need a connection to discover the identity on startup, and their lock timer
still counts from unlock.

The browser also keeps a plaintext copy of the account's synced data (tasks, notes, comments,
lists, member names) in IndexedDB so the app works offline. Signing out from Settings, switching
accounts from an invite or a device approval, and deleting the account remove that copy from the
current browser and close the account's other open tabs. In a native app only the copy for the
connected server is removed. If the browser refuses local storage, the copy is only in the memory of
the open page and is removed in the same way.

Some data can stay behind. If edits have not reached the server, signing out from Settings asks
whether to keep or delete them; keeping them leaves the copy on the device, readable to anyone who
can use that browser profile, even after the account signs in there again and the edits sync. Sign
out once more to remove it. The invite and device-approval switches do not ask and always keep
unsynced edits. Edits left by an older version of Ditero or in a damaged local copy can be kept but
no longer sync. A damaged copy stays until it is deleted from the notice Ditero shows or on
sign-out. The copy also stays if another tab does not save and close in time, or if the browser
refuses the removal; Ditero shows a notice when that happens. Over plain HTTP the browser cannot
tell whether a tab that does not respond is still open, so close other tabs first. An expired or
remotely revoked session keeps the synced data and queued edits. It disables offline key unlock
until the account signs in again. Clear the site data on a shared device you can no longer sign in to.

A device-registry entry or session revocation is not cryptographic revocation. A compromised E2E
identity must be replaced and every held workspace-key wrap moved to the new identity. Rotation
after workspace-member removal protects future uploads only. A removed member may retain old keys
or plaintext already downloaded, and Ditero cannot claw either back.

The hosted web client cannot defend against its own origin serving modified JavaScript that
captures a passphrase or plaintext while the keyring is unlocked. HPKE also provides no
out-of-band identity authentication: a malicious server can substitute a recipient public key and
receive a future grant. Public-key fingerprint verification is deferred.

### Irrecoverable states and account deletion

There is no administrator escrow or server-side reset. Losing both the encryption passphrase and
recovery code is permanent unless a remembered browser can still open the files. If every holder
of a workspace key is gone, the existing encrypted files are permanently unreadable. Database and
blob backups do not change that unless they also restore a usable member identity and that member
still has its passphrase, recovery code, or remembered browser. See
[E2E Key Loss](runbooks/e2e-key-loss.md).

Account deletion moves personal attachments into the retention-aware deletion path and preserves
shared-workspace attachments for remaining members. A sole shared-workspace owner must transfer
ownership first. Deletion requires the confirmation described under
[Authentication](#authentication). Deleting the last member able to open shared encrypted files requires an explicit
key-loss acknowledgement. The account is tombstoned rather than physically removed so shared
history can retain stable author references; credentials, sessions, memberships, private settings,
notification data, and E2E key material are removed. See
[Attachment Storage](runbooks/attachment-storage.md).

Deleting an account associated with a private workspace requires a version of
Ditero that supports private workspaces. Identity replacement also requires a
supporting version when the identity holds keys to a private workspace.

Because the server cannot inspect plaintext, it cannot scan attachments for malware. Passive
raster previews are decoded and re-encoded in the client; SVG and HTML are never rendered inline.
No external human cryptographer has reviewed this implementation. Independent review remains a
release requirement for `v1.0.0`.

## Refused Edits

When the server refuses a new or changed task, comment, list, folder, label, view,
dashboard, template or workspace, it keeps the text fields of that edit in the
`refused_edit` table so that the author can read, copy and dismiss the text. The row is
written in the transaction that records the refusal. It holds the account, the Zero
client and mutation IDs, the name of the action, a reason code and the time.
The server's error message is never stored, and
neither it nor the text is written to the log by this feature. Raising a member to Admin or
Owner without a confirmation leaves a row with the same details and no text. It names
neither the member nor the role. Other refused actions leave no row.

Row level security and the `/api/refused-edits` routes limit reading and dismissing to the
author. Other members, including workspace owners, have no access. The text is readable to
whoever can read the database or its dumps, like task content. The table is not in the Zero
publication. A list that a browser has loaded stays in memory only.

Rows are removed when the author dismisses them, after 30 days by an hourly job, or with the
account. An edit above 256 KiB, or one that would take the account past 100 kept texts or
4 MiB, is listed without its text. Past 1,000 rows per account nothing more is recorded.
Refused role changes are counted apart, up to 20 per account, so they never displace text.
Data exports do not include these rows; see
[Data export](runbooks/data-portability.md#other-export-exclusions).

Private workspaces are not available yet. For a refused edit in one, the row holds the
text as the browser sealed it, so neither the server nor a dump can read it. The browser
opens it only while the account's encryption is unlocked, keeps it in memory, and drops it
when it locks or the account loses the workspace key. It opens even if the task or list is gone.
Dismissing it deletes it, as above.

The Android and desktop apps do not show this list yet. They still report that an edit was
refused, and its text can be read by signing in with a browser.

## Database Roles

Bundled PostgreSQL creates:

- `ditero_migrator`: owns schemas and runs migrations.
- `ditero_runtime`: handles application traffic and cannot bypass RLS.
- `postgres`: remains the Zero replication/administration connection in the bundled stack.

Production startup fails if the runtime role is a superuser, has `BYPASSRLS`, or belongs to the owner of `user_secret`.

## Notification Egress And ntfy Topics

Notification channel URLs are supplied by users, so every outbound send goes through `safeFetch`.

**Address policy.** Each DNS answer for the target host is checked before the request. Anything that is not a public unicast address is refused unless an operator explicitly allows it. Some ranges are never allowable, no matter what is configured: loopback, `0.0.0.0/8`, link-local `169.254.0.0/16` (which covers cloud instance metadata), CGNAT `100.64.0.0/10`, multicast, limited broadcast, IPv6 loopback/unspecified/link-local/multicast, and the IPv6 transition encodings (`64:ff9b::/96`, `64:ff9b:1::/48`, `2001::/32`, `2002::/16`) that can hide a private IPv4 payload inside an apparently-unicast literal. URL credentials and non-HTTP(S) protocols are refused outright, redirects are not followed, and responses are size-capped.

**Transport policy.** Notification-channel public targets require HTTPS and port 80 or 443. Only
operator-allowlisted private targets may use HTTP or other ports. The private
allowlist grants every instance user access to those listeners; HTTP provides no
transport encryption. Each DNS answer must satisfy both policies. Discord and
Slack webhook configuration additionally requires HTTPS on the default port.

**Widening it.** `DITERO_NOTIFY_ALLOWED_PRIVATE_CIDRS` takes a comma-separated CIDR list and is empty by default. It can re-enable RFC1918 space and IPv6 unique-local (`fc00::/7`) — the legitimate case, an ntfy server on your own LAN. It cannot re-enable any range in the never-allowed list above, and a `/0` entry is rejected at boot because it would remove the boundary entirely.

Widening this is the operator's decision and the operator's risk. Every CIDR listed becomes reachable from any URL any user of the instance can save. On a multi-user instance that is an SSRF primitive into your internal network, granted to everyone who can reach the settings page. List the narrowest prefix that covers your ntfy host, never a whole site range.

**DNS pinning.** `safeFetch` uses Node-compatible HTTP/HTTPS requests with a custom
DNS lookup that returns only the validated address. It retains the original host
for certificate validation and sends SNI only for DNS names, not IP literals.
The transport does not resolve the hostname a second time during connection.

**ntfy topics are a shared secret, and a weak one.** An ntfy topic is unauthenticated and guessable by default: knowing the name is the whole access control. Ditero's acknowledge link is a bearer credential with a 24-hour life, delivered into that topic. Anyone who can read the topic can therefore complete tasks and log habit occurrences on behalf of the recipient, in a workspace they hold no membership in. This is intrinsic to how ntfy works, not a defect in Ditero, which is precisely why it has to be stated. Use a long random topic name, configure an ntfy access token, and prefer an ntfy server that requires authentication for both publish and subscribe. Treat a leaked topic as a leaked credential and rotate it.

**Channel credentials at rest.** Secret fields in `notification_channel.config`,
including tokens, webhook URLs, and signing secrets, use AES-256-GCM envelopes under
`DITERO_ENCRYPTION_KEY`. Public destination fields remain readable. Reads return
masked placeholders, and writes restore masked secrets only from the caller's own
row. New writes use a `ditero:channel:v2:` envelope that authenticates the owner,
channel kind and field. Submitted ciphertext is encrypted as literal credential
text and never adopted. Legacy plaintext and unbound envelopes remain readable;
`security:encrypt-channel-configs` upgrades them under row locks. A decryption
failure is a hard error. Rotation requires the channel-config
re-encryption step in [Field-Key Rotation](runbooks/key-rotation.md) before retiring
the old key.

Email destinations must redeem a verification capability before either fan-out
or delivery permits notification mail. An address change clears verification and
invalidates old links transactionally. Verification and scheduled mail share a
persistent per-user token bucket (20 successful sends, refilling one per minute),
in addition to the test-send limit. Exhaustion defers queued mail without spending
a delivery attempt; failed SMTP sends do not consume mail capacity. SMTP acceptance alone does not verify an email channel.

## Acknowledge Capabilities

The public ack route is unauthenticated and cross-origin by necessity — the button is pressed by a push client with no session, sometimes from a third-party web UI. The token in the URL is the only credential. It is 32 random bytes, stored only as a SHA-256 hash, bound to one reminder, one recipient, and one action, single-use, and expired 24 hours after minting. A fresh capability is minted per delivery attempt and expired or consumed rows are pruned by the worker.

Redemption consumes before it validates, so a guessed token cannot be retried with a corrected binding. Every rejection class — unknown, expired, already consumed, wrong recipient, wrong action, denied completion — returns one identical response, padded to a fixed minimum duration so response time is not an oracle. The route is rate limited per client address, resolved through `DITERO_TRUSTED_PROXIES`.

## Transport And Proxying

Terminate TLS at the application or a trusted reverse proxy. Set `BETTER_AUTH_URL` to the public HTTPS origin and list proxy CIDRs in `DITERO_TRUSTED_PROXIES`. Do not trust forwarding headers from arbitrary peers. See [Trusted Proxy](runbooks/trusted-proxy.md).

## Release Gates

CI runs lint, type checks, unit, integration, browser, accessibility, container, dependency, secret, misconfiguration, and static-analysis checks. Releases additionally scan built images for high and critical findings, publish an SBOM, attest provenance, and sign image digests.

Report vulnerabilities through the private process in [SECURITY.md](../SECURITY.md).

## Leaving a workspace

In Members, open your own row menu and choose Leave workspace. Personal
workspaces cannot be left. A sole shared-workspace owner must grant another
member the Owner role before leaving. Confirmation explains the loss of access,
assignment removal, retained authored content, and file-key rotation requirement.
Leaving uses the same transaction as owner-initiated member removal: affected
notification activation is blocked, ownership is reassigned to a remaining owner,
and the workspace is marked as requiring key rotation. Previously downloaded
files cannot be revoked.

## Email invitation confirmation

On closed instances and after bootstrap, email/password registration through an
email invitation requires its token and the same normalized address. The accept
page carries the token from the invitation link; entering an invited address on
the ordinary registration page does not admit an account. Preview shows a masked
address, so enter the full invited address yourself.

When `DITERO_SMTP_HOST` is configured, an email-bound invitation grants membership
only after the account's email is verified. The accept page can send a single-use
confirmation link valid for 15 minutes. Keep the original invitation tab open.
The emailed link only verifies your address: sign in to the same account, confirm,
then return to the original invitation tab and choose Join. If you closed that
tab, reopen the original invitation link. The email carries no invitation token
or encrypted key fragment, and confirmation never creates membership or consumes
the invitation. The original tab retains the fragment for the encrypted grant.
Sends are limited to one per minute per invitation/address; resending keeps earlier valid
links usable. Accounts already verified skip this step. Mail delivery is detached
and failures are logged. A broken configured SMTP service must be repaired before
unverified invitees can join; account sign-in and global email verification policy
remain unchanged. Provider sign-ups still require a provider-verified address.
Invite mailbox proof verifies the account address; notification destinations
still require their own channel confirmation.

Without SMTP, membership still requires the invitation token and an account with
the matching address. The server cannot prove mailbox control in this mode, so a
leaked email invitation link can grant its role to someone who registers that
address. Share links privately and configure SMTP when mailbox confirmation is
required. Android and desktop invitation links use the same HTTPS accept page.
