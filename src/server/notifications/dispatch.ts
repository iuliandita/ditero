// Send side of the outbox. This is the SendFn the worker injects: it resolves
// the recipient's channel config, mints the ack capability, and hands a
// rendered payload to the channel adapter. It never throws -- the worker
// classifies a ProviderResult, and a rejection would be flattened into an
// untyped transport error that loses the permanent/retryable distinction.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as tables from "../../db/schema.ts";
import type { Locale } from "../../domain/locale.ts";
import type { ChannelKind } from "../../domain/notification-channel.ts";
import { hasPrivateMutationId, isPrivateId } from "../../domain/private-id.ts";
import { notify_assign_body } from "../../paraglide/messages/notify_assign_body.js";
import { notify_key_grant_body } from "../../paraglide/messages/notify_key_grant_body.js";
import { notify_mention_body } from "../../paraglide/messages/notify_mention_body.js";
import { notify_overdue_body } from "../../paraglide/messages/notify_overdue_body.js";
import { notify_overdue_body_due } from "../../paraglide/messages/notify_overdue_body_due.js";
import { notify_reminder_body } from "../../paraglide/messages/notify_reminder_body.js";
import {
	channelKeyRing,
	decryptChannelConfig,
} from "../../security/channel-config.ts";
import type { FieldKeyRing } from "../../security/field-encryption.ts";
import type { safeFetch } from "../../security/safe-http.ts";
import type { Network } from "../client-ip.ts";
import {
	type PushConfiguration,
	pushConfiguration,
} from "../native-push/contracts.ts";
import { localeFromPref } from "../recipient-locale.ts";
import { discordAdapter } from "./adapters/discord.ts";
import { emailAdapter } from "./adapters/email.ts";
import { ntfyAdapter } from "./adapters/ntfy.ts";
import { slackAdapter } from "./adapters/slack.ts";
import { telegramAdapter } from "./adapters/telegram.ts";
import type { ChannelAdapter, ChannelPayload } from "./adapters/types.ts";
import { permanent } from "./adapters/types.ts";
import {
	ACK_ACTION,
	ACK_PATH,
	ACK_TTL_MS,
	ackToken,
	hashAckToken,
} from "./capability.ts";
import { deliveryRefusal } from "./delivery-authority.ts";
import { EmailBudgetExhausted, withEmailBudget } from "./email-budget.ts";
import { createNativeDelivery } from "./native-delivery.ts";
import type { OutboxRow, SendFn } from "./worker.ts";

type Database = NodePgDatabase<typeof tables>;

// The `kind` literal is what is load-bearing: unknown payloads fail closed as
// permanently undeliverable rather than rendering an empty notification.
// Deliberately loose otherwise -- the producers carry fields this does not
// read, and rejecting them would couple the two sides for no gain.
const reminderPayloadSchema = z
	.object({
		kind: z.literal("reminder"),
		taskTitle: z.string(),
		occurrenceAt: z.string(),
		urgent: z.boolean().optional(),
		// Never fatal to the render: a payload carrying a locale of the wrong
		// shape must still be delivered, in en.
		locale: z.string().optional().catch(undefined),
	})
	.loose();

// Event notifications (assignment, mention, overdue). They carry no reminder,
// so they are never urgent and never get an ack action.
const eventPayloadSchema = z
	.object({
		kind: z.enum(["assign", "mention", "overdue"]),
		taskTitle: z.string(),
		dueAt: z.string().optional(),
		locale: z.string().optional().catch(undefined),
	})
	.loose();

// A key grant waiting on this member (design 8.1). It carries a workspace name
// and nothing else -- no wrap, no commitment, no public key -- because this row
// is rendered by five channel adapters and lands in ntfy servers, Telegram,
// Discord, Slack and mail spools. It has no task, which is why it cannot reuse
// the event schema above.
const keyGrantPayloadSchema = z
	.object({
		kind: z.literal("key_grant"),
		workspaceName: z.string(),
		locale: z.string().optional().catch(undefined),
	})
	.loose();

// A function, not a constant map: every render takes the recipient's locale
// explicitly. Reading Paraglide's ambient locale here would be process-global
// state shared by concurrent sends, and a module-scope render would freeze one
// language for the lifetime of the process.
function eventBody(
	kind: "assign" | "mention" | "overdue",
	dueAt: string | undefined,
	locale: Locale,
): string {
	if (kind === "assign") return notify_assign_body({}, { locale });
	if (kind === "mention") return notify_mention_body({}, { locale });
	return dueAt
		? notify_overdue_body_due({ due: dueAt }, { locale })
		: notify_overdue_body({}, { locale });
}

export type DispatchDeps = {
	database: Database;
	allowedPrivateCIDRs: readonly Network[];
	deadlineMs: number;
	// Absolute origin the ack link is built from, validated at construction.
	// Null disables the ack action entirely rather than emitting a relative URL
	// no push client can follow.
	ackBaseUrl: string | null;
	nativeConfiguration?: PushConfiguration;
	adapters?: Partial<Record<ChannelKind, ChannelAdapter>>;
	fetch?: typeof safeFetch;
};

const DEFAULT_ADAPTERS: Partial<Record<ChannelKind, ChannelAdapter>> = {
	ntfy: ntfyAdapter,
	telegram: telegramAdapter,
	discord: discordAdapter,
	slack: slackAdapter,
	email: emailAdapter,
};

export function renderPayload(
	raw: unknown,
): Omit<ChannelPayload, "ackUrl"> | null {
	if (hasPrivateMutationId(raw)) return null;
	const reminder = reminderPayloadSchema.safeParse(raw);
	if (reminder.success) {
		// A row enqueued before the locale was carried, or one carrying an
		// unsupported value, renders in en -- the one fallback there is.
		const locale = localeFromPref(reminder.data.locale);
		return {
			title: reminder.data.taskTitle,
			body: notify_reminder_body(
				{ when: reminder.data.occurrenceAt },
				{ locale },
			),
			urgent: reminder.data.urgent === true,
			locale,
		};
	}
	const keyGrant = keyGrantPayloadSchema.safeParse(raw);
	if (keyGrant.success) {
		const locale = localeFromPref(keyGrant.data.locale);
		return {
			title: keyGrant.data.workspaceName,
			body: notify_key_grant_body({}, { locale }),
			urgent: false,
			locale,
		};
	}
	const event = eventPayloadSchema.safeParse(raw);
	if (!event.success) return null;
	const locale = localeFromPref(event.data.locale);
	return {
		title: event.data.taskTitle,
		body: eventBody(
			event.data.kind,
			event.data.kind === "overdue" ? event.data.dueAt : undefined,
			locale,
		),
		urgent: false,
		locale,
	};
}

async function loadChannelConfig(
	database: Database,
	userId: string,
	kind: ChannelKind,
	ring: FieldKeyRing | null,
): Promise<{ config: unknown; confirmed: boolean } | null> {
	const rows = await database
		.select({
			config: tables.notificationChannel.config,
			ackVerifiedAt: tables.notificationChannel.ackVerifiedAt,
		})
		.from(tables.notificationChannel)
		.where(
			and(
				eq(tables.notificationChannel.userId, userId),
				eq(tables.notificationChannel.kind, kind),
				eq(tables.notificationChannel.enabled, true),
			),
		)
		.limit(1);
	if (rows.length === 0) return null;
	// Single decrypt point for the send path: the adapters receive cleartext and
	// nothing else in the pipeline reads this column.
	return {
		confirmed: kind !== "email" || rows[0].ackVerifiedAt !== null,
		config: decryptChannelConfig(
			kind,
			rows[0].config as Record<string, unknown>,
			ring,
			userId,
		),
	};
}

// Minted here rather than at enqueue (C21): the outbox payload is retained for
// up to 30 days, and a raw token in plaintext JSONB for that window defeats the
// hash-only storage rule. A retry mints a fresh capability; earlier ones stay
// valid until expiry, which is harmless because every one of them is bound to
// the same reminder, recipient and action, so any of them acking is correct.
async function mintAckUrl(
	database: Database,
	row: OutboxRow,
	ackBaseUrl: string | null,
): Promise<string | null> {
	// ack_capability.reminder_state_id is notNull and event rows (Task 14) carry
	// no reminder, so those get no ack action rather than a constraint violation.
	if (row.reminderStateId === null || ackBaseUrl === null) return null;
	const token = ackToken();
	await database.transaction(async (tx) => {
		// The insert's foreign keys otherwise lock the reminder before the user.
		const [recipient] = await tx
			.select({ id: tables.user.id })
			.from(tables.user)
			.where(eq(tables.user.id, row.recipientUserId))
			.for("key share");
		if (!recipient)
			throw new Error("acknowledgement recipient no longer exists");
		await tx.insert(tables.ackCapability).values({
			id: randomUUID(),
			tokenHash: hashAckToken(token),
			reminderStateId: row.reminderStateId,
			recipientUserId: row.recipientUserId,
			action: ACK_ACTION,
			expiresAt: new Date(Date.now() + ACK_TTL_MS),
		});
	});
	return `${ackBaseUrl.replace(/\/+$/, "")}${ACK_PATH}/${token}`;
}

export function createSendFn(deps: DispatchDeps): SendFn {
	const adapters = deps.adapters ?? DEFAULT_ADAPTERS;
	// Derived once: the ring is HKDF work per key and the send path is hot.
	const ring = channelKeyRing();
	const nativeDelivery = createNativeDelivery(
		deps.database,
		ring,
		deps.nativeConfiguration ?? pushConfiguration(),
	);
	// Fail at construction, not per notification: a malformed origin would
	// otherwise mint unfollowable ack links for every reminder, silently.
	if (deps.ackBaseUrl !== null) {
		try {
			new URL(deps.ackBaseUrl);
		} catch {
			throw new Error(
				`dispatch: ackBaseUrl must be an absolute URL, got "${deps.ackBaseUrl}"`,
			);
		}
	}
	return async (row: OutboxRow, signal: AbortSignal) => {
		try {
			if (isPrivateId(row.reminderStateId) || hasPrivateMutationId(row.payload))
				return permanent("dispatch: notification authority unavailable");
			if (row.channelKind === "nativepush")
				return await nativeDelivery(row, {
					allowedPrivateCIDRs: deps.allowedPrivateCIDRs,
					deadlineMs: deps.deadlineMs,
					signal,
					fetch: deps.fetch,
				});
			const adapter = adapters[row.channelKind];
			// Permanent, not retryable: neither a missing adapter nor a channel the
			// user has since deleted or disabled resolves itself on a retry.
			if (!adapter) {
				return permanent(`dispatch: no adapter for channel ${row.channelKind}`);
			}
			const payload = renderPayload(row.payload);
			if (!payload) {
				return permanent(`dispatch: unrenderable payload on row ${row.id}`);
			}
			const channel = await loadChannelConfig(
				deps.database,
				row.recipientUserId,
				row.channelKind,
				ring,
			);
			if (channel === null) {
				return permanent(
					`dispatch: ${row.channelKind} channel is not configured or is disabled`,
				);
			}
			if (!channel.confirmed)
				return {
					ok: false,
					status: 409,
					errorCode: "email_unconfirmed",
					error:
						"email: recipient confirmation required; queued mail discarded",
				};
			const send = async () => {
				const refusal = await deliveryRefusal(deps.database, row);
				if (refusal) return refusal;
				const ackUrl = await mintAckUrl(deps.database, row, deps.ackBaseUrl);
				if (ackUrl) {
					const recheck = await deliveryRefusal(deps.database, row);
					if (recheck) return recheck;
				}
				return await adapter.send(
					channel.config,
					{ ...payload, ackUrl },
					{
						allowedPrivateCIDRs: deps.allowedPrivateCIDRs,
						deadlineMs: deps.deadlineMs,
						signal,
						fetch: deps.fetch,
					},
				);
			};
			return row.channelKind === "email"
				? await withEmailBudget(deps.database, row.recipientUserId, send)
				: await send();
		} catch (error) {
			if (error instanceof EmailBudgetExhausted)
				return {
					ok: false,
					errorCode: "email_budget",
					error: "email: notification mail budget exhausted",
				};
			// An adapter that breaks its never-throw contract, or a failed
			// capability insert, must not strand the row in `sending` until its
			// lease expires.
			return {
				ok: false,
				error: `dispatch: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
	};
}
