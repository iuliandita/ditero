// Domain schema: workspace / membership / list / task.
// The `user` table is owned by Better Auth (see ./auth-schema); domain FKs point at it.
import { relations, sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	foreignKey,
	index,
	integer,
	json,
	jsonb,
	pgEnum,
	pgPolicy,
	pgSchema,
	pgTable,
	primaryKey,
	smallint,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type {
	AccountSetupOutcome,
	AccountSetupReceipt,
} from "../domain/account-setup.ts";
import type { AccountSetupGeneratedIds } from "../domain/account-setup-storage.ts";
import type { Locale } from "../domain/locale.ts";
import { CHANNEL_ERROR_CODES } from "../domain/notification-retry.ts";
import { session, user } from "./auth-schema.ts";
import {
	optionalSealedField,
	privateRowId,
	scopeIds,
	sealedField,
	standardIds,
} from "./private-checks.ts";

export * from "./auth-schema.ts";

export const personalAccessToken = pgTable(
	"personal_access_token",
	{
		id: uuid("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		tokenHash: text("token_hash").notNull().unique(),
		hint: text("hint").notNull(),
		access: text("access").$type<"read" | "write">().notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
	},
	(t) => [
		index("personal_access_token_user_idx").on(t.userId),
		check(
			"personal_access_token_access",
			sql`${t.access} in ('read', 'write')`,
		),
		check(
			"personal_access_token_name",
			sql`char_length(${t.name}) between 1 and 80`,
		),
		check(
			"personal_access_token_expiry",
			sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '365 days'`,
		),
		pgPolicy("personal_access_token_owner", {
			for: "all",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		// Authentication can see only the row matching the presented secret's hash.
		pgPolicy("personal_access_token_authenticate", {
			for: "select",
			using: sql`${t.tokenHash} = current_setting('ditero.pat_hash', true)`,
		}),
	],
).enableRLS();

export const calendarFeed = pgTable(
	"calendar_feed",
	{
		id: uuid("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		listId: text("list_id")
			.notNull()
			.references(() => list.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		secretHash: text("secret_hash").notNull().unique(),
		hint: text("hint").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
	},
	(t) => [
		index("calendar_feed_user_idx").on(t.userId),
		index("calendar_feed_list_idx").on(t.listId),
		index("calendar_feed_workspace_idx").on(t.workspaceId),
		check("calendar_feed_name", sql`char_length(${t.name}) between 1 and 80`),
		check("calendar_feed_hash", sql`${t.secretHash} ~ '^[0-9a-f]{64}$'`),
		check(
			"calendar_feed_expiry",
			sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '365 days'`,
		),
		pgPolicy("calendar_feed_owner", {
			for: "all",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("calendar_feed_authenticate", {
			for: "select",
			using: sql`${t.secretHash} = current_setting('ditero.calendar_feed_hash', true)`,
		}),
	],
).enableRLS();

export const inboundWebhook = pgTable(
	"inbound_webhook",
	{
		id: uuid("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		listId: text("list_id")
			.notNull()
			.references(() => list.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		secretHash: text("secret_hash").notNull().unique(),
		hint: text("hint").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
	},
	(t) => [
		index("inbound_webhook_user_idx").on(t.userId),
		index("inbound_webhook_list_idx").on(t.listId),
		index("inbound_webhook_workspace_idx").on(t.workspaceId),
		check("inbound_webhook_name", sql`char_length(${t.name}) between 1 and 80`),
		check("inbound_webhook_hash", sql`${t.secretHash} ~ '^[0-9a-f]{64}$'`),
		check(
			"inbound_webhook_expiry",
			sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '365 days'`,
		),
		pgPolicy("inbound_webhook_owner", {
			for: "all",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("inbound_webhook_authenticate", {
			for: "select",
			using: sql`${t.secretHash} = current_setting('ditero.webhook_hash', true)`,
		}),
		pgPolicy("inbound_webhook_membership_cleanup_read", {
			for: "select",
			using: sql`current_setting('ditero.activation_scope', true) = 'membership-remove'
			and ${t.userId} = current_setting('ditero.removal_target', true)
			and exists (select 1 from membership m join "user" u on u.id=m.user_id
			where m.workspace_id=${t.workspaceId} and m.user_id=current_setting('ditero.user_id', true)
			and m.role in ('owner','admin') and u.deleted_at is null)`,
		}),
		pgPolicy("inbound_webhook_membership_cleanup_revoke", {
			for: "update",
			using: sql`current_setting('ditero.activation_scope', true) = 'membership-remove'
			and ${t.userId} = current_setting('ditero.removal_target', true)
			and exists (select 1 from membership m join "user" u on u.id=m.user_id
			where m.workspace_id=${t.workspaceId} and m.user_id=current_setting('ditero.user_id', true)
			and m.role in ('owner','admin') and u.deleted_at is null)`,
			withCheck: sql`${t.revokedAt} is not null
			and current_setting('ditero.activation_scope', true) = 'membership-remove'
			and ${t.userId} = current_setting('ditero.removal_target', true)
			and exists (select 1 from membership m join "user" u on u.id=m.user_id
			where m.workspace_id=${t.workspaceId} and m.user_id=current_setting('ditero.user_id', true)
			and m.role in ('owner','admin') and u.deleted_at is null)`,
		}),
	],
).enableRLS();

export const publicApiRequest = pgTable(
	"public_api_request",
	{
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		requestId: uuid("request_id").notNull(),
		requestHash: text("request_hash").notNull(),
		// Retain original receipts after resource deletion.
		resourceKind: text("resource_kind")
			.$type<"task" | "list" | "folder" | "comment">()
			.notNull()
			.default("task"),
		taskId: text("task_id"),
		taskSnapshot: jsonb("task_snapshot"),
		listId: text("list_id"),
		listSnapshot: jsonb("list_snapshot"),
		folderId: text("folder_id"),
		folderSnapshot: jsonb("folder_snapshot"),
		commentId: text("comment_id"),
		commentSnapshot: jsonb("comment_snapshot"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.userId, t.requestId] }),
		check(
			"public_api_request_resource",
			sql`(
			(
			(${t.resourceKind} = 'task' and ${t.taskId} is not null
			 and ${t.listId} is null and ${t.listSnapshot} is null)
			or (${t.resourceKind} = 'list' and ${t.taskId} is null
			 and ${t.taskSnapshot} is null and ${t.listId} is not null and ${t.listSnapshot} is not null
			 and coalesce(jsonb_typeof(${t.listSnapshot}) = 'object'
			 and jsonb_typeof(${t.listSnapshot}->'id') = 'string'
			 and ${t.listSnapshot}->>'id' = ${t.listId}, false))
			) and ${t.folderId} is null and ${t.folderSnapshot} is null
			or (${t.resourceKind} = 'folder' and ${t.taskId} is null and ${t.taskSnapshot} is null
			 and ${t.listId} is null and ${t.listSnapshot} is null
			 and ${t.folderId} is not null and ${t.folderSnapshot} is not null
			 and coalesce(jsonb_typeof(${t.folderSnapshot}) = 'object'
			 and jsonb_typeof(${t.folderSnapshot}->'id') = 'string'
			 and ${t.folderSnapshot}->>'id' = ${t.folderId}, false))
) and ${t.commentId} is null and ${t.commentSnapshot} is null
or (${t.resourceKind} = 'comment' and ${t.commentId} is not null and ${t.commentSnapshot} is not null
 and ${t.taskId} is null and ${t.taskSnapshot} is null and ${t.listId} is null and ${t.listSnapshot} is null
 and ${t.folderId} is null and ${t.folderSnapshot} is null)
		`,
		),
		check(
			"public_api_request_task_snapshot",
			sql`${t.taskSnapshot} is null or coalesce(
 ${t.resourceKind} = 'task' and octet_length(${t.taskSnapshot}::text) <= 262144
 and jsonb_typeof(${t.taskSnapshot}) = 'object'
 and ${t.taskSnapshot}->>'kind' = 'task-place-ack'
 and jsonb_typeof(${t.taskSnapshot}->'originalWorkspaceId') = 'string'
 and jsonb_typeof(${t.taskSnapshot}->'originalListId') = 'string'
 and jsonb_typeof(${t.taskSnapshot}->'movedChildren') = 'number'
 and case when jsonb_typeof(${t.taskSnapshot}->'movedChildren') = 'number' then (${t.taskSnapshot}->>'movedChildren')::numeric between 0 and 9007199254740991 and (${t.taskSnapshot}->>'movedChildren')::numeric = trunc((${t.taskSnapshot}->>'movedChildren')::numeric) else false end
 and jsonb_typeof(${t.taskSnapshot}->'snapshot') = 'object'
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,task}') = 'object'
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,list}') = 'object'
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,version}') = 'number'
 and ${t.taskSnapshot}#>>'{snapshot,version}' = '1'
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,task,taskId}') = 'string'
 and ${t.taskSnapshot}#>>'{snapshot,task,taskId}' = ${t.taskId}
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,sortKey}') = 'string'
 and length(${t.taskSnapshot}#>>'{snapshot,sortKey}') between 2 and 256
 and jsonb_typeof(${t.taskSnapshot}#>'{snapshot,parentId}') in ('string','null')
 and ${t.taskSnapshot}#>>'{snapshot,task,listId}' = ${t.taskSnapshot}#>>'{snapshot,list,id}'
 and ${t.taskSnapshot}#>>'{snapshot,task,workspaceId}' = ${t.taskSnapshot}->>'originalWorkspaceId'
 and ${t.taskSnapshot}#>>'{snapshot,list,workspaceId}' = ${t.taskSnapshot}->>'originalWorkspaceId', false)`,
		),
		check(
			"public_api_request_comment_snapshot",
			sql`${t.commentSnapshot} is null or coalesce(
 ${t.resourceKind} = 'comment' and octet_length(${t.commentSnapshot}::text) <= 262144
 and jsonb_typeof(${t.commentSnapshot}) = 'object'
 and ${t.commentSnapshot}->>'kind' in ('comment-create-ack','comment-update-ack','comment-delete-ack')
 and jsonb_typeof(${t.commentSnapshot}->'originalWorkspaceId') = 'string'
 and jsonb_typeof(${t.commentSnapshot}->'originalListId') = 'string'
 and jsonb_typeof(${t.commentSnapshot}->'originalTaskId') = 'string'
 and length(${t.commentSnapshot}->>'originalWorkspaceId') between 1 and 256
 and length(${t.commentSnapshot}->>'originalListId') between 1 and 256
 and length(${t.commentSnapshot}->>'originalTaskId') between 1 and 256
 and jsonb_typeof(${t.commentSnapshot}->'snapshot') = 'object'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,version}') = 'number'
 and ${t.commentSnapshot}#>>'{snapshot,version}' = '1'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,commentId}') = 'string'
 and ${t.commentSnapshot}#>>'{snapshot,commentId}' = ${t.commentId}
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,workspaceId}') = 'string'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,listId}') = 'string'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,taskId}') = 'string'
 and ${t.commentSnapshot}#>>'{snapshot,workspaceId}' = ${t.commentSnapshot}->>'originalWorkspaceId'
 and ${t.commentSnapshot}#>>'{snapshot,listId}' = ${t.commentSnapshot}->>'originalListId'
 and ${t.commentSnapshot}#>>'{snapshot,taskId}' = ${t.commentSnapshot}->>'originalTaskId'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,authorId}') in ('string','null')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,createdAt}') = 'string'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,editedAt}') in ('string','null')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,importedAt}') in ('string','null')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,provenanceRedactedAt}') in ('string','null')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,historicalAuthorKind}') in ('string','null')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,historicalAuthorName}') in ('string','null')
 and ((${t.commentSnapshot}->>'kind' in ('comment-create-ack','comment-update-ack')
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,body}') = 'string' and not (${t.commentSnapshot} ? 'deleted'))
 or (${t.commentSnapshot}->>'kind' = 'comment-delete-ack'
 and ${t.commentSnapshot}->'deleted' = 'true'::jsonb
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,body}') = 'object'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,body,sha256}') = 'string'
 and ${t.commentSnapshot}#>>'{snapshot,body,sha256}' ~ '^[a-f0-9]{64}$'
 and jsonb_typeof(${t.commentSnapshot}#>'{snapshot,body,utf8Bytes}') = 'number'
 and case when jsonb_typeof(${t.commentSnapshot}#>'{snapshot,body,utf8Bytes}') = 'number'
 then (${t.commentSnapshot}#>>'{snapshot,body,utf8Bytes}')::numeric between 0 and 9007199254740991
 and (${t.commentSnapshot}#>>'{snapshot,body,utf8Bytes}')::numeric = trunc((${t.commentSnapshot}#>>'{snapshot,body,utf8Bytes}')::numeric) else false end)), false)`,
		),
		pgPolicy("public_api_request_read", {
			for: "select",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("public_api_request_insert", {
			for: "insert",
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("public_api_request_delete", {
			for: "delete",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
	],
).enableRLS();

export const roleEnum = pgEnum("role", ["owner", "admin", "member", "viewer"]);
export const workspaceKindEnum = pgEnum("workspace_kind", [
	"personal",
	"shared",
]);
export const listKindEnum = pgEnum("list_kind", [
	"tasks",
	"shopping",
	"checklist",
	"project",
	"habits",
]);
export const completedDisplayEnum = pgEnum("completed_display", [
	"sink",
	"keep",
	"hide",
]);
export const attachmentStateEnum = pgEnum("attachment_state", [
	"reserved",
	"uploading",
	"committed",
	"aborted",
	"deleting",
]);
export const attachmentParentEnum = pgEnum("attachment_parent", [
	"task",
	"comment",
	"list",
]);
export const templateKindEnum = pgEnum("template_kind", ["list", "task"]);
export const importHistoryCollectionEnum = pgEnum("import_history_collection", [
	"comments",
	"templates",
	"completionEvents",
]);
export const inviteStatusEnum = pgEnum("invite_status", [
	"pending",
	"accepted",
	"revoked",
]);
export const attachKindEnum = pgEnum("attach_kind", ["assign", "mention"]);
export const viewScopeEnum = pgEnum("view_scope", ["personal", "workspace"]);
export const keymapProfileEnum = pgEnum("keymap_profile", ["default", "vim"]);
export const habitLogStatusEnum = pgEnum("habit_log_status", [
	"done",
	"skipped",
]);
export const focusKindEnum = pgEnum("focus_kind", ["work", "break"]);
export const dashboardScopeEnum = pgEnum("dashboard_scope", [
	"personal",
	"workspace",
]);
export const channelKindEnum = pgEnum("channel_kind", [
	"ntfy",
	"telegram",
	"discord",
	"slack",
	"email",
]);
// Native registrations are server-only targets, never configurable channels.
export const outboxDeliveryKindEnum = pgEnum("outbox_delivery_kind", [
	...channelKindEnum.enumValues,
	"nativepush",
]);
// Enum, not text: the column is Zero-synced, and a text column would let a
// provider error body (credentials and all) reach every client of that user.
// Values live in domain/notification-retry.ts with the mapping that produces
// them, so the two cannot drift.
export const channelErrorCodeEnum = pgEnum(
	"channel_error_code",
	CHANNEL_ERROR_CODES,
);
export const reminderStatusEnum = pgEnum("reminder_status", [
	"pending",
	"deferred",
	"acked",
	"escalated",
	"failed",
	"expired",
]);
export const outboxStatusEnum = pgEnum("outbox_status", [
	"queued",
	"sending",
	"sent",
	"failed",
	"abandoned",
]);

export const workspace = pgTable(
	"workspace",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		ownerId: text("owner_id")
			.notNull()
			.references(() => user.id),
		kind: workspaceKindEnum("kind").notNull().default("shared"),
		// Set atomically when a member is removed, cleared when the next WDK
		// version is minted and granted. While set, the server refuses attachment
		// reserves here: the removed member still holds the current key.
		rotationRequired: boolean("rotation_required").notNull().default(false),
	},
	(t) => [
		scopeIds(
			"workspace",
			[t.id],
			sql`
			${privateRowId(t.id)} and ${t.kind} = 'shared'
			and ${sealedField(t.name, "workspace.name")}
		`,
		),
		uniqueIndex("workspace_personal_owner")
			.on(t.ownerId)
			.where(sql`${t.kind} = 'personal'`),
	],
);

export const membership = pgTable(
	"membership",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		role: roleEnum("role").notNull().default("member"),
	},
	(t) => [
		scopeIds(
			"membership",
			[t.id, t.workspaceId],
			sql`
			${privateRowId(t.id)} and ${t.id} = ${t.workspaceId} and ${t.role} = 'owner'
		`,
		),
		unique("membership_user_workspace").on(t.userId, t.workspaceId),
	],
);

// A relationship-free sync projection; canonical membership remains authoritative.
// The table owner is trusted for maintenance, just as it is trusted for DDL.
export const workspaceAccessScope = pgTable(
	"workspace_access_scope",
	{
		id: text("id")
			.primaryKey()
			.references(() => membership.id, { onDelete: "cascade" }),
		userId: text("user_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
	},
	(t) => [
		scopeIds(
			"workspace_access_scope",
			[t.id, t.workspaceId],
			sql`
			${privateRowId(t.id)} and ${t.id} = ${t.workspaceId}
		`,
		),
		index("workspace_access_scope_user_id_idx").on(t.userId),
		pgPolicy("workspace_access_scope_own_select", {
			for: "select",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("workspace_access_scope_owner_maintenance", {
			for: "all",
			using: sql`current_user = pg_catalog.pg_get_userbyid((SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.workspace_access_scope'::pg_catalog.regclass))`,
			withCheck: sql`current_user = pg_catalog.pg_get_userbyid((SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.workspace_access_scope'::pg_catalog.regclass))`,
		}),
	],
).enableRLS();

export const folder = pgTable(
	"folder",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		name: text("name").notNull(),
		sortKey: text("sort_key").notNull(),
	},
	(t) => [standardIds("folder", t.id, t.workspaceId)],
);

export const list = pgTable(
	"list",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		ownerId: text("owner_id")
			.notNull()
			.references(() => user.id),
		title: text("title").notNull(),
		kind: listKindEnum("kind").notNull().default("tasks"),
		icon: text("icon"), // null -> per-kind default (icon-map.ts)
		folderId: text("folder_id").references(() => folder.id),
		sortKey: text("sort_key").notNull(),
		completedDisplay: completedDisplayEnum("completed_display")
			.notNull()
			.default("sink"),
	},
	(t) => [
		// Zero copies indexes into its replica. Without this one and
		// task_list_id_idx, each task sync query reads every task on the server.
		index("list_workspace_id_idx").on(t.workspaceId),
		scopeIds(
			"list",
			[t.id, t.workspaceId, t.folderId],
			sql`
			${privateRowId(t.id)} and ${privateRowId(t.workspaceId)}
			and ${t.folderId} is null and ${t.icon} is null
			and ${sealedField(t.title, "list.title")}
		`,
		),
	],
);

export const attachment = pgTable(
	"attachment",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		parentKind: attachmentParentEnum("parent_kind").notNull(),
		parentId: text("parent_id").notNull(),
		// Rotation is forward-only: old rows keep their WDK version, while
		// members retain the corresponding keyring entry.
		keyVersion: integer("key_version").notNull(),
		state: attachmentStateEnum("state").notNull().default("reserved"),
		// Both values are DEK-encrypted because names and types can disclose the
		// file's contents just as readily as the blob itself.
		filenameCiphertext: text("filename_ciphertext").notNull(),
		contentTypeCiphertext: text("content_type_ciphertext").notNull(),
		dekWrapped: text("dek_wrapped").notNull(),
		// These remain server-readable for quota enforcement and integrity.
		declaredBytes: bigint("declared_bytes", { mode: "number" }).notNull(),
		observedBytes: bigint("observed_bytes", { mode: "number" }),
		ciphertextSha256: text("ciphertext_sha256"),
		thumbnailDeclaredBytes: bigint("thumbnail_declared_bytes", {
			mode: "number",
		}),
		thumbnailObservedBytes: bigint("thumbnail_observed_bytes", {
			mode: "number",
		}),
		thumbnailCiphertextSha256: text("thumbnail_ciphertext_sha256"),
		storageKey: text("storage_key").notNull(),
		thumbnailStorageKey: text("thumbnail_storage_key"),
		uploadToken: text("upload_token"),
		gcRetryAt: timestamp("gc_retry_at", { withTimezone: true }),
		uploadedBy: text("uploaded_by")
			.notNull()
			.references(() => user.id),
		reservationExpiresAt: timestamp("reservation_expires_at", {
			withTimezone: true,
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		committedAt: timestamp("committed_at", { withTimezone: true }),
		deletedAt: timestamp("deleted_at", { withTimezone: true }),
	},
	(t) => [
		standardIds("attachment", t.id, t.workspaceId, t.parentId),
		index("attachment_parent").on(t.parentKind, t.parentId),
		index("attachment_sweep").on(t.state, t.reservationExpiresAt),
		index("attachment_delete_sweep").on(t.state, t.deletedAt),
	],
);

export const task = pgTable(
	"task",
	{
		id: text("id").primaryKey(),
		listId: text("list_id")
			.notNull()
			.references(() => list.id),
		title: text("title").notNull(),
		done: boolean("done").notNull().default(false),
		hasImportActivation: boolean("has_import_activation")
			.notNull()
			.default(false),
		notes: text("notes"),
		dueAt: timestamp("due_at", { withTimezone: true }),
		dueAllDay: boolean("due_all_day").notNull().default(false),
		priority: smallint("priority").notNull().default(0), // 0 none, 1 low, 2 med, 3 high
		completedAt: timestamp("completed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true }),
		sortKey: text("sort_key").notNull(),
		parentId: text("parent_id"), // 1 level deep, mutator-enforced
		quantity: text("quantity"), // shopping extras, nullable on all kinds
		unit: text("unit"),
		category: text("category"),
		rrule: text("rrule"), // null => non-recurring; RFC 5545 RRULE
		recurrenceAnchorAt: timestamp("recurrence_anchor_at", {
			withTimezone: true,
		}),
		recurrenceConsumed: integer("recurrence_consumed"),
		recurrenceRelative: boolean("recurrence_relative").notNull().default(false), // true => next due from completion, not schedule
		reminderTime: text("reminder_time"), // "HH:MM" local, nullable
		repeatEveryMin: smallint("repeat_every_min"), // escalation repeat interval; null => inherit user-level default
		maxRepeats: smallint("max_repeats"), // escalation repeat cap; null => inherit user-level default
		fallbackUserId: text("fallback_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		urgent: boolean("urgent").notNull().default(false),
	},
	(t) => [
		index("task_list_id_idx").on(t.listId),
		scopeIds(
			"task",
			[t.id, t.listId, t.parentId],
			sql`
			${privateRowId(t.id)} and ${privateRowId(t.listId)}
			and (${t.parentId} is null or ${privateRowId(t.parentId)})
			and ${sealedField(t.title, "task.title")}
			and ${optionalSealedField(t.notes, "task.notes")}
			and ${optionalSealedField(t.category, "task.category")}
			and ${optionalSealedField(t.quantity, "task.quantity")}
			and ${optionalSealedField(t.unit, "task.unit")}
			and ${t.priority} between 0 and 3 and not ${t.hasImportActivation}
			and ${t.fallbackUserId} is null and ${t.reminderTime} is null
			and ${t.repeatEveryMin} is null and ${t.maxRepeats} is null and not ${t.urgent}
		`,
		),
		foreignKey({
			columns: [t.parentId],
			foreignColumns: [t.id],
			name: "task_parent_fk",
		}),
		check(
			"task_recurrence_state",
			sql`(${t.recurrenceAnchorAt} is null and ${t.recurrenceConsumed} is null) or (${t.recurrenceAnchorAt} is not null and ${t.recurrenceConsumed} is not null and ${t.recurrenceConsumed} >= 0)`,
		),
	],
);

// Stable, server-only source namespace. A migration seeds the single row before
// enabling FORCE RLS; exports read it inside their existing read-only snapshot.
export const portabilityIdentity = pgTable(
	"portability_identity",
	{
		id: integer("id").primaryKey(),
		namespace: uuid("namespace").notNull(),
	},
	(t) => [check("portability_identity_singleton", sql`${t.id} = 1`)],
);

export const taskCompletionEvent = pgTable(
	"task_completion_event",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		actorUserId: text("actor_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "no action" }),
		recordedAt: timestamp("recorded_at", {
			withTimezone: true,
			precision: 3,
		}).notNull(),
		origin: text("origin")
			.$type<"member_mutation" | "capability_recipient">()
			.notNull(),
		action: text("action")
			.$type<"complete" | "reopen" | "skip" | "habit_set" | "habit_unlog">()
			.notNull(),
		beforeDueAt: timestamp("before_due_at", {
			withTimezone: true,
			precision: 3,
		}),
		beforeDueAllDay: boolean("before_due_all_day"),
		beforeDone: boolean("before_done"),
		afterDueAt: timestamp("after_due_at", {
			withTimezone: true,
			precision: 3,
		}),
		afterDone: boolean("after_done"),
		habitDate: text("habit_date"),
		beforeHabitStatus: habitLogStatusEnum("before_habit_status"),
		afterHabitStatus: habitLogStatusEnum("after_habit_status"),
	},
	(t) => [
		index("task_completion_event_page_idx").on(
			t.taskId,
			t.recordedAt.desc(),
			t.id.desc(),
		),
		index("task_completion_event_actor_idx").on(t.actorUserId),
		check(
			"task_completion_event_id_uuid",
			sql`${t.id} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
		),
		check(
			"task_completion_event_origin",
			sql`${t.origin} in ('member_mutation', 'capability_recipient')`,
		),
		check(
			"task_completion_event_payload",
			sql`(
				(${t.action} in ('complete', 'reopen', 'skip')
					and ${t.beforeDueAllDay} is not null
					and ${t.beforeDone} is not null
					and ${t.afterDone} is not null
					and ${t.habitDate} is null
					and ${t.beforeHabitStatus} is null
					and ${t.afterHabitStatus} is null)
				or (${t.action} in ('habit_set', 'habit_unlog')
					and ${t.habitDate} is not null
					and ${t.beforeDueAt} is null
					and ${t.beforeDueAllDay} is null
					and ${t.beforeDone} is null
					and ${t.afterDueAt} is null
					and ${t.afterDone} is null)
			)`,
		),
		check(
			"task_completion_event_transition",
			sql`(
				(${t.action} = 'complete' and ${t.beforeDone} = false)
				or (${t.action} = 'reopen' and ${t.beforeDone} = true and ${t.afterDone} = false)
				or (${t.action} = 'skip' and ${t.afterDueAt} is not null
					and (${t.afterDone} = false or (${t.beforeDone} = false and ${t.afterDone} = true
						and (${t.beforeDueAt} is null or ${t.afterDueAt} is not distinct from ${t.beforeDueAt}))))
				or (${t.action} = 'habit_set' and ${t.afterHabitStatus} is not null
					and ${t.afterHabitStatus} is distinct from ${t.beforeHabitStatus})
				or (${t.action} = 'habit_unlog' and ${t.beforeHabitStatus} is not null
					and ${t.afterHabitStatus} is null)
			)`,
		),
		check(
			"task_completion_event_habit_date",
			sql`${t.habitDate} is null or ${t.habitDate} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
		),
	],
);

export const importedCompletionEvent = pgTable(
	"imported_completion_event",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		sourceNamespace: uuid("source_namespace").notNull(),
		sourceRowId: text("source_row_id").notNull(),
		occurredAt: timestamp("occurred_at", {
			withTimezone: true,
			precision: 3,
		}).notNull(),
		ingestedAt: timestamp("ingested_at", { withTimezone: true, precision: 3 })
			.defaultNow()
			.notNull(),
		actorKind: text("actor_kind").$type<"source_claim" | "unknown">().notNull(),
		actorNamespace: uuid("actor_namespace"),
		actorPrincipalId: text("actor_principal_id"),
		actorName: text("actor_name"),
		originKind: text("origin_kind")
			.$type<"source_claim" | "unknown">()
			.notNull(),
		originMechanism: text("origin_mechanism").$type<
			"member_mutation" | "capability_recipient"
		>(),
		originLabel: text("origin_label"),
		provenanceRedactedAt: timestamp("provenance_redacted_at", {
			withTimezone: true,
			precision: 3,
		}),
		action: text("action")
			.$type<"complete" | "reopen" | "skip" | "habit_set" | "habit_unlog">()
			.notNull(),
		beforeDueAt: timestamp("before_due_at", {
			withTimezone: true,
			precision: 3,
		}),
		beforeDueAllDay: boolean("before_due_all_day"),
		beforeDone: boolean("before_done"),
		afterDueAt: timestamp("after_due_at", { withTimezone: true, precision: 3 }),
		afterDone: boolean("after_done"),
		habitDate: text("habit_date"),
		beforeHabitStatus: habitLogStatusEnum("before_habit_status"),
		afterHabitStatus: habitLogStatusEnum("after_habit_status"),
	},
	(t) => [
		index("imported_completion_event_page_idx").on(
			t.taskId,
			t.occurredAt.desc(),
			t.id.desc(),
		),
		check("imported_completion_event_id_nonempty", sql`length(${t.id}) > 0`),
		check(
			"imported_completion_event_actor",
			sql`(
			(${t.actorKind} = 'source_claim' and ${t.actorNamespace} is not null)
			or (${t.actorKind} = 'unknown' and ${t.actorNamespace} is null and ${t.actorPrincipalId} is null and ${t.actorName} is null)
		)`,
		),
		check(
			"imported_completion_event_origin",
			sql`(
			(${t.originKind} = 'source_claim' and (${t.originMechanism} is null or ${t.originMechanism} in ('member_mutation', 'capability_recipient')))
			or (${t.originKind} = 'unknown' and ${t.originMechanism} is null and ${t.originLabel} is null)
		)`,
		),
		check(
			"imported_completion_event_redaction",
			sql`${t.provenanceRedactedAt} is null or (${t.actorKind} = 'unknown' and ${t.originKind} = 'unknown')`,
		),
		check(
			"imported_completion_event_claim_length",
			sql`(${t.actorName} is null or char_length(${t.actorName}) <= 512) and (${t.originLabel} is null or char_length(${t.originLabel}) <= 128)`,
		),
		check(
			"imported_completion_event_payload",
			sql`(
			(${t.action} in ('complete', 'reopen', 'skip') and ${t.beforeDueAllDay} is not null and ${t.beforeDone} is not null and ${t.afterDone} is not null and ${t.habitDate} is null and ${t.beforeHabitStatus} is null and ${t.afterHabitStatus} is null)
			or (${t.action} in ('habit_set', 'habit_unlog') and ${t.habitDate} is not null and ${t.beforeDueAt} is null and ${t.beforeDueAllDay} is null and ${t.beforeDone} is null and ${t.afterDueAt} is null and ${t.afterDone} is null)
		)`,
		),
		check(
			"imported_completion_event_transition",
			sql`(
			(${t.action} = 'complete' and ${t.beforeDone} = false)
			or (${t.action} = 'reopen' and ${t.beforeDone} = true and ${t.afterDone} = false)
			or (${t.action} = 'skip' and ${t.afterDueAt} is not null
				and (${t.afterDone} = false or (${t.beforeDone} = false and ${t.afterDone} = true
					and (${t.beforeDueAt} is null or ${t.afterDueAt} is not distinct from ${t.beforeDueAt}))))
			or (${t.action} = 'habit_set' and ${t.afterHabitStatus} is not null and ${t.afterHabitStatus} is distinct from ${t.beforeHabitStatus})
			or (${t.action} = 'habit_unlog' and ${t.beforeHabitStatus} is not null and ${t.afterHabitStatus} is null)
		)`,
		),
		check(
			"imported_completion_event_habit_date",
			sql`${t.habitDate} is null or ${t.habitDate} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
		),
	],
);

// Server-only replay identity. No content, job, parent, source, or account FK:
// deletion leaves a tombstone that prevents resurrection on later imports.
export const importHistoryLedger = pgTable(
	"import_history_ledger",
	{
		id: text("id").primaryKey(),
		collection: importHistoryCollectionEnum("collection").notNull(),
		targetParentId: text("target_parent_id").notNull(),
		sourceNamespace: uuid("source_namespace").notNull(),
		sourceRowId: text("source_row_id").notNull(),
		sourceRowIdSha256: text("source_row_id_sha256").notNull(),
		targetId: text("target_id").notNull(),
		contentDigest: text("content_digest").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, precision: 3 })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		unique("import_history_ledger_source").on(
			t.collection,
			t.targetParentId,
			t.sourceNamespace,
			t.sourceRowIdSha256,
		),
		unique("import_history_ledger_target").on(t.collection, t.targetId),
		check("import_history_ledger_id_nonempty", sql`length(${t.id}) > 0`),
		check(
			"import_history_ledger_parent_nonempty",
			sql`length(${t.targetParentId}) > 0`,
		),
		check(
			"import_history_ledger_target_nonempty",
			sql`length(${t.targetId}) > 0`,
		),
		check(
			"import_history_ledger_source_hash",
			sql`${t.sourceRowIdSha256} = encode(sha256(convert_to(${t.sourceRowId}, 'UTF8')), 'hex')`,
		),
		check(
			"import_history_ledger_digest",
			sql`${t.contentDigest} ~ '^[0-9a-f]{64}$'`,
		),
	],
);

export const importHistoryRedaction = pgTable("import_history_redaction", {
	ledgerId: text("ledger_id")
		.primaryKey()
		.references(() => importHistoryLedger.id),
	redactedAt: timestamp("redacted_at", { withTimezone: true, precision: 3 })
		.defaultNow()
		.notNull(),
});

export const label = pgTable(
	"label",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		name: text("name").notNull(),
		color: text("color").notNull().default("gray"),
	},
	(t) => [
		standardIds("label", t.id, t.workspaceId),
		unique("label_workspace_name").on(t.workspaceId, t.name),
	],
);

export const taskLabel = pgTable(
	"task_label",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		labelId: text("label_id")
			.notNull()
			.references(() => label.id, { onDelete: "cascade" }),
	},
	(t) => [
		standardIds("task_label", t.id, t.taskId, t.labelId),
		unique("task_label_pair").on(t.taskId, t.labelId),
		index("task_label_label_id_idx").on(t.labelId),
	],
);

export const template = pgTable(
	"template",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		kind: templateKindEnum("kind").notNull(),
		name: text("name").notNull(),
		icon: text("icon"),
		content: jsonb("content").notNull(), // TemplateContent snapshot (src/domain/template.ts)
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id),
		sourceNamespace: uuid("source_namespace"),
		sourceRowId: text("source_row_id"),
		historicalCreatorKind: text("historical_creator_kind").$type<
			"source_claim" | "unknown"
		>(),
		historicalCreatorNamespace: uuid("historical_creator_namespace"),
		historicalCreatorPrincipalId: text("historical_creator_principal_id"),
		historicalCreatorName: text("historical_creator_name"),
		importedAt: timestamp("imported_at", { withTimezone: true, precision: 3 }),
		provenanceRedactedAt: timestamp("provenance_redacted_at", {
			withTimezone: true,
			precision: 3,
		}),
	},
	(t) => [
		standardIds("template", t.id, t.workspaceId),
		check(
			"template_provenance",
			sql`(
		(${t.sourceNamespace} is null and ${t.sourceRowId} is null and ${t.historicalCreatorKind} is null and ${t.historicalCreatorNamespace} is null and ${t.historicalCreatorPrincipalId} is null and ${t.historicalCreatorName} is null and ${t.importedAt} is null and ${t.provenanceRedactedAt} is null)
		or (${t.sourceNamespace} is not null and ${t.sourceRowId} is not null and ${t.historicalCreatorKind} is not null and ${t.importedAt} is not null
			and ((${t.historicalCreatorKind} = 'source_claim' and ${t.historicalCreatorNamespace} is not null)
				or (${t.historicalCreatorKind} = 'unknown' and ${t.historicalCreatorNamespace} is null and ${t.historicalCreatorPrincipalId} is null and ${t.historicalCreatorName} is null))
			and (${t.provenanceRedactedAt} is null or ${t.historicalCreatorKind} = 'unknown'))
	)`,
		),
		check(
			"template_historical_creator_name_length",
			sql`${t.historicalCreatorName} is null or char_length(${t.historicalCreatorName}) <= 512`,
		),
	],
);

export const invite = pgTable(
	"invite",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id),
		role: roleEnum("role").notNull().default("member"), // role the redeemer receives
		email: text("email"), // null => open link/code invite
		token: text("token").notNull(), // unguessable (uuid v4); redeem key
		status: inviteStatusEnum("status").notNull().default("pending"),
		expiresAt: timestamp("expires_at", { withTimezone: true }), // null => no expiry
		maxUses: smallint("max_uses"), // null => unlimited (link/code)
		uses: smallint("uses").notNull().default(0),
		// A short-lived, single-use email invite may reserve its seat before
		// redemption while the client enrolls and durably stores its workspace-key
		// wrap. The ordinary accept path ignores claimed invites so it cannot race
		// that two-phase flow and consume the token before the wrap lands.
		claimedBy: text("claimed_by").references(() => user.id, {
			onDelete: "set null",
		}),
		claimedAt: timestamp("claimed_at", { withTimezone: true }),
		attachTaskId: text("attach_task_id").references(() => task.id, {
			onDelete: "set null",
		}),
		attachKind: attachKindEnum("attach_kind"), // set iff attachTaskId set
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		standardIds("invite", t.id, t.workspaceId, t.attachTaskId),
		uniqueIndex("invite_token").on(t.token),
	],
);

export const taskAssignee = pgTable(
	"task_assignee",
	{
		id: text("id").primaryKey(), // deterministic `taskId:userId`
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(t) => [
		standardIds("task_assignee", t.id, t.taskId),
		unique("task_assignee_pair").on(t.taskId, t.userId),
	],
);

export const comment = pgTable(
	"comment",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		authorId: text("author_id").references(() => user.id),
		body: text("body").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		editedAt: timestamp("edited_at", { withTimezone: true }),
		sourceNamespace: uuid("source_namespace"),
		sourceRowId: text("source_row_id"),
		historicalAuthorKind: text("historical_author_kind").$type<
			"source_claim" | "unknown"
		>(),
		historicalAuthorNamespace: uuid("historical_author_namespace"),
		historicalAuthorPrincipalId: text("historical_author_principal_id"),
		historicalAuthorName: text("historical_author_name"),
		importedAt: timestamp("imported_at", { withTimezone: true, precision: 3 }),
		provenanceRedactedAt: timestamp("provenance_redacted_at", {
			withTimezone: true,
			precision: 3,
		}),
	},
	(t) => [
		standardIds("comment", t.id, t.taskId),
		check(
			"comment_provenance",
			sql`(
		(${t.authorId} is not null and ${t.sourceNamespace} is null and ${t.sourceRowId} is null and ${t.historicalAuthorKind} is null and ${t.historicalAuthorNamespace} is null and ${t.historicalAuthorPrincipalId} is null and ${t.historicalAuthorName} is null and ${t.importedAt} is null and ${t.provenanceRedactedAt} is null)
		or (${t.authorId} is null and ${t.sourceNamespace} is not null and ${t.sourceRowId} is not null and ${t.historicalAuthorKind} is not null and ${t.importedAt} is not null
			and ((${t.historicalAuthorKind} = 'source_claim' and ${t.historicalAuthorNamespace} is not null)
				or (${t.historicalAuthorKind} = 'unknown' and ${t.historicalAuthorNamespace} is null and ${t.historicalAuthorPrincipalId} is null and ${t.historicalAuthorName} is null))
			and (${t.provenanceRedactedAt} is null or ${t.historicalAuthorKind} = 'unknown'))
	)`,
		),
		check(
			"comment_historical_author_name_length",
			sql`${t.historicalAuthorName} is null or char_length(${t.historicalAuthorName}) <= 512`,
		),
	],
);

export const managedAccount = pgTable("managed_account", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.unique()
		.references(() => user.id, { onDelete: "cascade" }), // the kid
	guardianId: text("guardian_id")
		.notNull()
		.references(() => user.id),
	restricted: boolean("restricted").notNull().default(true),
	createdAt: timestamp("created_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const view = pgTable(
	"view",
	{
		id: text("id").primaryKey(),
		ownerId: text("owner_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// null => personal / cross-workspace view; set => workspace-shared
		workspaceId: text("workspace_id").references(() => workspace.id),
		name: text("name").notNull(),
		icon: text("icon"),
		scope: viewScopeEnum("scope").notNull().default("personal"),
		filter: jsonb("filter").notNull(), // FilterGroup AST (src/domain/view-filter.ts, later task)
		display: jsonb("display").notNull(), // ViewDisplay (src/domain/view-filter.ts, later task)
		sortKey: text("sort_key").notNull(), // fractional sort-key for sidebar order (matches folder/list/task)
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [standardIds("view", t.id, t.workspaceId)],
);

export const accountSetup = pgTable(
	"account_setup",
	{
		id: text("id")
			.primaryKey()
			.references(() => user.id, { onDelete: "cascade" }),
		outcome: text("outcome")
			.$type<AccountSetupOutcome>()
			.notNull()
			.default("pending"),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
		catalogVersion: integer("catalog_version"),
		locale: text("locale").$type<Locale>(),
		latestReceipt: jsonb("latest_receipt").$type<AccountSetupReceipt>(),
		generatedIds: jsonb("generated_ids").$type<AccountSetupGeneratedIds>(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		check(
			"account_setup_revision",
			sql`${t.revision} between 0 and 9007199254740991`,
		),
		check(
			"account_setup_state",
			sql`coalesce(
 (${t.outcome} in ('pending','legacy') and ${t.revision}=0 and ${t.catalogVersion} is null and ${t.locale} is null and ${t.latestReceipt} is null and ${t.generatedIds} is null)
 or (${t.outcome} in ('completed','custom','skipped') and ${t.revision}>0 and ${t.catalogVersion}=1 and ${t.locale} in ('en','de','es','fr','ro','ar')
 and jsonb_typeof(${t.latestReceipt})='object' and octet_length(${t.latestReceipt}::text)<=4096
 and ${t.latestReceipt}->'outcome'=to_jsonb(${t.outcome})
 and ${t.latestReceipt}->'revision'=to_jsonb(${t.revision})
 and jsonb_typeof(${t.latestReceipt}->'request')='object'
 and ${t.latestReceipt}#>'{request,catalogVersion}'=to_jsonb(${t.catalogVersion})
 and ${t.latestReceipt}#>'{request,locale}'=to_jsonb(${t.locale})
 and ${t.latestReceipt}#>'{request,expectedRevision}'=to_jsonb(${t.revision}-1)
 and jsonb_typeof(${t.latestReceipt}#>'{request,requestId}')='string'
 and ${t.latestReceipt}#>>'{request,requestId}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 and ((${t.outcome}='completed' and ${t.latestReceipt}#>>'{request,mode}' in ('basic','guided') and ${t.generatedIds} is not null)
 or (${t.outcome}='custom' and ${t.latestReceipt}#>>'{request,mode}'='custom' and ${t.generatedIds} is null)
 or (${t.outcome}='skipped' and ${t.latestReceipt}#>>'{request,mode}'='skip' and ${t.generatedIds} is null))),false)`,
		),
		check(
			"account_setup_generated_ids",
			sql`${t.generatedIds} is null or coalesce(
 jsonb_typeof(${t.generatedIds})='object' and octet_length(${t.generatedIds}::text)<=4096
 and ${t.generatedIds}->'version'='1'::jsonb
 and jsonb_typeof(${t.generatedIds}->'workspaceId')='string'
 and ${t.generatedIds}->>'workspaceId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 and case when jsonb_typeof(${t.generatedIds}->'listIds')='array' then jsonb_array_length(${t.generatedIds}->'listIds')<=3 else false end
 and case when jsonb_typeof(${t.generatedIds}->'taskIds')='array' then jsonb_array_length(${t.generatedIds}->'taskIds')<=24 else false end
 and case when jsonb_typeof(${t.generatedIds}->'panelIds')='array' then jsonb_array_length(${t.generatedIds}->'panelIds')<=2 else false end
 and (jsonb_typeof(${t.generatedIds}->'dashboardId')='null' or (jsonb_typeof(${t.generatedIds}->'dashboardId')='string' and ${t.generatedIds}->>'dashboardId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')),false)`,
		),
		pgPolicy("account_setup_owner_select", {
			for: "select",
			using: sql`${t.id}=current_setting('ditero.user_id',true)`,
		}),
		pgPolicy("account_setup_owner_insert", {
			for: "insert",
			withCheck: sql`${t.id}=current_setting('ditero.user_id',true)`,
		}),
		pgPolicy("account_setup_owner_update", {
			for: "update",
			using: sql`${t.id}=current_setting('ditero.user_id',true)`,
			withCheck: sql`${t.id}=current_setting('ditero.user_id',true)`,
		}),
	],
).enableRLS();

export const userPref = pgTable("user_pref", {
	// id === userId (one row per user)
	id: text("id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	keymap: jsonb("keymap").notNull().default(sql`'{}'::jsonb`), // Record<commandId, binding[]>
	keymapProfile: keymapProfileEnum("keymap_profile")
		.notNull()
		.default("default"),
	homeViewRef: text("home_view_ref"), // built-in id ("today"...) or view.id; null => "today"
	pinnedViews: jsonb("pinned_views").notNull().default(sql`'[]'::jsonb`), // ordered refs
	karmaGoals: jsonb("karma_goals"), // { daily, weekly } | null
	vacation: jsonb("vacation"), // { active, until? } | null
	focus: jsonb("focus"), // { workMin, breakMin, longBreakMin, roundsPerLongBreak, autoCycle } | null
	timezone: text("timezone").notNull().default("UTC"),
	// True once the user picked the zone in settings. Browser detection only
	// replaces an unchosen "UTC" (the column default), so a deliberate UTC
	// survives. Client-only: the scheduler reads `timezone` alone.
	timezoneChosen: boolean("timezone_chosen").notNull().default(false),
	quietHours: jsonb("quiet_hours"), // { start: "HH:MM", end: "HH:MM" } | null
	escalationDefaults: jsonb("escalation_defaults"), // { repeatEveryMin, maxRepeats, fallbackUserId } | null
	locale: text("locale"), // Locale from src/domain/locale.ts; null => browser/Accept-Language default
	theme: text("theme"), // "light" | "dark"; null => follow the OS
	appearance: jsonb("appearance"),
	// M-E2E: minutes the keyring stays unlocked. 0 => never lock; null => the
	// domain default (see domain/e2e/auto-lock.ts). Not defaulted in SQL: the
	// domain owns which value "unset" resolves to, and a column default would
	// be a second answer that silently wins for rows written elsewhere.
	e2eAutoLockMinutes: smallint("e2e_auto_lock_minutes"),
	createdAt: timestamp("created_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const userSecret = pgTable(
	"user_secret",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		kind: text("kind").notNull(),
		ciphertext: text("ciphertext").notNull(),
		keyFingerprint: text("key_fingerprint").notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(t) => [unique("user_secret_user_kind").on(t.userId, t.kind)],
);

export const habitLog = pgTable(
	"habit_log",
	{
		id: text("id").primaryKey(),
		habitId: text("habit_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		date: text("date").notNull(), // "YYYY-MM-DD" local occurrence date
		status: habitLogStatusEnum("status").notNull(),
		// Karma points currently attributed to this row's done state (0 when
		// skipped/not-awarded). Recorded so compensation/idempotency reuse the
		// exact awarded amount instead of recomputing from live priority/status.
		karmaDelta: integer("karma_delta").notNull().default(0),
		completedBy: text("completed_by").references(() => user.id, {
			onDelete: "set null",
		}),
		completedAt: timestamp("completed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		scopeIds(
			"habit_log",
			[t.id, t.habitId],
			sql`
			${privateRowId(t.id)} and ${privateRowId(t.habitId)}
		`,
		),
		unique("habit_log_habit_date").on(t.habitId, t.date),
		index("habit_log_completed_by_idx").on(t.completedBy),
	],
);

export const karma = pgTable("karma", {
	userId: text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	points: integer("points").notNull().default(0),
	level: integer("level").notNull().default(1),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const karmaEvent = pgTable(
	"karma_event",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Only the award for a task's current done state can be revoked.
		taskId: text("task_id").references(() => task.id, { onDelete: "set null" }),
		date: text("date").notNull(), // "YYYY-MM-DD" local
		delta: integer("delta").notNull(),
		reason: text("reason").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		scopeIds(
			"karma_event",
			[t.id, t.taskId],
			sql`
			${privateRowId(t.id)} and (${t.taskId} is null or ${privateRowId(t.taskId)})
		`,
		),
		unique("karma_event_task_id_unique").on(t.taskId),
	],
);

export const focusSession = pgTable(
	"focus_session",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		taskId: text("task_id").references(() => task.id, { onDelete: "set null" }),
		kind: focusKindEnum("kind").notNull(),
		startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
		endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
		durationSec: integer("duration_sec").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [standardIds("focus_session", t.id, t.taskId)],
);

// IDs-only acknowledgement relation. Server timing lives in a separate table.
export const focusIntervalStart = pgTable(
	"focus_interval_start",
	{
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		intervalId: uuid("interval_id").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.userId, t.intervalId] }),
		pgPolicy("focus_interval_start_owner_select", {
			for: "select",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("focus_interval_start_owner_insert", {
			for: "insert",
			to: "public",
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("focus_interval_start_owner_delete", {
			for: "delete",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
	],
).enableRLS();

export const serverPrivate = pgSchema("server_private");

export const focusIntervalClock = serverPrivate
	.table(
		"focus_interval_clock",
		{
			userId: text("user_id")
				.notNull()
				.references(() => user.id, { onDelete: "cascade" }),
			intervalId: uuid("interval_id").notNull(),
			closedAt: timestamp("closed_at", { withTimezone: true }),
			startedAt: timestamp("started_at", { withTimezone: true })
				.defaultNow()
				.notNull(),
		},
		(t) => [
			primaryKey({ columns: [t.userId, t.intervalId] }),
			index("focus_interval_clock_expiry").on(t.startedAt),
			pgPolicy("focus_interval_clock_owner_update", {
				for: "update",
				to: "public",
				using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
				withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			}),
			pgPolicy("focus_interval_clock_owner_select", {
				for: "select",
				to: "public",
				using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			}),
			pgPolicy("focus_interval_clock_owner_insert", {
				for: "insert",
				to: "public",
				withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			}),
			pgPolicy("focus_interval_clock_owner_delete", {
				for: "delete",
				to: "public",
				using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			}),
		],
	)
	.enableRLS();

export const dashboard = pgTable(
	"dashboard",
	{
		id: text("id").primaryKey(),
		ownerId: text("owner_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// null => personal / cross-workspace dashboard; set => workspace-shared
		workspaceId: text("workspace_id").references(() => workspace.id),
		scope: dashboardScopeEnum("scope").notNull().default("personal"),
		name: text("name").notNull(),
		icon: text("icon"),
		panels: jsonb("panels").notNull().default(sql`'[]'::jsonb`), // Panel[] (validated via panelsSchema in mutators)
		sortKey: text("sort_key").notNull(), // fractional sort-key for sidebar order (matches view)
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [standardIds("dashboard", t.id, t.workspaceId)],
);

export const notificationChannel = pgTable(
	"notification_channel",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		kind: channelKindEnum("kind").notNull(),
		// Never synced (omitted at the drizzle-zero layer). Holds channel
		// credentials: the secret fields are enveloped at rest via the
		// field-encryption path (security/channel-config.ts); the public fields
		// (ntfy serverUrl/topic) stay readable.
		config: jsonb("config").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		verifiedAt: timestamp("verified_at", { withTimezone: true }),
		// Set only when a verify capability is redeemed, i.e. the inbound leg was
		// actually exercised. verifiedAt alone cannot tell "we sent something and
		// the provider accepted it" from "a human acked it", so a Discord app-mode
		// row whose button was silently dropped would read "Verified" forever.
		ackVerifiedAt: timestamp("ack_verified_at", { withTimezone: true }),
		// Written only by the worker's completion path: set on a permanent
		// delivery failure, cleared on the next success. verifiedAt alone would
		// keep rendering "Verified" for a credential that has started failing.
		lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
		lastErrorCode: channelErrorCodeEnum("last_error_code"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [unique("notification_channel_user_kind").on(t.userId, t.kind)],
);

export const reminderState = pgTable(
	"reminder_state",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		occurrenceAt: timestamp("occurrence_at", { withTimezone: true }).notNull(),
		recipientUserId: text("recipient_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		status: reminderStatusEnum("status").notNull().default("pending"),
		fireCount: smallint("fire_count").notNull().default(0),
		nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
		deferredUntil: timestamp("deferred_until", { withTimezone: true }),
		firedLate: boolean("fired_late").notNull().default(false),
		ackedAt: timestamp("acked_at", { withTimezone: true }),
		ackedVia: text("acked_via"), // channelKindEnum value or "in_app"; not an enum since it spans both
		// What the ack actually did: "completed" (task marked done / advanced),
		// "logged" (habit occurrence recorded), "ack_only" (viewer silenced the
		// reminder, nothing written). Without it a missed-medication review cannot
		// tell "acked and done" from "acked and untouched".
		ackOutcome: text("ack_outcome"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		standardIds("reminder_state", t.id, t.taskId),
		unique("reminder_state_occurrence").on(
			t.taskId,
			t.occurrenceAt,
			t.recipientUserId,
		),
		index("reminder_state_sweep").on(t.status, t.nextAttemptAt),
		index("reminder_state_deferred").on(t.status, t.deferredUntil),
		// Ack terminates every sibling on the same occurrence.
		index("reminder_state_siblings").on(t.taskId, t.occurrenceAt),
	],
);

export const notificationOutbox = pgTable(
	"notification_outbox",
	{
		id: text("id").primaryKey(),
		reminderStateId: text("reminder_state_id").references(
			() => reminderState.id,
			{ onDelete: "cascade" },
		),
		recipientUserId: text("recipient_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		channelKind: outboxDeliveryKindEnum("channel_kind").notNull(),
		nativeRegistrationId: text("native_registration_id"),
		payload: jsonb("payload").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		status: outboxStatusEnum("status").notNull().default("queued"),
		attempts: smallint("attempts").notNull().default(0),
		nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		claimedAt: timestamp("claimed_at", { withTimezone: true }),
		claimedBy: text("claimed_by"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		unique("notification_outbox_idempotency").on(t.idempotencyKey),
		index("notification_outbox_claim").on(t.status, t.nextAttemptAt),
		index("notification_outbox_reclaim").on(t.status, t.claimedAt),
		index("notification_outbox_recipient").on(t.recipientUserId, t.status),
		// The prune sweep exists to bound table growth; it was the one job
		// filtering on an unindexed predicate.
		index("notification_outbox_prune").on(t.status, t.createdAt),
	],
);

export const deliveryAttempt = pgTable("delivery_attempt", {
	id: text("id").primaryKey(),
	outboxId: text("outbox_id")
		.notNull()
		.references(() => notificationOutbox.id, { onDelete: "cascade" }),
	attemptNo: smallint("attempt_no").notNull(),
	providerStatus: smallint("provider_status"),
	retryClass: text("retry_class").notNull(), // not an enum; taxonomy still being designed, avoids a migration per change
	error: text("error"), // truncated + redacted by the delivery worker before write
	createdAt: timestamp("created_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const ackCapability = pgTable("ack_capability", {
	id: text("id").primaryKey(),
	tokenHash: text("token_hash").notNull().unique(),
	// Nullable since M3b: a test-send mints a capability that verifies a channel
	// rather than acking a reminder, and there is no reminder to point at.
	reminderStateId: text("reminder_state_id").references(
		() => reminderState.id,
		{ onDelete: "cascade" },
	),
	recipientUserId: text("recipient_user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	action: text("action").notNull(),
	// Set only on a verify capability; the channel whose verified_at the ack
	// stamps.
	channelKind: channelKindEnum("channel_kind"),
	expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
	consumedAt: timestamp("consumed_at", { withTimezone: true }),
	createdAt: timestamp("created_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

// Server-only token bucket. The ack route is an unauthenticated public endpoint
// on a multi-replica deployment, so an in-process limiter would bound nothing.
// Deliberately absent from drizzle-zero.config.ts.
export const rateBucket = pgTable("rate_bucket", {
	key: text("key").primaryKey(),
	tokens: integer("tokens").notNull(),
	refilledAt: timestamp("refilled_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

// Relations (drizzle-zero reads these to generate the Zero schema graph).
// Named distinctly so it merges with auth-schema's userRelations instead of
// shadowing it in the re-exported namespace.
export const userMembershipRelations = relations(user, ({ many }) => ({
	memberships: many(membership),
}));

export const workspaceRelations = relations(workspace, ({ many }) => ({
	memberships: many(membership),
	lists: many(list),
	attachments: many(attachment),
	folders: many(folder),
	labels: many(label),
	templates: many(template),
}));

export const membershipRelations = relations(membership, ({ one }) => ({
	user: one(user, { fields: [membership.userId], references: [user.id] }),
	workspace: one(workspace, {
		fields: [membership.workspaceId],
		references: [workspace.id],
	}),
}));

export const folderRelations = relations(folder, ({ one, many }) => ({
	workspace: one(workspace, {
		fields: [folder.workspaceId],
		references: [workspace.id],
	}),
	lists: many(list),
}));

export const listRelations = relations(list, ({ one, many }) => ({
	workspace: one(workspace, {
		fields: [list.workspaceId],
		references: [workspace.id],
	}),
	folder: one(folder, { fields: [list.folderId], references: [folder.id] }),
	tasks: many(task),
}));

export const attachmentRelations = relations(attachment, ({ one }) => ({
	workspace: one(workspace, {
		fields: [attachment.workspaceId],
		references: [workspace.id],
	}),
	uploader: one(user, {
		fields: [attachment.uploadedBy],
		references: [user.id],
	}),
}));

export const taskRelations = relations(task, ({ one, many }) => ({
	list: one(list, { fields: [task.listId], references: [list.id] }),
	parent: one(task, {
		fields: [task.parentId],
		references: [task.id],
		relationName: "subtasks",
	}),
	subtasks: many(task, { relationName: "subtasks" }),
	taskLabels: many(taskLabel),
	assignees: many(taskAssignee),
	comments: many(comment),
	habitLogs: many(habitLog),
	focusSessions: many(focusSession),
	completionEvents: many(taskCompletionEvent),
	importedCompletionEvents: many(importedCompletionEvent),
}));

export const taskCompletionEventRelations = relations(
	taskCompletionEvent,
	({ one }) => ({
		task: one(task, {
			fields: [taskCompletionEvent.taskId],
			references: [task.id],
		}),
		actor: one(user, {
			fields: [taskCompletionEvent.actorUserId],
			references: [user.id],
		}),
	}),
);

export const importedCompletionEventRelations = relations(
	importedCompletionEvent,
	({ one }) => ({
		task: one(task, {
			fields: [importedCompletionEvent.taskId],
			references: [task.id],
		}),
	}),
);

export const labelRelations = relations(label, ({ one, many }) => ({
	workspace: one(workspace, {
		fields: [label.workspaceId],
		references: [workspace.id],
	}),
	taskLabels: many(taskLabel),
}));

export const taskLabelRelations = relations(taskLabel, ({ one }) => ({
	task: one(task, { fields: [taskLabel.taskId], references: [task.id] }),
	label: one(label, { fields: [taskLabel.labelId], references: [label.id] }),
}));

export const templateRelations = relations(template, ({ one }) => ({
	workspace: one(workspace, {
		fields: [template.workspaceId],
		references: [workspace.id],
	}),
}));

export const inviteRelations = relations(invite, ({ one }) => ({
	workspace: one(workspace, {
		fields: [invite.workspaceId],
		references: [workspace.id],
	}),
}));

export const taskAssigneeRelations = relations(taskAssignee, ({ one }) => ({
	task: one(task, { fields: [taskAssignee.taskId], references: [task.id] }),
	user: one(user, { fields: [taskAssignee.userId], references: [user.id] }),
}));

export const commentRelations = relations(comment, ({ one }) => ({
	task: one(task, { fields: [comment.taskId], references: [task.id] }),
	author: one(user, { fields: [comment.authorId], references: [user.id] }),
}));

export const managedAccountRelations = relations(managedAccount, ({ one }) => ({
	account: one(user, {
		fields: [managedAccount.userId],
		references: [user.id],
		relationName: "managedAccount",
	}),
	guardian: one(user, {
		fields: [managedAccount.guardianId],
		references: [user.id],
		relationName: "managedGuardian",
	}),
}));

export const viewRelations = relations(view, ({ one }) => ({
	owner: one(user, { fields: [view.ownerId], references: [user.id] }),
	workspace: one(workspace, {
		fields: [view.workspaceId],
		references: [workspace.id],
	}),
}));

export const userPrefRelations = relations(userPref, ({ one }) => ({
	user: one(user, { fields: [userPref.id], references: [user.id] }),
}));

export const habitLogRelations = relations(habitLog, ({ one }) => ({
	completer: one(user, {
		fields: [habitLog.completedBy],
		references: [user.id],
	}),
	habit: one(task, { fields: [habitLog.habitId], references: [task.id] }),
}));

export const karmaRelations = relations(karma, ({ one }) => ({
	user: one(user, { fields: [karma.userId], references: [user.id] }),
}));

export const karmaEventRelations = relations(karmaEvent, ({ one }) => ({
	user: one(user, { fields: [karmaEvent.userId], references: [user.id] }),
}));

export const focusSessionRelations = relations(focusSession, ({ one }) => ({
	user: one(user, { fields: [focusSession.userId], references: [user.id] }),
	task: one(task, { fields: [focusSession.taskId], references: [task.id] }),
}));

export const dashboardRelations = relations(dashboard, ({ one }) => ({
	owner: one(user, { fields: [dashboard.ownerId], references: [user.id] }),
	workspace: one(workspace, {
		fields: [dashboard.workspaceId],
		references: [workspace.id],
	}),
}));

export const notificationChannelRelations = relations(
	notificationChannel,
	({ one }) => ({
		user: one(user, {
			fields: [notificationChannel.userId],
			references: [user.id],
		}),
	}),
);

export const reminderStateRelations = relations(
	reminderState,
	({ one, many }) => ({
		task: one(task, {
			fields: [reminderState.taskId],
			references: [task.id],
		}),
		recipient: one(user, {
			fields: [reminderState.recipientUserId],
			references: [user.id],
		}),
		outboxEntries: many(notificationOutbox),
		ackCapabilities: many(ackCapability),
	}),
);

export const notificationOutboxRelations = relations(
	notificationOutbox,
	({ one, many }) => ({
		reminderState: one(reminderState, {
			fields: [notificationOutbox.reminderStateId],
			references: [reminderState.id],
		}),
		recipient: one(user, {
			fields: [notificationOutbox.recipientUserId],
			references: [user.id],
		}),
		deliveryAttempts: many(deliveryAttempt),
	}),
);

export const deliveryAttemptRelations = relations(
	deliveryAttempt,
	({ one }) => ({
		outbox: one(notificationOutbox, {
			fields: [deliveryAttempt.outboxId],
			references: [notificationOutbox.id],
		}),
	}),
);

export const ackCapabilityRelations = relations(ackCapability, ({ one }) => ({
	reminderState: one(reminderState, {
		fields: [ackCapability.reminderStateId],
		references: [reminderState.id],
	}),
	recipient: one(user, {
		fields: [ackCapability.recipientUserId],
		references: [user.id],
	}),
}));

// --- M-E2E: operator-blind key material (design 9.1) -----------------------
//
// Backend-owned and deliberately absent from drizzle-zero.config.ts. Every
// table below carries FORCE RLS in its migration, so even the owning role is
// held to the policy; the app reaches these only through withUserContext.

export const keyEnrollmentStateEnum = pgEnum("key_enrollment_state", [
	"unenrolled",
	"ready",
	"failed",
]);

export const keyGrantStateEnum = pgEnum("key_grant_state", [
	"key_pending",
	"ready",
	"failed",
	"revoked",
]);

export const userKey = pgTable(
	"user_key",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Immutable for the lifetime of one identity. Identity rotation writes a
		// NEW row and retires this one; it never edits the public key in place.
		publicKey: text("public_key").notNull(),
		state: keyEnrollmentStateEnum("state").notNull().default("unenrolled"),
		retiredAt: timestamp("retired_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	// Partial, not a plain unique on user_id: identity rotation retires a row and
	// writes a new one, so a user legitimately accumulates rows over time. What
	// must stay unique is the ACTIVE identity -- exactly one row per user with a
	// null retired_at -- because every read here resolves "this user's public
	// key" and a second live row would make that answer arbitrary. Retired rows
	// are kept rather than deleted so a wrap addressed to a superseded key can be
	// diagnosed as stale instead of looking like corruption.
	(t) => [
		uniqueIndex("user_key_active").on(t.userId).where(sql`retired_at is null`),
	],
);

// Split from user_key, not merged into it, because the two halves have opposite
// audiences. A public key IS public: a granter must read the recipient's to
// address a WDK wrap to it, and Postgres RLS is row-level, so one policy over
// one row cannot show a co-member the key while hiding the passphrase wrap
// beside it. Widening user_key would have handed every co-member an offline
// Argon2id target for someone else's passphrase.
export const userKeySecret = pgTable("user_key_secret", {
	// Keyed by the identity, not the user: identity rotation writes a new
	// user_key row and retires the old one, and each carries its own wraps.
	userKeyId: text("user_key_id")
		.primaryKey()
		.references(() => userKey.id, { onDelete: "cascade" }),
	// Denormalised from user_key so the owner-only policy is a plain column
	// compare rather than a join back to the table it is protecting.
	userId: text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	passphraseWrapped: text("passphrase_wrapped").notNull(),
	recoveryWrapped: text("recovery_wrapped").notNull(),
	passphraseSalt: text("passphrase_salt").notNull(),
	recoverySalt: text("recovery_salt").notNull(),
	// No default, deliberately. This records the KDF version the CLIENT derived
	// its wraps under, so a server that forgets to pass it must fail the insert
	// rather than silently stamp a version the wrap was not made with -- which
	// produces an unlock failure no passphrase can fix.
	formatVersion: smallint("format_version").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const workspaceKey = pgTable(
	"workspace_key",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		version: integer("version").notNull(),
		// Public pin on which key IS this version. Recipients verify their
		// unwrapped WDK against it and refuse a mismatch, which is what stops a
		// granter forking the workspace into two key universes.
		commitment: text("commitment").notNull(),
		mintedBy: text("minted_by")
			.notNull()
			.references(() => user.id),
		active: boolean("active").notNull().default(true),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		retiredAt: timestamp("retired_at", { withTimezone: true }),
	},
	(t) => [unique("workspace_key_version").on(t.workspaceId, t.version)],
);

export const membershipKey = pgTable(
	"membership_key",
	{
		id: text("id").primaryKey(),
		membershipId: text("membership_id")
			.notNull()
			.references(() => membership.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		keyVersion: integer("key_version").notNull(),
		// HPKE encapsulated key and ciphertext, base64url.
		enc: text("enc").notNull(),
		ciphertext: text("ciphertext").notNull(),
		// The public key this wrap was addressed to. An identity rotation between
		// request and fulfilment must invalidate the wrap rather than silently
		// deliver a key the recipient can no longer open.
		recipientPublicKey: text("recipient_public_key").notNull(),
		grantedBy: text("granted_by")
			.notNull()
			.references(() => user.id),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [unique("membership_key_version").on(t.membershipId, t.keyVersion)],
);

export const keyGrantRequest = pgTable(
	"key_grant_request",
	{
		id: text("id").primaryKey(),
		membershipId: text("membership_id")
			.notNull()
			.references(() => membership.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		requestedVersion: integer("requested_version").notNull(),
		state: keyGrantStateEnum("state").notNull().default("key_pending"),
		failureReason: text("failure_reason"),
		requestedAt: timestamp("requested_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		grantedAt: timestamp("granted_at", { withTimezone: true }),
	},
	(t) => [
		uniqueIndex("key_grant_request_active")
			.on(t.membershipId, t.requestedVersion)
			.where(sql`state = 'key_pending'`),
	],
);

// Owed "someone is waiting for a key" notices. A row is written with its request
// and deleted with the queued notifications, so a retry can find the ones that
// were never queued. Identifiers only: key_grant_request is readable only as a
// member, so the retry needs the requester before it can read the request.
// Server-only, deliberately absent from drizzle-zero.config.ts.
export const keyGrantNotice = pgTable(
	"key_grant_notice",
	{
		requestId: text("request_id")
			.primaryKey()
			.references(() => keyGrantRequest.id, { onDelete: "cascade" }),
		requesterId: text("requester_id").notNull(),
		nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [index("key_grant_notice_due").on(t.nextAttemptAt)],
);

// Text of an edit the server refused, kept for its author. Server-only: read and
// dismissed through /api/refused-edits. A synced table would change the client
// schema and strand unsent offline edits.
export const refusedEdit = pgTable(
	"refused_edit",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text("client_id").notNull(),
		mutationId: bigint("mutation_id", { mode: "number" }).notNull(),
		mutator: text("mutator").notNull(),
		// json, not jsonb: jsonb rejects the NUL characters that can be the very
		// reason an edit was refused. Null when a size limit left no room for it.
		args: json("args"),
		argsBytes: integer("args_bytes").notNull(),
		reason: text("reason").notNull(),
		limitUnit: text("limit_unit"),
		limitCount: integer("limit_count"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		unique("refused_edit_mutation_unique").on(
			t.userId,
			t.clientId,
			t.mutationId,
		),
		index("refused_edit_created_at").on(t.createdAt),
		pgPolicy("refused_edit_owner_select", {
			for: "select",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("refused_edit_owner_insert", {
			for: "insert",
			to: "public",
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
		pgPolicy("refused_edit_owner_delete", {
			for: "delete",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
	],
).enableRLS();

export const userDevice = pgTable("user_device", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	label: text("label").notNull(),
	// Metadata only. Revoking a device kills its sessions and clears its stored
	// key; it is NOT cryptographic revocation. Identity rotation is.
	firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
	lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
	revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const nativeAuthGrant = pgTable(
	"native_auth_grant",
	{
		id: text("id").primaryKey(),
		challenge: text("challenge").notNull(),
		deviceLabel: text("device_label").notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		approvedUserId: text("approved_user_id").references(() => user.id, {
			onDelete: "cascade",
		}),
		approvedSessionId: text("approved_session_id").references(
			() => session.id,
			{
				onDelete: "set null",
			},
		),
		approvedAt: timestamp("approved_at", { withTimezone: true }),
		consumedAt: timestamp("consumed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [index("native_auth_grant_expiry_idx").on(t.expiresAt)],
);

export const nativeSessionLink = pgTable(
	"native_session_link",
	{
		sessionId: text("session_id")
			.primaryKey()
			.references(() => session.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		deviceId: text("device_id")
			.notNull()
			.unique()
			.references(() => userDevice.id, { onDelete: "cascade" }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		index("native_session_link_user_idx").on(t.userId),
		unique("native_session_link_owner_unique").on(
			t.sessionId,
			t.userId,
			t.deviceId,
		),
	],
);

// Server-only provider capabilities; deliberately absent from the Zero allowlist.
export const nativePushRegistration = pgTable(
	"native_push_registration",
	{
		id: text("id").primaryKey(),
		sessionId: text("session_id").notNull().unique(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		deviceId: text("device_id")
			.notNull()
			.references(() => userDevice.id, { onDelete: "cascade" }),
		provider: text("provider").notNull(),
		configCiphertext: text("config_ciphertext").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		foreignKey({
			columns: [t.sessionId, t.userId, t.deviceId],
			foreignColumns: [
				nativeSessionLink.sessionId,
				nativeSessionLink.userId,
				nativeSessionLink.deviceId,
			],
		}).onDelete("cascade"),
		check(
			"native_push_registration_provider",
			sql`${t.provider} in ('unifiedpush','fcm','desktop','fcm-relay')`,
		),
		unique("native_push_registration_id_owner").on(t.id, t.userId),
		pgPolicy("native_push_registration_owner", {
			for: "all",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
	],
).enableRLS();

// Sender recovery survives account/session cascades. Immutable owner IDs authenticate ciphertext.
// Server-only, deliberately absent from the Zero table allowlist.
export const nativeRelayAuthority = pgTable(
	"native_relay_authority",
	{
		id: text("id").primaryKey(),
		operationId: text("operation_id").notNull().unique(),
		userId: text("user_id").notNull(),
		sessionId: text("session_id").notNull(),
		deviceId: text("device_id").notNull(),
		registrationId: text("registration_id").notNull().unique(),
		requestDigest: text("request_digest").notNull(),
		configCiphertext: text("config_ciphertext").notNull(),
		offerToken: text("offer_token").notNull(),
		state: text("state").notNull(),
		generation: integer("generation").notNull().default(1),
		credentialVersion: integer("credential_version").notNull().default(1),
		offerExpires: timestamp("offer_expires", { withTimezone: true }).notNull(),
		receipt: text("receipt"),
		nextAttempt: timestamp("next_attempt", { withTimezone: true })
			.notNull()
			.defaultNow(),
		attempts: integer("attempts").notNull().default(0),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("native_relay_recovery_due").on(t.nextAttempt),
		index("native_relay_session").on(t.sessionId),
		check(
			"native_relay_state",
			sql`${t.state} in ('issued','active','retiring')`,
		),
	],
);

// Opaque delivery receipts remain server-only; outbox pruning bounds retention.
export const nativeDesktopMailbox = pgTable(
	"native_desktop_mailbox",
	{
		notificationId: text("notification_id")
			.primaryKey()
			.references(() => notificationOutbox.id, { onDelete: "cascade" }),
		registrationId: text("registration_id").notNull(),
		userId: text("user_id").notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		receivedAt: timestamp("received_at", { withTimezone: true }),
	},
	(t) => [
		foreignKey({
			columns: [t.registrationId, t.userId],
			foreignColumns: [
				nativePushRegistration.id,
				nativePushRegistration.userId,
			],
		}).onDelete("cascade"),
		index("native_desktop_mailbox_poll")
			.on(t.registrationId, t.notificationId)
			.where(sql`${t.receivedAt} is null`),
		pgPolicy("native_desktop_mailbox_owner", {
			for: "all",
			to: "public",
			using: sql`${t.userId} = current_setting('ditero.user_id', true)`,
			withCheck: sql`${t.userId} = current_setting('ditero.user_id', true)`,
		}),
	],
).enableRLS();

export const importSource = pgTable(
	"import_source",
	{
		id: text("id").primaryKey(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		label: text("label").notNull(),
		format: text("format").notNull(),
		schemaVersion: integer("schema_version").notNull(),
		sourceUserId: text("source_user_id").notNull(),
		inputBinding: jsonb("input_binding"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		index("import_source_owner_idx").on(t.ownerUserId),
		check(
			"import_source_label_length",
			sql`char_length(${t.label}) between 1 and 100`,
		),
	],
);

export const importJob = pgTable(
	"import_job",
	{
		id: text("id").primaryKey(),
		sourceId: text("source_id")
			.notNull()
			.references(() => importSource.id, { onDelete: "cascade" }),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		inputBinding: jsonb("input_binding"),
		documentDigest: text("document_digest").notNull(),
		mappingDigest: text("mapping_digest").notNull(),
		planDigest: text("plan_digest").notNull(),
		plannerVersion: integer("planner_version").notNull().default(1),
		applySupported: boolean("apply_supported").notNull().default(false),
		report: jsonb("report").notNull(),
		createdTxid: bigint("created_txid", { mode: "bigint" })
			.default(sql`txid_current()`)
			.notNull(),
		payloadBytes: integer("payload_bytes").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		index("import_job_owner_idx").on(t.ownerUserId),
		index("import_job_source_idx").on(t.sourceId),
		check("import_job_payload_bytes", sql`${t.payloadBytes} >= 0`),
	],
);

export const importItem = pgTable(
	"import_item",
	{
		jobId: text("job_id")
			.notNull()
			.references(() => importJob.id, { onDelete: "cascade" }),
		ordinal: integer("ordinal").notNull(),
		collection: text("collection").notNull(),
		sourceId: text("source_id").notNull(),
		sourceKey: text("source_key").notNull(),
		itemDigest: text("item_digest").notNull(),
		phase: text("phase"),
		contentDigest: text("content_digest"),
		targetPrecondition: jsonb("target_precondition"),
		dependencyProof: jsonb("dependency_proof"),
		targetId: text("target_id"),
		disposition: text("disposition").notNull(),
		payload: jsonb("payload").notNull(),
		codes: jsonb("codes").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.jobId, t.ordinal] }),
		check(
			"import_item_disposition",
			sql`${t.disposition} in ('ensure', 'ignored', 'blocked')`,
		),
	],
);

export const importRun = pgTable(
	"import_run",
	{
		jobId: text("job_id")
			.primaryKey()
			.references(() => importJob.id, { onDelete: "cascade" }),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		state: text("state").notNull().default("pending"),
		nextOrdinal: integer("next_ordinal").notNull().default(0),
		appliedCount: integer("applied_count").notNull().default(0),
		noopCount: integer("noop_count").notNull().default(0),
		conflictCode: text("conflict_code"),
		conflictOrdinal: integer("conflict_ordinal"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		completedAt: timestamp("completed_at", { withTimezone: true }),
	},
	(t) => [
		index("import_run_owner_idx").on(t.ownerUserId),
		check(
			"import_run_state",
			sql`${t.state} in ('pending', 'running', 'conflict', 'completed')`,
		),
		check("import_run_next_ordinal", sql`${t.nextOrdinal} >= 0`),
		check("import_run_applied_count", sql`${t.appliedCount} >= 0`),
		check("import_run_noop_count", sql`${t.noopCount} >= 0`),
		check("import_run_conflict_ordinal", sql`${t.conflictOrdinal} >= 0`),
	],
);

export const importSourceMap = pgTable(
	"import_source_map",
	{
		sourceId: text("source_id")
			.notNull()
			.references(() => importSource.id, { onDelete: "cascade" }),
		sourceKey: text("source_key").notNull(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		collection: text("collection").notNull(),
		sourceRowId: text("source_row_id").notNull(),
		// No target FK: deletion must retain evidence and prevent duplicate imports.
		targetId: text("target_id").notNull(),
		targetWorkspaceId: text("target_workspace_id").notNull(),
		contentDigest: text("content_digest").notNull(),
		lastTargetDigest: text("last_target_digest").notNull(),
		lastPlanDigest: text("last_plan_digest").notNull(),
		version: integer("version").notNull().default(1),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sourceId, t.sourceKey] }),
		unique("import_source_map_target").on(t.sourceId, t.collection, t.targetId),
		index("import_source_map_owner_idx").on(t.ownerUserId),
		check("import_source_map_version", sql`${t.version} >= 1`),
	],
);

export const importWorkspaceMap = pgTable(
	"import_workspace_map",
	{
		sourceId: text("source_id")
			.notNull()
			.references(() => importSource.id, { onDelete: "cascade" }),
		sourceWorkspaceId: text("source_workspace_id").notNull(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		targetWorkspaceId: text("target_workspace_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sourceId, t.sourceWorkspaceId] }),
		index("import_workspace_map_owner_idx").on(t.ownerUserId),
	],
);

export const attachmentMigration = pgTable(
	"attachment_migration",
	{
		id: uuid("id").primaryKey(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		importSourceId: text("import_source_id").notNull(),
		sourceAttachmentId: text("source_attachment_id").notNull(),
		sourceFingerprint: text("source_fingerprint").notNull(),
		sourceMetadata: jsonb("source_metadata").notNull(),
		originJobId: text("origin_job_id").notNull(),
		originItemOrdinal: integer("origin_item_ordinal").notNull(),
		documentDigest: text("document_digest").notNull(),
		mappingDigest: text("mapping_digest").notNull(),
		planDigest: text("plan_digest").notNull(),
		targetWorkspaceId: text("target_workspace_id").notNull(),
		targetParentKind: attachmentParentEnum("target_parent_kind").notNull(),
		targetParentId: text("target_parent_id").notNull(),
		revision: integer("revision").notNull().default(0),
		currentAttemptId: uuid("current_attempt_id"),
		committedAttemptId: uuid("committed_attempt_id"),
		committedAt: timestamp("committed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		check("attachment_migration_check_1", sql`${t.revision} >= 0`),
		check(
			"attachment_migration_check_2",
			sql`(${t.revision} = 0) = (${t.currentAttemptId} IS NULL)`,
		),
		check(
			"attachment_migration_check_3",
			sql`(${t.committedAttemptId} IS NULL) = (${t.committedAt} IS NULL)`,
		),
		check(
			"attachment_migration_check_4",
			sql`${t.committedAttemptId} IS NULL OR ${t.committedAttemptId} = ${t.currentAttemptId}`,
		),
		check("attachment_migration_check_5", sql`${t.originItemOrdinal} >= 0`),
		check(
			"attachment_migration_check_6",
			sql`${t.sourceFingerprint} ~ '^[0-9a-f]{64}$' AND ${t.documentDigest} ~ '^[0-9a-f]{64}$' AND ${t.mappingDigest} ~ '^[0-9a-f]{64}$' AND ${t.planDigest} ~ '^[0-9a-f]{64}$'`,
		),
		check(
			"attachment_migration_check_7",
			sql`jsonb_typeof(${t.sourceMetadata}) = 'object' AND octet_length(${t.sourceMetadata}::text) <= 32768`,
		),
		check(
			"attachment_migration_check_8",
			sql`char_length(${t.importSourceId}) BETWEEN 1 AND 128 AND char_length(${t.sourceAttachmentId}) BETWEEN 1 AND 128 AND char_length(${t.targetWorkspaceId}) BETWEEN 1 AND 128 AND char_length(${t.targetParentId}) BETWEEN 1 AND 128`,
		),
		unique("attachment_migration_identity").on(
			t.ownerUserId,
			t.importSourceId,
			t.sourceAttachmentId,
		),
		unique("attachment_migration_owner_identity").on(t.id, t.ownerUserId),
		index("attachment_migration_owner_idx").on(t.ownerUserId),
	],
);

export const attachmentMigrationAttempt = pgTable(
	"attachment_migration_attempt",
	{
		id: uuid("id").primaryKey(),
		associationId: uuid("association_id").notNull(),
		ownerUserId: text("owner_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull(),
		targetAttachmentId: text("target_attachment_id").notNull(),
		jobId: text("job_id").notNull(),
		keyVersion: integer("key_version").notNull(),
		filenameCiphertext: text("filename_ciphertext").notNull(),
		contentTypeCiphertext: text("content_type_ciphertext").notNull(),
		dekWrapped: text("dek_wrapped").notNull(),
		declaredBytes: bigint("declared_bytes", { mode: "number" }).notNull(),
		ciphertextSha256: text("ciphertext_sha256").notNull(),
		thumbnailDeclaredBytes: bigint("thumbnail_declared_bytes", {
			mode: "number",
		}),
		thumbnailCiphertextSha256: text("thumbnail_ciphertext_sha256"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		check(
			"attachment_migration_attempt_target_id",
			sql`${t.targetAttachmentId} ~ '^migration_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
		),
		check(
			"attachment_migration_attempt_check_1",
			sql`${t.revision} >= 1 AND ${t.keyVersion} >= 1`,
		),
		check(
			"attachment_migration_attempt_check_2",
			sql`${t.declaredBytes} BETWEEN 1 AND 16777216`,
		),
		check(
			"attachment_migration_attempt_check_3",
			sql`${t.thumbnailDeclaredBytes} IS NULL OR ${t.thumbnailDeclaredBytes} BETWEEN 1 AND 16777216`,
		),
		check(
			"attachment_migration_attempt_check_4",
			sql`${t.declaredBytes} + coalesce(${t.thumbnailDeclaredBytes},0) <= 16777216`,
		),
		check(
			"attachment_migration_attempt_check_5",
			sql`(${t.thumbnailDeclaredBytes} IS NULL) = (${t.thumbnailCiphertextSha256} IS NULL)`,
		),
		check(
			"attachment_migration_attempt_check_6",
			sql`${t.ciphertextSha256} ~ '^[0-9a-f]{64}$' AND (${t.thumbnailCiphertextSha256} IS NULL OR ${t.thumbnailCiphertextSha256} ~ '^[0-9a-f]{64}$')`,
		),
		check(
			"attachment_migration_attempt_check_7",
			sql`octet_length(${t.filenameCiphertext}) BETWEEN 1 AND 65536 AND octet_length(${t.contentTypeCiphertext}) BETWEEN 1 AND 65536 AND octet_length(${t.dekWrapped}) BETWEEN 1 AND 65536`,
		),
		check(
			"attachment_migration_attempt_check_8",
			sql`${t.jobId} ~ '^[0-9a-f]{64}$'`,
		),
		unique("attachment_migration_attempt_target").on(t.targetAttachmentId),
		unique("attachment_migration_attempt_revision").on(
			t.associationId,
			t.ownerUserId,
			t.revision,
		),
		unique("attachment_migration_attempt_current").on(
			t.associationId,
			t.ownerUserId,
			t.id,
			t.revision,
		),
		index("attachment_migration_attempt_owner_idx").on(t.ownerUserId),
	],
);

// Task-owned evidence survives import-ledger and account cleanup. Only deleting
// the task removes it; source, job, and owner IDs are provenance scalars.
export const taskNotificationActivation = pgTable(
	"task_notification_activation",
	{
		taskId: text("task_id")
			.primaryKey()
			.references(() => task.id, { onDelete: "cascade" }),
		status: text("status").notNull(),
		generation: integer("generation").notNull(),
		importOccurrenceCutoff: timestamp("import_occurrence_cutoff", {
			withTimezone: true,
		}),
		recipientGenerationCutoff: timestamp("recipient_generation_cutoff", {
			withTimezone: true,
		}),
		completionMode: text("completion_mode"),
		owningSourceId: text("owning_source_id"),
		owningOwnerUserId: text("owning_owner_user_id"),
		owningJobId: text("owning_job_id"),
		readinessOrdinal: integer("readiness_ordinal").notNull().default(0),
		blockedReason: text("blocked_reason"),
		manualReviewDigest: text("manual_review_digest"),
		expectedRelationshipDigest: text("expected_relationship_digest"),
		expectedRelationshipCount: integer("expected_relationship_count"),
		expectedRelationshipBytes: integer("expected_relationship_bytes"),
		expectedRelationships: jsonb("expected_relationships"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		index("task_notification_activation_job_idx").on(
			t.owningJobId,
			t.generation,
			t.status,
			t.readinessOrdinal,
			t.taskId,
		),
		check(
			"task_notification_activation_status",
			sql`${t.status} in ('pending', 'blocked', 'active')`,
		),
		check("task_notification_activation_generation", sql`${t.generation} > 0`),
		check(
			"task_notification_activation_readiness",
			sql`${t.readinessOrdinal} >= 0`,
		),
		check(
			"task_notification_activation_completion",
			sql`(${t.status} = 'active') = (${t.completionMode} is not null)
				and (${t.completionMode} is null or ${t.completionMode} in ('import', 'manual'))`,
		),
		check(
			"task_notification_activation_active_cutoffs",
			sql`${t.status} <> 'active' or (${t.importOccurrenceCutoff} is not null and ${t.recipientGenerationCutoff} is not null)`,
		),
		check(
			"task_notification_activation_cutoff_order",
			sql`${t.importOccurrenceCutoff} is null or ${t.recipientGenerationCutoff} is null or ${t.recipientGenerationCutoff} >= ${t.importOccurrenceCutoff}`,
		),
		check(
			"task_notification_activation_blocked_reason",
			sql`${t.blockedReason} is null or char_length(${t.blockedReason}) <= 128`,
		),
		check(
			"task_notification_activation_evidence",
			sql`(${t.expectedRelationships} is null and ${t.expectedRelationshipDigest} is null and ${t.expectedRelationshipCount} is null and ${t.expectedRelationshipBytes} is null)
				or (${t.expectedRelationships} is not null and jsonb_typeof(${t.expectedRelationships}) = 'object'
					and ${t.expectedRelationshipDigest} is not null
					and ${t.expectedRelationshipCount} is not null
					and ${t.expectedRelationshipBytes} is not null
					and ${t.expectedRelationshipDigest} ~ '^[0-9a-f]{64}$'
					and ${t.expectedRelationshipCount} between 0 and 50000
					and ${t.expectedRelationshipBytes} between 0 and 67108864
					and octet_length(${t.expectedRelationships}::text) = ${t.expectedRelationshipBytes})`,
		),
	],
);

export const taskNotificationActivationRelations = relations(
	taskNotificationActivation,
	({ one }) => ({
		task: one(task, {
			fields: [taskNotificationActivation.taskId],
			references: [task.id],
		}),
	}),
);

export const taskNotificationRecipient = pgTable(
	"task_notification_recipient",
	{
		taskId: text("task_id")
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "no action" }),
		active: boolean("active").notNull().default(false),
		generation: integer("generation").notNull(),
		cutoff: timestamp("cutoff", { withTimezone: true }),
		overdueSuppressedDueAt: timestamp("overdue_suppressed_due_at", {
			withTimezone: true,
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.taskId, t.userId] }),
		index("task_notification_recipient_user_idx").on(t.userId),
		index("task_notification_recipient_active_idx")
			.on(t.taskId, t.generation, t.userId)
			.where(sql`${t.active}`),
		check("task_notification_recipient_generation", sql`${t.generation} > 0`),
		check(
			"task_notification_recipient_active_cutoff",
			sql`not ${t.active} or ${t.cutoff} is not null`,
		),
	],
);
