// Write-permission custom mutators. Authorization is arbitrary code that runs
// server-side (and client-side for optimism). Role is looked up from the
// membership table via tx.run, then gates the write.
//
// Mutators run on both client (optimistic) and server (authoritative). Zero
// client cannot see Postgres column defaults, so every insert sets the
// client-invisible defaults (kind, completedDisplay, priority, dueAllDay, done,
// label.color) explicitly. FK cascades (task_label on task/label delete) also
// only apply server-side; subtask deletion has no DB cascade (parent_id is
// `no action`) and is done in-mutator.
import {
	defineMutator,
	defineMutators,
	type ReadonlyJSONValue,
	type Transaction,
} from "@rocicorp/zero";
import { z } from "zod";
import {
	accountSetupRequestSchema,
	planAccountSetupTransition,
} from "../domain/account-setup.ts";
import { expandAccountSetupContent } from "../domain/account-setup-content.ts";
import type { AccountSetupGeneratedIds } from "../domain/account-setup-storage.ts";
import {
	ACK_TERMINAL_STATUSES,
	type AckStore,
	ackedPatch,
	completeForAck,
} from "../domain/ack-complete.ts";
import { appearanceSchema } from "../domain/appearance.ts";
import { CONTENT_LIMITS, utf16String } from "../domain/content-limits.ts";
import {
	panelsUpdateSchema,
	panelsWriteSchema,
	validatePanelChanges,
} from "../domain/dashboard.ts";
import { AUTO_LOCK_CHOICES } from "../domain/e2e/auto-lock.ts";
import {
	MAX_REPEAT_EVERY_MIN,
	MAX_REPEATS_CAP,
} from "../domain/escalation-policy.ts";
import { FocusEarlyError, focusRequiredMs } from "../domain/focus-interval.ts";
import type { ListKind } from "../domain/icon-map.ts";
import {
	karmaForCompletion,
	karmaForHabit,
	karmaWrite,
} from "../domain/karma.ts";
import { localDay } from "../domain/local-day.ts";
import { LOCALES } from "../domain/locale.ts";
import {
	parseMentionEmails,
	parseMentions,
	personMatchesHandle,
} from "../domain/mention.ts";
import { MutatorError } from "../domain/mutator-error.ts";
import { parseMutatorInput } from "../domain/mutator-input.ts";
import {
	PRIVATE_ID_PATTERN,
	rejectPrivateMutationId,
} from "../domain/private-id.ts";
import { randomId } from "../domain/random-id.ts";
import {
	initialRRule,
	parseRule,
	transitionRecurrence,
} from "../domain/recurrence.ts";
import { ADMIN_ROLES, ROLES, type Role, WRITE_ROLES } from "../domain/role.ts";
import { keyBetween } from "../domain/sort-key.ts";
import {
	type InstantiatedList,
	type InstantiatedTask,
	instantiate,
	templateContentSchema,
	templateWriteContentSchema,
} from "../domain/template.ts";
import {
	filterWriteSchema,
	viewDisplayWriteSchema,
} from "../domain/view-filter.ts";
import { workspaceCreateSchema } from "../domain/workspace-create.ts";
import {
	commitAccountSetupState,
	ensureAccountSetupWorkspace,
	insertAccountSetupContent,
	lockAccountSetupState,
} from "./account-setup-store.ts";
import { ConcurrentChangeError } from "./concurrent-change.ts";
import { collectEvent } from "./event-sink.ts";
import {
	lockMembershipRoleChange,
	removeMembershipWithActivation,
} from "./membership-activation.ts";
import {
	type Dashboard,
	type HabitLog,
	type List,
	type Membership,
	type Schema,
	type User,
	type View,
	type Workspace,
	zql,
} from "./schema.gen.ts";
import {
	clearExplicitDueSuppression,
	deleteZeroListTasks,
	deleteZeroTaskChildren,
	lockZeroContainerWrite,
	lockZeroPreferenceUser,
	lockZeroTaskDeletion,
	lockZeroTaskWrite,
	reconcileZeroActiveRecipients,
} from "./task-activation.ts";
import { appendZeroCompletionEvent } from "./task-completion-history.ts";
import { createSharedWorkspace } from "./workspace-create.ts";

const DENIED = "access denied: need member+";
const denied = () => new MutatorError("denied", DENIED);

async function retireParentAttachments(
	tx: Transaction<Schema>,
	workspaceId: string,
	kind: "task" | "list" | "comment",
	id: string,
): Promise<void> {
	if (tx.location !== "server") return;
	const tasks =
		kind === "task"
			? "select id from task where id = $1 or parent_id = $1"
			: "select id from task where list_id = $1";
	const parents =
		kind === "comment"
			? "a.parent_kind = 'comment' and a.parent_id = $1"
			: `(a.parent_kind = 'task' and a.parent_id in (${tasks}))
		 or (a.parent_kind = 'comment' and a.parent_id in
		   (select id from comment where task_id in (${tasks})))
		 ${kind === "list" ? "or (a.parent_kind = 'list' and a.parent_id = $1)" : ""}`;
	// Unfinished transfers abort when they next validate the parent.
	await tx.dbTransaction.query(
		`update attachment a set state = 'deleting', deleted_at = now()
		 where a.workspace_id = $2 and a.state = 'committed' and (${parents})`,
		[id, workspaceId],
	);
}

async function roleInWorkspace(
	tx: Transaction<Schema>,
	userId: string,
	workspaceId: string,
): Promise<Role | null | undefined> {
	const rows = await tx.run(
		zql.membership.where("userId", userId).where("workspaceId", workspaceId),
	);
	return rows[0]?.role;
}

// Mentions resolve only to current members of the comment's workspace.
// Matching is personMatchesHandle, the same rule the picker uses to decide what
// it offered: an exact name match would make every user whose display name
// contains a space unmentionable, since a parsed handle never contains
// whitespace. Email matching runs only on the server; self-mentions are excluded.
async function resolveMentions(
	tx: Transaction<Schema>,
	body: string,
	workspaceId: string,
	authorId: string,
): Promise<string[]> {
	const handles = parseMentions(body);
	const emails = parseMentionEmails(body);
	if (handles.length === 0 && emails.length === 0) return [];
	const members = await tx.run(
		zql.membership
			.where("workspaceId", workspaceId)
			.where("id", "NOT LIKE", PRIVATE_ID_PATTERN)
			.related("user"),
	);
	const people: { id: string; name: string }[] = [];
	for (const m of members) {
		const u = m.user as User | undefined;
		if (u?.name && u.id !== authorId) people.push({ id: u.id, name: u.name });
	}
	const out: string[] = [];
	for (const handle of handles) {
		for (const person of people) {
			if (personMatchesHandle(person.name, handle) && !out.includes(person.id))
				out.push(person.id);
		}
	}
	if (tx.location === "server" && emails.length > 0) {
		const rows = await tx.dbTransaction.query(
			`select u.id from "user" u join membership m on m.user_id = u.id
			 where m.workspace_id = $1 and u.id <> $2 and lower(u.email) = any($3::text[])
			   and m.id not like $4`,
			[workspaceId, authorId, emails, PRIVATE_ID_PATTERN],
		);
		for (const row of rows) {
			if (typeof row.id !== "string")
				throw new Error("invalid mention recipient");
			if (!out.includes(row.id)) out.push(row.id);
		}
	}
	return out;
}

// Queuing a mention locks its recipient, so everyone a comment can touch is
// locked up front, users before the task, in the order every task write uses.
// Locking them after the insert deadlocks with a concurrent assignment.
async function lockCommentWrite(
	tx: Transaction<Schema>,
	authorId: string,
	taskId: string,
	mentioned: string[],
): Promise<void> {
	try {
		await lockZeroTaskWrite(tx, authorId, {
			taskIds: [taskId],
			allowPending: true,
			extraUserIds: mentioned,
		});
	} catch (error) {
		if (
			error instanceof Error &&
			/^Task activation .+ changed$/.test(error.message)
		)
			throw new ConcurrentChangeError(error.message, { cause: error });
		throw error;
	}
}

// Shared content-write gate. Callers resolve the workspace themselves (direct
// arg, or via list / task->list) and pass it in.
async function requireWrite(
	tx: Transaction<Schema>,
	userId: string,
	workspaceId: string,
): Promise<void> {
	const role = await roleInWorkspace(tx, userId, workspaceId);
	if (!role || !WRITE_ROLES.has(role)) throw denied();
}

async function requireFolderInWorkspace(
	tx: Transaction<Schema>,
	workspaceId: string,
	folderId: string | null | undefined,
	options: { lock?: boolean } = {},
): Promise<void> {
	if (folderId == null) return;
	const folder = await tx.run(zql.folder.where("id", folderId).one());
	if (!folder || folder.workspaceId !== workspaceId)
		throw new Error("folder not in list workspace");
	if (tx.location === "server" && options.lock !== false) {
		const rows = await tx.dbTransaction.query(
			"select id from folder where id=$1 and workspace_id=$2 for share",
			[folderId, workspaceId],
		);
		if (Array.from(rows).length !== 1)
			throw new Error("folder not in list workspace");
	}
}

async function lockContentWorkspace(
	tx: Transaction<Schema>,
	userId: string,
	workspaceId: string,
): Promise<void> {
	await requireWrite(tx, userId, workspaceId);
	if (tx.location !== "server") return;
	await lockZeroPreferenceUser(tx, userId);
	await tx.dbTransaction.query(
		"select id from workspace where id=$1 for share",
		[workspaceId],
	);
	const rows = await tx.dbTransaction.query(
		"select role from membership where user_id=$1 and workspace_id=$2 for share",
		[userId, workspaceId],
	);
	const role = Array.from(rows)[0]?.role;
	if (role !== "owner" && role !== "admin" && role !== "member") throw denied();
}

async function requireFocusTask(
	tx: Transaction<Schema>,
	userId: string,
	taskId: string,
): Promise<void> {
	const task = await tx.run(zql.task.where("id", taskId).related("list").one());
	if (!task?.list) throw new Error("task not found");
	const workspaceId = task.list.workspaceId;
	const noMembership = () =>
		new Error("access denied: need workspace membership");
	if (tx.location !== "server") {
		if (!(await roleInWorkspace(tx, userId, workspaceId))) throw noMembership();
		return;
	}
	await tx.dbTransaction.query(
		"select id from workspace where id=$1 for share",
		[workspaceId],
	);
	const seat = await tx.dbTransaction.query(
		"select id from membership where user_id=$1 and workspace_id=$2 for share",
		[userId, workspaceId],
	);
	if (Array.from(seat).length !== 1) throw noMembership();
	const list = await tx.dbTransaction.query(
		"select id from list where id=$1 and workspace_id=$2 for share",
		[task.list.id, workspaceId],
	);
	if (Array.from(list).length !== 1) throw noMembership();
	const current = await tx.dbTransaction.query(
		"select id from task where id=$1 and list_id=$2 for share",
		[taskId, task.list.id],
	);
	if (Array.from(current).length !== 1) throw noMembership();
}

// Shared creator-or-admin delete gate, used by list/template/comment/view/
// dashboard deletion. Admin+ may delete any row; a write-role holder may delete
// only one they own. `ownerLabel` is the noun the rejection names, so each
// caller's message reads as it did when this was five copies. A null ownerId is
// unclaimable and therefore admin-only.
async function requireCreatorOrAdminDelete(
	tx: Transaction<Schema>,
	userId: string,
	workspaceId: string,
	ownerId: string | null | undefined,
	ownerLabel: string,
): Promise<void> {
	const role = await roleInWorkspace(tx, userId, workspaceId);
	const canDelete =
		(role != null && ADMIN_ROLES.has(role)) ||
		(ownerId === userId && role != null && WRITE_ROLES.has(role));
	if (!canDelete)
		throw new Error(`access denied: need admin+ or ${ownerLabel}`);
}

// Update/reorder auth for a view: a personal view is the owner's alone; a
// workspace view follows the workspace write gate. (Delete is stricter:
// workspace-view delete goes through requireCreatorOrAdminDelete.)
async function requireViewEdit(
	tx: Transaction<Schema>,
	userId: string,
	view: View,
): Promise<void> {
	if (view.scope === "personal") {
		if (view.ownerId !== userId)
			throw new Error("access denied: view owner only");
		return;
	}
	if (!view.workspaceId) throw new Error("workspace view missing workspaceId");
	await requireWrite(tx, userId, view.workspaceId);
}

// Twin of requireViewEdit for dashboards: personal is owner-only; workspace
// follows the workspace write gate. (Delete is stricter, like view: it goes
// through requireCreatorOrAdminDelete.)
async function requireDashboardEdit(
	tx: Transaction<Schema>,
	userId: string,
	dashboard: Dashboard,
): Promise<void> {
	if (dashboard.scope === "personal") {
		if (dashboard.ownerId !== userId)
			throw new Error("access denied: dashboard owner only");
		return;
	}
	if (!dashboard.workspaceId)
		throw new Error("workspace dashboard missing workspaceId");
	await requireWrite(tx, userId, dashboard.workspaceId);
}

// Shared preamble for the two membership admin mutators (setRole, remove).
// Returns the target row once every guard has passed. The owner-count query is
// what makes "the last owner cannot be demoted or removed" hold; without it a
// workspace can be left with no one able to administer it and no way back.
//
// The owner-count check runs BEFORE the self-target check, not after: rule 3
// (only an owner may act on an owner row) plus rule 5/self-target together mean
// a non-self caller can never actually reach ownerCount === 1 for an owner
// target -- if the caller is a different owner, they are themselves counted,
// so the count is at least 2. The only caller who can ever hit ownerCount === 1
// is the sole owner acting on themselves, which the self-check would otherwise
// intercept first and mask with a different, less specific message. Checking
// owner-count first keeps the "last owner" rejection independently observable
// (and mutation-testable) without changing what is actually blocked.
async function requireMembershipAdmin(
	tx: Transaction<Schema>,
	callerId: string,
	membershipId: string,
	lastOwnerMessage: string,
	allowPersonalRemoval = false,
): Promise<{ target: Membership; callerRole: Role; ownerCount: number }> {
	const target = await tx.run(zql.membership.where("id", membershipId).one());
	if (!target) throw new Error("membership not found");
	const workspace = await tx.run(
		zql.workspace.where("id", target.workspaceId).one(),
	);
	if (!workspace) throw new Error("workspace not found");
	if ((workspace as Workspace).kind === "personal") {
		if (
			allowPersonalRemoval &&
			workspace.ownerId === callerId &&
			target.userId !== workspace.ownerId
		) {
			return { target, callerRole: "owner", ownerCount: 1 };
		}
		throw new Error("personal workspace membership is fixed");
	}
	const callerRole = await roleInWorkspace(tx, callerId, target.workspaceId);
	if (!callerRole || !ADMIN_ROLES.has(callerRole))
		throw new Error("access denied: need admin+");
	if (target.role === "owner" && callerRole !== "owner")
		throw new Error("access denied: only an owner may change an owner");
	const owners = await tx.run(
		zql.membership
			.where("workspaceId", target.workspaceId)
			.where("role", "owner"),
	);
	const ownerCount = owners.length;
	if (target.role === "owner" && ownerCount === 1)
		throw new Error(lastOwnerMessage);
	if (target.userId === callerId)
		throw new Error("access denied: cannot change your own membership");
	return { target, callerRole, ownerCount };
}

async function removeOptimisticMembership(
	tx: Transaction<Schema>,
	target: Membership,
): Promise<void> {
	const dependents = await tx.run(
		zql.managedAccount.where("guardianId", target.userId),
	);
	const names: string[] = [];
	for (const dependent of dependents) {
		const member = await tx.run(
			zql.membership
				.where("userId", dependent.userId)
				.where("workspaceId", target.workspaceId)
				.related("user")
				.one(),
		);
		if (member) names.push(member.user?.name ?? dependent.userId);
	}
	if (names.length)
		throw new MutatorError(
			"guardian_has_managed_members",
			"remove managed accounts from this workspace before removing their guardian",
			names,
		);
	// Assignment implies membership everywhere in this codebase (that is
	// the premise of invite-on-assign), so an assignee row for a
	// non-member is a row no query syncs and no UI can clear.
	const assignments = await tx.run(
		zql.taskAssignee.where("userId", target.userId),
	);
	for (const a of assignments) {
		const task = await tx.run(
			zql.task.where("id", a.taskId).related("list").one(),
		);
		const list = task?.list as List | undefined;
		if (list?.workspaceId === target.workspaceId)
			await tx.mutate.taskAssignee.delete({ id: a.id });
	}
	await tx.mutate.workspace.update({
		id: target.workspaceId,
		rotationRequired: true,
	});
	await tx.mutate.membership.delete({ id: target.id });
}

// `satisfies` ties the tuple to ListKind so a typo or removed kind fails to
// compile (twin of LIST_KINDS in domain/template.ts).
const LIST_KINDS = [
	"tasks",
	"shopping",
	"checklist",
	"project",
	"habits",
] as const satisfies readonly ListKind[];
const listKind = z.enum(LIST_KINDS);
const completedDisplay = z.enum(["sink", "keep", "hide"]);
const templateKind = z.enum(["list", "task"]);

// Keep JSON-valued mutator inputs compatible with Zero's generated types,
// while parsing and storing only the recognized fields.
function jsonArg<T>(schema: z.ZodType<T>) {
	return z
		.preprocess((value: ReadonlyJSONValue) => value, schema)
		.transform((value) => value as ReadonlyJSONValue);
}

const viewFilterArg = jsonArg(filterWriteSchema);
const viewDisplayArg = jsonArg(viewDisplayWriteSchema);
const dashboardPanelsArg = jsonArg(panelsWriteSchema);
const dashboardPanelChangesArg = z.preprocess(
	(value: ReadonlyJSONValue) => value,
	panelsUpdateSchema,
);
const idArg = z.string().max(CONTENT_LIMITS.id);
const sortKeyArg = z.string().max(CONTENT_LIMITS.sortKey);
const titleArg = z.string().max(CONTENT_LIMITS.title);
const notesArg = z.string().max(CONTENT_LIMITS.notes);
const listIconArg = z.string().max(CONTENT_LIMITS.listIcon);
const folderNameArg = titleArg;
const labelNameArg = z.string().max(CONTENT_LIMITS.labelName);
const labelColorArg = z.string().max(CONTENT_LIMITS.labelColor);
const categoryArg = z.string().max(CONTENT_LIMITS.category);
const commentArg = z.string().max(CONTENT_LIMITS.comment);
const savedNameArg = z.string().min(1).max(CONTENT_LIMITS.savedName);
const savedIconArg = z.string().max(CONTENT_LIMITS.savedIcon);
const habitDateArg = z.string().max(10);
const dateArg = habitDateArg.regex(/^\d{4}-\d{2}-\d{2}$/);
const clockArg = z
	.string()
	.length(5)
	.regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const fallbackUserArg = z.string().max(CONTENT_LIMITS.fallbackUserId);

// The caller's IANA zone, or the column default when they have no pref row --
// the same "UTC" fallback recipients.ts DEFAULT_PREF uses. Karma and habit-log
// days are keyed to this zone (localDay), never to UTC.
async function callerTimeZone(
	tx: Transaction<Schema>,
	userId: string,
): Promise<string> {
	const pref = await tx.run(zql.userPref.where("id", userId).one());
	return pref?.timezone ?? "UTC";
}

async function changeKarma(
	tx: Transaction<Schema>,
	userId: string,
	delta: number,
	now: number,
): Promise<void> {
	// A reopen can change another member's score while they earn points elsewhere.
	if (tx.location === "server")
		await tx.dbTransaction.query(
			"select user_id from karma where user_id = $1 for no key update",
			[userId],
		);
	const existing = await tx.run(zql.karma.where("userId", userId).one());
	const next = karmaWrite(existing?.points ?? 0, delta);
	if (existing) {
		await tx.mutate.karma.update({ userId, ...next, updatedAt: now });
	} else if (delta > 0) {
		await tx.mutate.karma.insert({ userId, ...next, updatedAt: now });
	}
}

async function unlinkTaskKarma(tx: Transaction<Schema>, taskId: string) {
	if (tx.location !== "server") return;
	// An older app can reopen the task during rollback and leave its award linked.
	await tx.dbTransaction.query(
		"update karma_event set task_id = null where task_id = $1",
		[taskId],
	);
}

async function awardKarma(
	tx: Transaction<Schema>,
	userId: string,
	delta: number,
	reason: string,
	dateStr: string,
	taskId?: string,
): Promise<void> {
	const now = Date.now();
	const id = randomId();
	await changeKarma(tx, userId, delta, now);
	await tx.mutate.karmaEvent.insert({
		id,
		userId,
		date: dateStr,
		delta,
		reason,
		createdAt: now,
	});
	if (tx.location === "server" && taskId !== undefined) {
		await unlinkTaskKarma(tx, taskId);
		await tx.dbTransaction.query(
			"update karma_event set task_id = $1 where id = $2",
			[taskId, id],
		);
	}
}

async function revokeTaskKarma(
	tx: Transaction<Schema>,
	taskId: string,
	now: number,
): Promise<void> {
	if (tx.location !== "server") return;
	const [award] = Array.from(
		await tx.dbTransaction.query(
			'select id, user_id as "userId", delta from karma_event where task_id = $1',
			[taskId],
		),
	) as { id: string; userId: string; delta: number }[];
	if (!award) return;
	await changeKarma(tx, award.userId, -award.delta, now);
	await tx.dbTransaction.query("delete from karma_event where id = $1", [
		award.id,
	]);
}

async function lockHabitOccurrence(
	tx: Transaction<Schema>,
	userId: string,
	habitId: string,
	date: string,
	canUndo: boolean,
) {
	const taskQuery = zql.task.where("id", habitId).related("list").one();
	const observed = await tx.run(taskQuery);
	if (!observed) throw new Error("habit not found");
	await requireWrite(tx, userId, (observed.list as List).workspaceId);
	const logQuery = zql.habitLog
		.where("habitId", habitId)
		.where("date", date)
		.one();
	const creditedUser =
		canUndo && tx.location === "server"
			? (await tx.run(logQuery))?.completedBy
			: null;
	// The compensation's ledger row references the original recipient.
	const locked = await lockZeroTaskWrite(tx, userId, {
		taskIds: [habitId],
		relatedUserIds: creditedUser ? [creditedUser] : [],
	});
	const habit = await tx.run(taskQuery);
	if (!habit) throw new Error("habit not found");
	const existing = await tx.run(logQuery);
	if (
		canUndo &&
		tx.location === "server" &&
		existing?.completedBy &&
		!locked.userIds.includes(existing.completedBy)
	)
		throw new ConcurrentChangeError("habit completion attribution changed");
	return { habit, existing };
}

function validateHabitLog(
	kind: string | null | undefined,
	date: string,
	now: number,
) {
	if (kind !== "habits")
		throw new MutatorError(
			"habit_list_required",
			"task is not on a habits list",
		);
	// A queued log can predate today's preferences or even the server's task row.
	const latestDay = localDay(new Date(now), "Pacific/Kiritimati");
	if (
		!z.iso.date().safeParse(date).success ||
		date.startsWith("0000") ||
		date > latestDay
	)
		throw new MutatorError(
			"habit_date_invalid",
			"invalid or future habit date",
		);
}

async function undoHabitKarma(
	tx: Transaction<Schema>,
	actorId: string,
	log: HabitLog,
) {
	const { completedBy, date } = log;
	const delta = log.karmaDelta ?? 0;
	if (
		log.status === "done" &&
		completedBy &&
		delta > 0 &&
		(tx.location === "server" || completedBy === actorId)
	) {
		await awardKarma(tx, completedBy, -delta, "habit_undo", date);
	}
}

// Per-user pref caps (fail-closed, mirroring the M1c z.custom/safeParse posture):
// concrete object schemas validated behind ReadonlyJSONValue so a malformed or
// oversized blob is rejected at write time while the json insert type is kept.
const karmaGoalsSchema = z.object({
	daily: z.number().int().min(0).max(1000),
	weekly: z.number().int().min(0).max(1000),
});
const vacationSchema = z.object({
	active: z.boolean(),
	until: dateArg.optional(),
});
const focusSchema = z.object({
	workMin: z.number().int().min(1).max(180),
	breakMin: z.number().int().min(1).max(180),
	longBreakMin: z.number().int().min(1).max(180),
	roundsPerLongBreak: z.number().int().min(1).max(12),
	autoCycle: z.boolean(),
});
const karmaGoalsArg = jsonArg(karmaGoalsSchema);
const vacationArg = jsonArg(vacationSchema);
const focusArg = jsonArg(focusSchema);

// M3a: per-user notification defaults. Validation here is what makes the
// scheduler's fail-loud read path (zoned.ts / quiet-hours.ts / escalation.ts)
// safe -- a value that passes here must not throw there.
function isValidTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}
const timezoneArg = z
	.string()
	.max(CONTENT_LIMITS.timezone)
	.refine(isValidTimeZone, {
		message: "invalid IANA timezone",
	});
// M-i18n: recipient locale for cross-device sync + server-rendered mail/notifications.
const localeArg = z
	.enum(LOCALES as unknown as [string, ...string[]])
	.nullable();
const themeArg = z.enum(["light", "dark"]).nullable();
// M-E2E: minutes the keyring stays unlocked. Constrained to the four offered
// choices rather than a numeric range -- a stored 7 has no label in the Select,
// so it would render as an empty control the user cannot correct.
const autoLockArg = z
	.union([
		z.literal(AUTO_LOCK_CHOICES[0]),
		z.literal(AUTO_LOCK_CHOICES[1]),
		z.literal(AUTO_LOCK_CHOICES[2]),
		z.literal(AUTO_LOCK_CHOICES[3]),
	])
	.nullable();
// S5: equal start and end is rejected, not reinterpreted. The domain reads it
// as "never quiet" (the opposite of what a user setting both to 22:00 intends),
// and the alternative reading -- quiet all day -- would park every non-urgent
// reminder with no wake time. All-day quiet already has a primitive: turn the
// channel off.
const quietHoursSchema = z
	.object({
		start: clockArg,
		end: clockArg,
	})
	.strict()
	.refine((q) => q.start !== q.end, {
		message: "quiet hours start and end must differ",
	});
const quietHoursArg = jsonArg(quietHoursSchema.nullable());
// maxRepeats caps at 20: smallint permits 32767, and repeatEveryMin: 1 with an
// uncapped maxRepeats turns one reminder into thousands of pushes on a real
// phone -- self-inflicted, but it can exhaust the per-user outbox cap and
// black out that user's legitimate reminders.
const escalationDefaultsSchema = z.object({
	// Same bounds as the per-task columns in task.update: the two levels merge
	// into one policy, so a value legal at one and not the other is a trap.
	repeatEveryMin: z
		.number()
		.int()
		.positive()
		.max(MAX_REPEAT_EVERY_MIN)
		.nullable(),
	maxRepeats: z.number().int().min(0).max(MAX_REPEATS_CAP).nullable(),
	fallbackUserId: fallbackUserArg.nullable(),
});
const escalationDefaultsArg = jsonArg(escalationDefaultsSchema.nullable());

// Escalation fallback must be a co-member: without this, any caller could name
// any user id in the instance as their fallback and, after the first
// escalation, that stranger starts receiving pushes carrying attacker-
// controlled task titles from a workspace they never joined. Mirrors
// task.assign's assigneeRole check, widened from "member of this one
// workspace" to "shares any workspace with the caller".
async function sharesWorkspace(
	tx: Transaction<Schema>,
	userA: string,
	userB: string,
): Promise<boolean> {
	const mine = await tx.run(zql.membership.where("userId", userA));
	const workspaceIds = new Set(mine.map((m) => m.workspaceId));
	if (workspaceIds.size === 0) return false;
	const theirs = await tx.run(zql.membership.where("userId", userB));
	return theirs.some((m) => workspaceIds.has(m.workspaceId));
}

// Deterministic id generator seeded from a client-supplied id, so an
// instantiate mutator produces identical ids on the optimistic client and the
// authoritative server. First id is the seed itself (the list/root-task id the
// client passed); children are `${seed}-N`.
function seededIds(seed: string): () => string {
	let n = 0;
	return () => {
		const id = n === 0 ? seed : `${seed}-${n}`;
		n++;
		return id;
	};
}

// Creation provenance is authoritative only after the server accepts the write.
const taskCreatedAt = (tx: Transaction<Schema>): number | null =>
	tx.location === "server" ? Date.now() : null;

// Insert one instantiated task, applying the client-invisible column defaults
// (done, dueAllDay, priority) exactly like task.create does.
async function insertInstantiatedTask(
	tx: Transaction<Schema>,
	t: InstantiatedTask,
): Promise<void> {
	if (await tx.run(zql.task.where("id", t.id).one()))
		throw new Error("task creation conflicts with existing state");
	if (t.parentId !== undefined) {
		const parent = await tx.run(zql.task.where("id", t.parentId).one());
		if (!parent || parent.listId !== t.listId || parent.parentId != null)
			throw new Error("parent not in target list");
	}
	await tx.mutate.task.insert({
		hasImportActivation: false,
		id: t.id,
		createdAt: taskCreatedAt(tx),
		listId: t.listId,
		title: t.title,
		sortKey: t.sortKey,
		done: false,
		dueAllDay: false,
		priority: t.priority ?? 0,
		...(t.parentId !== undefined ? { parentId: t.parentId } : {}),
		...(t.notes !== undefined ? { notes: t.notes } : {}),
		...(t.quantity !== undefined ? { quantity: t.quantity } : {}),
		...(t.unit !== undefined ? { unit: t.unit } : {}),
		...(t.category !== undefined ? { category: t.category } : {}),
	});
	// Zero inserts ignore primary-key conflicts, including concurrent inserts.
	const created = await tx.run(zql.task.where("id", t.id).one());
	if (
		!created ||
		created.listId !== t.listId ||
		(created.parentId ?? null) !== (t.parentId ?? null)
	)
		throw new Error("task creation conflicts with existing state");
}

// Insert an instantiated list plus its tasks (the shared tail of both
// instantiate mutators). The caller has already resolved the target workspace
// and checked write access.
async function insertInstantiatedList(
	tx: Transaction<Schema>,
	ownerId: string,
	workspaceId: string,
	list: InstantiatedList,
	tasks: InstantiatedTask[],
	folderId?: string,
): Promise<void> {
	await lockContentWorkspace(tx, ownerId, workspaceId);
	await requireFolderInWorkspace(tx, workspaceId, folderId);
	if (await tx.run(zql.list.where("id", list.id).one()))
		throw new Error("list creation conflicts with existing state");
	await tx.mutate.list.insert({
		id: list.id,
		workspaceId,
		ownerId,
		title: list.title,
		kind: list.kind,
		sortKey: list.sortKey,
		completedDisplay: "sink",
		...(list.icon !== undefined ? { icon: list.icon } : {}),
		...(folderId !== undefined ? { folderId } : {}),
	});
	const created = await tx.run(zql.list.where("id", list.id).one());
	if (
		!created ||
		created.workspaceId !== workspaceId ||
		created.ownerId !== ownerId ||
		(created.folderId ?? null) !== (folderId ?? null)
	)
		throw new Error("list creation conflicts with existing state");
	await lockZeroContainerWrite(tx, ownerId, { listId: list.id });
	for (const t of tasks) await insertInstantiatedTask(tx, t);
}

// Zero-side implementation of the shared ack completion port. The capability
// route implements the same port over its Drizzle transaction, so the policy
// (role gate, habits-vs-task branching, viewer handling) lives in exactly one
// place while each entry point keeps its own transaction mechanism.
function zeroAckStore(tx: Transaction<Schema>): AckStore {
	return {
		async task(taskId) {
			const row = await tx.run(
				zql.task.where("id", taskId).related("list").one(),
			);
			if (!row) return null;
			const list = row.list as List;
			return {
				id: row.id,
				workspaceId: list.workspaceId,
				// The Zero client cannot see Postgres column defaults; `tasks`
				// mirrors the list.kind default.
				listKind: list.kind ?? "tasks",
				rrule: row.rrule ?? null,
				recurrenceRelative: row.recurrenceRelative ?? false,
				recurrenceAnchorAt: row.recurrenceAnchorAt ?? null,
				recurrenceConsumed: row.recurrenceConsumed ?? null,
				dueAt: row.dueAt ?? null,
				dueAllDay: row.dueAllDay ?? false,
				done: row.done ?? false,
				priority: row.priority ?? 0,
			};
		},
		async role(userId, workspaceId) {
			return (await roleInWorkspace(tx, userId, workspaceId)) ?? null;
		},
		async timezone(userId) {
			return await callerTimeZone(tx, userId);
		},
		async updateTask(id, patch) {
			await tx.mutate.task.update({
				id,
				done: patch.done,
				completedAt: patch.completedAt,
				...(patch.dueAt === undefined ? {} : { dueAt: patch.dueAt }),
				...(patch.recurrenceAnchorAt === undefined
					? {}
					: { recurrenceAnchorAt: patch.recurrenceAnchorAt }),
				...(patch.recurrenceConsumed === undefined
					? {}
					: { recurrenceConsumed: patch.recurrenceConsumed }),
			});
		},
		async habitLog(habitId, date) {
			const row = await tx.run(
				zql.habitLog.where("habitId", habitId).where("date", date).one(),
			);
			return row
				? { id: row.id, status: row.status, karmaDelta: row.karmaDelta ?? 0 }
				: null;
		},
		async putHabitLog(row) {
			if (row.existingId) {
				await tx.mutate.habitLog.update({
					id: row.existingId,
					status: "done",
					karmaDelta: row.karmaDelta,
					completedAt: row.completedAt,
					completedBy: row.completedBy,
				});
				return;
			}
			await tx.mutate.habitLog.insert({
				id: randomId(),
				habitId: row.habitId,
				date: row.date,
				status: "done",
				karmaDelta: row.karmaDelta,
				completedAt: row.completedAt,
				completedBy: row.completedBy,
			});
		},
		async awardKarma(userId, delta, reason, date, taskId) {
			await awardKarma(tx, userId, delta, reason, date, taskId);
		},
		async appendEvent(event) {
			await appendZeroCompletionEvent(tx, event);
		},
	};
}

function recurrenceTransition(
	task: {
		rrule: string | null;
		dueAt: number | Date | null;
		recurrenceRelative: boolean | null;
		recurrenceAnchorAt?: number | Date | null;
		recurrenceConsumed?: number | null;
		done: boolean | null;
	},
	now: number,
) {
	if (!task.rrule) throw new Error("not a recurring task");
	const result = transitionRecurrence(
		{
			rrule: task.rrule,
			relative: task.recurrenceRelative ?? false,
			anchorAt:
				task.recurrenceAnchorAt == null
					? null
					: new Date(task.recurrenceAnchorAt),
			dueAt:
				task.dueAt == null && task.recurrenceAnchorAt == null
					? null
					: new Date(task.dueAt ?? task.recurrenceAnchorAt ?? 0),
			consumed: task.recurrenceConsumed ?? null,
			exhausted: task.done ?? false,
		},
		new Date(now),
	);
	if (result.status === "capped" || result.status === "needs-start")
		throw new Error(`recurrence ${result.status}`);
	return {
		dueAt: result.series.dueAt?.getTime() ?? null,
		recurrenceAnchorAt: result.series.anchorAt?.getTime() ?? null,
		recurrenceConsumed: result.series.consumed,
		done: result.series.exhausted,
		completedAt: result.series.exhausted ? now : null,
	};
}

// Bounds only: the number format is a client rule, since replayed offline
// writes from before it may carry legacy free text (domain/quantity.ts).
const quantityArg = z
	.string()
	.max(CONTENT_LIMITS.quantityInput)
	.trim()
	.pipe(utf16String(CONTENT_LIMITS.quantity));
const unitArg = z
	.string()
	.max(CONTENT_LIMITS.quantityInput)
	.trim()
	.pipe(utf16String(CONTENT_LIMITS.unit));

const keymapArg = z
	.record(
		z.string().max(CONTENT_LIMITS.keymapAction),
		z
			.array(
				z
					.array(z.string().max(CONTENT_LIMITS.keymapKey))
					.max(CONTENT_LIMITS.keymapSequence),
			)
			.max(CONTENT_LIMITS.keymapBindings),
	)
	.superRefine((keymap, ctx) => {
		if (Object.keys(keymap).length > CONTENT_LIMITS.keymapEntries)
			ctx.addIssue({
				code: "too_big",
				origin: "record",
				maximum: CONTENT_LIMITS.keymapEntries,
				inclusive: true,
			});
	})
	.meta({ maxProperties: CONTENT_LIMITS.keymapEntries });

// Parse within the execution callback so a size refusal carries our app
// error code and limit through both Zero's optimistic and server results.
function defineCheckedMutator<
	Input extends ReadonlyJSONValue,
	Output extends ReadonlyJSONValue,
>(
	inputSchema: z.ZodType<Output, Input>,
	execute: (options: {
		tx: Transaction<Schema>;
		ctx: { id: string };
		args: Output;
	}) => Promise<void>,
) {
	return {
		...defineMutator<Input>(async ({ tx, ctx, args }) => {
			rejectPrivateMutationId(args);
			await execute({ tx, ctx, args: parseMutatorInput(inputSchema, args) });
		}),
		inputSchema,
	};
}

export const mutatorDefinitions = {
	accountSetup: {
		apply: defineCheckedMutator(
			accountSetupRequestSchema,
			async ({ tx, ctx, args }) => {
				// IDs and the receipt are authoritative; do not invent optimistic content.
				if (tx.location !== "server") return;
				const previous = await lockAccountSetupState(tx, ctx.id);
				const transition = planAccountSetupTransition(previous, args);
				if (transition.kind === "replay") return;
				let generated: AccountSetupGeneratedIds | null = null;
				if (transition.state.outcome === "completed") {
					const workspaceId = await ensureAccountSetupWorkspace(tx, ctx.id);
					const content = expandAccountSetupContent(
						args,
						workspaceId,
						randomId,
					);
					await insertAccountSetupContent(tx, ctx.id, workspaceId, content);
					generated = {
						version: 1 as const,
						workspaceId,
						...content.generatedIds,
					};
				}
				await commitAccountSetupState(
					tx,
					ctx.id,
					previous.revision,
					transition.state,
					generated,
				);
			},
		),
	},
	workspace: {
		create: defineCheckedMutator(
			workspaceCreateSchema,
			async ({ tx, ctx, args }) => {
				await createSharedWorkspace(tx, ctx.id, args);
			},
		),
	},
	task: {
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				listId: idArg,
				title: titleArg,
				sortKey: sortKeyArg,
				notes: notesArg.optional(),
				dueAt: z.number().nullable().optional(),
				dueAllDay: z.boolean().optional(),
				priority: z.number().optional(),
				parentId: idArg.nullable().optional(),
				quantity: quantityArg.optional(),
				unit: unitArg.optional(),
				category: categoryArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const list = await tx.run(zql.list.where("id", args.listId).one());
				if (!list) throw new Error("list not found");
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroContainerWrite(tx, ctx.id, {
					listId: args.listId,
					allowPending: true,
				});
				if (args.parentId != null) {
					const parent = await tx.run(
						zql.task.where("id", args.parentId).one(),
					);
					if (!parent) throw new Error("parent task not found");
					if (parent.parentId != null)
						throw new Error("subtasks are one level");
					if (parent.listId !== args.listId)
						throw new Error("parent in different list");
				}
				const rrule = initialRRule(list.kind, args.parentId);
				const recurrenceAnchorAt = rrule ? (args.dueAt ?? Date.now()) : null;
				await tx.mutate.task.insert({
					hasImportActivation: false,
					id: args.id,
					createdAt: taskCreatedAt(tx),
					listId: args.listId,
					title: args.title,
					sortKey: args.sortKey,
					done: false,
					dueAllDay: args.dueAllDay ?? false,
					priority: args.priority ?? 0,
					...(args.notes !== undefined ? { notes: args.notes } : {}),
					...(args.dueAt !== undefined ? { dueAt: args.dueAt } : {}),
					...(args.parentId != null ? { parentId: args.parentId } : {}),
					...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
					...(args.unit !== undefined ? { unit: args.unit } : {}),
					...(args.category !== undefined ? { category: args.category } : {}),
					...(rrule != null
						? { rrule, recurrenceAnchorAt, recurrenceConsumed: 0 }
						: {}),
				});
			},
		),
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				title: titleArg.optional(),
				done: z.boolean().optional(),
				notes: notesArg.nullable().optional(),
				dueAt: z.number().nullable().optional(),
				dueAllDay: z.boolean().optional(),
				priority: z.number().optional(),
				quantity: quantityArg.nullable().optional(),
				unit: unitArg.nullable().optional(),
				category: categoryArg.nullable().optional(),
				sortKey: sortKeyArg.optional(),
				rrule: z
					.string()
					.max(CONTENT_LIMITS.recurrenceRule)
					.nullable()
					.optional(),
				recurrenceRelative: z.boolean().optional(),
				reminderTime: clockArg.nullable().optional(),
				// Per-task reminder policy (M3a). null on any of the three escalation
				// columns means "inherit the user default", never "disabled".
				urgent: z.boolean().optional(),
				repeatEveryMin: z
					.number()
					.int()
					.positive()
					.max(MAX_REPEAT_EVERY_MIN)
					.nullable()
					.optional(),
				maxRepeats: z
					.number()
					.int()
					.min(0)
					.max(MAX_REPEATS_CAP)
					.nullable()
					.optional(),
				fallbackUserId: fallbackUserArg.nullable().optional(),
			}),
			async ({ tx, ctx, args }) => {
				let task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				let list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.id],
					extraUserIds: args.fallbackUserId ? [args.fallbackUserId] : [],
				});
				task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				list = task.list as List;
				// Fail loud before any write if a non-null rrule is malformed, so the
				// complete/skip paths never read back an unparseable recurrence.
				if (args.rrule != null) parseRule(args.rrule);
				const now = Date.now();
				const effRrule =
					args.rrule !== undefined ? args.rrule : (task.rrule ?? null);
				const effDueAt = args.dueAt !== undefined ? args.dueAt : task.dueAt;
				const effRelative =
					args.recurrenceRelative ?? task.recurrenceRelative ?? false;
				const scheduleChanged =
					effRrule !== (task.rrule ?? null) ||
					effRelative !== (task.recurrenceRelative ?? false) ||
					(args.dueAt !== undefined && args.dueAt !== task.dueAt);
				const reset = effRrule !== null && scheduleChanged;
				const effDone =
					args.done ??
					(reset && (task.rrule ?? null) !== null ? false : task.done);
				if (effRrule !== null && effDone && (!task.done || scheduleChanged))
					throw new Error(
						"cannot mark a recurring task done while its series is live; use task.complete",
					);
				if (
					effRrule !== null &&
					task.done &&
					!scheduleChanged &&
					args.done === false
				)
					throw new Error(
						"reset recurrence schedule before reopening an exhausted series",
					);
				const recurrenceState =
					effRrule === null
						? { recurrenceAnchorAt: null, recurrenceConsumed: null }
						: reset
							? { recurrenceAnchorAt: effDueAt ?? now, recurrenceConsumed: 0 }
							: {};
				// The escalation fallback receives this task's title on a push, so it
				// must be a member of the task's own workspace -- narrower than the
				// user-level default's "shares any workspace with you". The scheduler
				// re-checks at fire time, since memberships change in between.
				if (args.fallbackUserId != null) {
					const fallbackRole = await roleInWorkspace(
						tx,
						args.fallbackUserId,
						list.workspaceId,
					);
					if (!fallbackRole)
						throw new Error("escalation fallback is not a member");
				}
				const doneChanged = Boolean(effDone) !== Boolean(task.done);
				const completed = doneChanged
					? { completedAt: effDone ? now : null }
					: {};
				await tx.mutate.task.update({
					id: args.id,
					...(args.title !== undefined ? { title: args.title } : {}),
					...(args.done !== undefined || reset ? { done: effDone } : {}),
					...completed,
					...recurrenceState,
					...(args.notes !== undefined ? { notes: args.notes } : {}),
					...(args.dueAt !== undefined ? { dueAt: args.dueAt } : {}),
					...(args.dueAllDay !== undefined
						? { dueAllDay: args.dueAllDay }
						: {}),
					...(args.priority !== undefined ? { priority: args.priority } : {}),
					...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
					...(args.unit !== undefined ? { unit: args.unit } : {}),
					...(args.category !== undefined ? { category: args.category } : {}),
					...(args.sortKey !== undefined ? { sortKey: args.sortKey } : {}),
					...(args.rrule !== undefined ? { rrule: args.rrule } : {}),
					...(args.recurrenceRelative !== undefined
						? { recurrenceRelative: args.recurrenceRelative }
						: {}),
					...(args.reminderTime !== undefined
						? { reminderTime: args.reminderTime }
						: {}),
					...(args.urgent !== undefined ? { urgent: args.urgent } : {}),
					...(args.repeatEveryMin !== undefined
						? { repeatEveryMin: args.repeatEveryMin }
						: {}),
					...(args.maxRepeats !== undefined
						? { maxRepeats: args.maxRepeats }
						: {}),
					...(args.fallbackUserId !== undefined
						? { fallbackUserId: args.fallbackUserId }
						: {}),
				});
				await clearExplicitDueSuppression(
					tx,
					args.id,
					task.dueAt ?? null,
					args.dueAt,
				);
				if (doneChanged) {
					if (effDone) await unlinkTaskKarma(tx, args.id);
					else await revokeTaskKarma(tx, args.id, now);
					await appendZeroCompletionEvent(tx, {
						taskId: args.id,
						actorUserId: ctx.id,
						recordedAt: now,
						origin: "member_mutation",
						action: effDone ? "complete" : "reopen",
						beforeDueAt: task.dueAt ?? null,
						beforeDueAllDay: task.dueAllDay ?? false,
						beforeDone: task.done ?? false,
						afterDueAt:
							args.dueAt === undefined ? (task.dueAt ?? null) : args.dueAt,
						afterDone: effDone ?? false,
					});
				}
			},
		),
		move: defineCheckedMutator(
			z.object({ id: idArg, listId: idArg, sortKey: sortKeyArg }),
			async ({ tx, ctx, args }) => {
				const target = await tx.run(zql.list.where("id", args.listId).one());
				if (!target) throw new Error("list not found");
				await requireWrite(tx, ctx.id, target.workspaceId);
				const task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				await requireWrite(tx, ctx.id, (task.list as List).workspaceId);
				const locked = await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.id],
					targetListIds: [args.listId],
					includeChildren: task.listId !== args.listId,
				});
				const current = await tx.run(zql.task.where("id", args.id).one());
				if (!current) throw new Error("task not found");
				if (current.listId !== args.listId) {
					// A subtask must stay in its parent's list; only parents relocate,
					// and their children cascade to the target list (same-list invariant
					// that task.create enforces).
					if (current.parentId != null)
						throw new Error("subtask must stay in its parent's list");
					const children = await tx.run(zql.task.where("parentId", args.id));
					if (children.some((child) => !locked.taskIds.includes(child.id)))
						throw new Error("Task activation children changed");
					for (const child of children) {
						await tx.mutate.task.update({ id: child.id, listId: args.listId });
					}
				}
				await tx.mutate.task.update({
					id: args.id,
					listId: args.listId,
					sortKey: args.sortKey,
				});
				if (current.listId !== args.listId)
					for (const id of locked.taskIds)
						await reconcileZeroActiveRecipients(tx, id, locked, true);
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroTaskDeletion(tx, ctx.id, args.id);
				await retireParentAttachments(tx, list.workspaceId, "task", args.id);
				// parent_id FK is `no action`: delete children explicitly first.
				if (tx.location === "server") await deleteZeroTaskChildren(tx, args.id);
				else {
					const children = await tx.run(zql.task.where("parentId", args.id));
					for (const child of children)
						await tx.mutate.task.delete({ id: child.id });
				}
				await tx.mutate.task.delete({ id: args.id });
			},
		),
		// Assign an existing workspace member to a task. Non-members never reach
		// here: they go through invite.create (attachKind 'assign'), which attaches
		// on accept. Idempotent on the deterministic `taskId:userId` pair.
		assign: defineCheckedMutator(
			z.object({ taskId: idArg, userId: idArg }),
			async ({ tx, ctx, args }) => {
				const task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				const locked = await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.taskId],
					extraUserIds: [args.userId],
				});
				const assigneeRole = await roleInWorkspace(
					tx,
					args.userId,
					list.workspaceId,
				);
				if (!assigneeRole) throw new Error("assignee not a member");
				const id = `${args.taskId}:${args.userId}`;
				const existing = await tx.run(zql.taskAssignee.where("id", id).one());
				if (existing) return; // already assigned; no-op
				await tx.mutate.taskAssignee.insert({
					id,
					taskId: args.taskId,
					userId: args.userId,
				});
				await reconcileZeroActiveRecipients(tx, args.taskId, locked);
				// Assigning yourself is not news. Collected, not enqueued: the
				// server queues this in the same transaction (server/notifications/
				// events.ts); on the client it is a no-op.
				if (args.userId !== ctx.id) {
					collectEvent({
						recipientUserId: args.userId,
						event: {
							kind: "assign",
							taskId: args.taskId,
							taskTitle: task.title,
							actorUserId: ctx.id,
						},
					});
				}
			},
		),
		unassign: defineCheckedMutator(
			z.object({ taskId: idArg, userId: idArg }),
			async ({ tx, ctx, args }) => {
				const task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				const locked = await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.taskId],
				});
				const id = `${args.taskId}:${args.userId}`;
				const existing = await tx.run(zql.taskAssignee.where("id", id).one());
				if (existing) {
					await tx.mutate.taskAssignee.delete({ id });
					await reconcileZeroActiveRecipients(tx, args.taskId, locked);
				}
			},
		),
		// Complete a task: for a recurring task advance to the next occurrence
		// (series continues); otherwise mark done. Karma is awarded on every real
		// completion, including each recurring occurrence. Recurrence is computed
		// before any mutate so a malformed rrule aborts with zero writes.
		complete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				let task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				let list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroTaskWrite(tx, ctx.id, { taskIds: [args.id] });
				task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				list = task.list as List;
				// Habits are task rows in a kind=habits list; they complete only via
				// habit.log. Reject before any mutate/karma so a habit id cannot
				// double-award task karma and advance the habit's dueAt.
				if (list.kind === "habits")
					throw new Error("habits complete via habit.log");
				const now = Date.now();
				// A done task, including an exhausted recurring series, has no current
				// occurrence to complete. Live recurring tasks remain open between calls.
				if (task.done) return;
				let afterDueAt = task.dueAt ?? null;
				let afterDone = true;
				if (task.rrule) {
					const transition = recurrenceTransition(task, now);
					afterDueAt = transition.dueAt;
					afterDone = transition.done;
					await tx.mutate.task.update({ id: args.id, ...transition });
				} else {
					await tx.mutate.task.update({
						id: args.id,
						done: true,
						completedAt: now,
					});
				}
				await awardKarma(
					tx,
					ctx.id,
					karmaForCompletion("task", task.priority ?? 0),
					"task_complete",
					localDay(new Date(now), await callerTimeZone(tx, ctx.id)),
					afterDone ? task.id : undefined,
				);
				await appendZeroCompletionEvent(tx, {
					taskId: args.id,
					actorUserId: ctx.id,
					recordedAt: now,
					origin: "member_mutation",
					action: "complete",
					beforeDueAt: task.dueAt ?? null,
					beforeDueAllDay: task.dueAllDay ?? false,
					beforeDone: task.done ?? false,
					afterDueAt,
					afterDone,
				});
			},
		),
		// Skip the current occurrence of a recurring task: advance the due date
		// without marking done and without Karma. Recurring tasks only.
		skipOccurrence: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				let task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				let list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroTaskWrite(tx, ctx.id, { taskIds: [args.id] });
				task = await tx.run(
					zql.task.where("id", args.id).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				list = task.list as List;
				if (!task.rrule) throw new Error("not a recurring task");
				if (list.kind === "habits")
					throw new Error("habits skip via habit.log");
				if (task.done) return;
				const now = Date.now();
				const transition = recurrenceTransition(task, now);
				await tx.mutate.task.update({ id: args.id, ...transition });
				await appendZeroCompletionEvent(tx, {
					taskId: args.id,
					actorUserId: ctx.id,
					recordedAt: now,
					origin: "member_mutation",
					action: "skip",
					beforeDueAt: task.dueAt ?? null,
					beforeDueAllDay: task.dueAllDay ?? false,
					beforeDone: task.done ?? false,
					afterDueAt: transition.dueAt,
					afterDone: transition.done,
				});
			},
		),
	},
	habit: {
		// Log a habit occurrence for a date. Upsert on the (habitId, date) unique
		// pair. Karma is awarded once per date reaching `done`: re-logging an
		// already-done date does not re-award (idempotent); `skipped` awards none.
		log: defineCheckedMutator(
			z.object({
				habitId: idArg,
				date: habitDateArg,
				status: z.enum(["done", "skipped"]),
			}),
			async ({ tx, ctx, args }) => {
				const now = Date.now();
				const { habit, existing } = await lockHabitOccurrence(
					tx,
					ctx.id,
					args.habitId,
					args.date,
					args.status === "skipped",
				);
				validateHabitLog(habit.list?.kind, args.date, now);
				if (existing?.status === args.status) return;
				const completedAt = args.status === "done" ? now : null;
				const completedBy = args.status === "done" ? ctx.id : null;
				const karmaDelta =
					args.status === "done"
						? karmaForHabit(args.date, now, habit.priority ?? 0)
						: 0;
				if (existing) {
					await tx.mutate.habitLog.update({
						id: existing.id,
						status: args.status,
						karmaDelta,
						completedAt,
						completedBy,
					});
				} else {
					await tx.mutate.habitLog.insert({
						id: randomId(),
						habitId: args.habitId,
						date: args.date,
						status: args.status,
						karmaDelta,
						completedAt,
						completedBy,
					});
				}
				if (karmaDelta > 0) {
					await awardKarma(tx, ctx.id, karmaDelta, "habit_done", args.date);
				} else if (args.status === "skipped" && existing) {
					await undoHabitKarma(tx, ctx.id, existing);
				}
				await appendZeroCompletionEvent(tx, {
					taskId: args.habitId,
					actorUserId: ctx.id,
					recordedAt: now,
					origin: "member_mutation",
					action: "habit_set",
					habitDate: args.date,
					beforeHabitStatus: existing?.status ?? null,
					afterHabitStatus: args.status,
				});
			},
		),
		// Remove a habit-log occurrence. If it was `done`, append a compensating
		// negative karma_event and decrement points so the ledger stays balanced.
		unlog: defineCheckedMutator(
			z.object({ habitId: idArg, date: dateArg }),
			async ({ tx, ctx, args }) => {
				const now = Date.now();
				const { existing } = await lockHabitOccurrence(
					tx,
					ctx.id,
					args.habitId,
					args.date,
					true,
				);
				if (!existing) return; // no-op
				await tx.mutate.habitLog.delete({ id: existing.id });
				await undoHabitKarma(tx, ctx.id, existing);
				await appendZeroCompletionEvent(tx, {
					taskId: args.habitId,
					actorUserId: ctx.id,
					recordedAt: now,
					origin: "member_mutation",
					action: "habit_unlog",
					habitDate: args.date,
					beforeHabitStatus: existing.status,
					afterHabitStatus: null,
				});
			},
		),
	},
	reminder: {
		// In-app ack. No capability is involved -- the caller is already
		// authenticated -- so the gate is simply "this is my reminder row".
		// Completion runs through the same shared path the public capability
		// route uses.
		ack: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const query = zql.reminderState.where("id", args.id).one();
				let reminder = await tx.run(query);
				if (!reminder) throw new Error("reminder not found");
				if (reminder.recipientUserId !== ctx.id)
					throw new Error("access denied: not your reminder");
				await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [reminder.taskId],
					allowViewer: true,
				});
				reminder = await tx.run(query);
				if (!reminder || reminder.recipientUserId !== ctx.id)
					throw new Error("access denied: not your reminder");
				if (reminder.status === "acked") return;
				const now = Date.now();
				// Completion first, so its outcome lands on the row (the capability
				// route does the same); a denial throws before anything is written.
				const outcome = await completeForAck(
					zeroAckStore(tx),
					{
						taskId: reminder.taskId,
						occurrenceAt: reminder.occurrenceAt,
						recipientUserId: reminder.recipientUserId,
					},
					ctx.id,
					"member_mutation",
					now,
				);
				const acked = ackedPatch(now, "in_app", outcome);
				await tx.mutate.reminderState.update({ id: reminder.id, ...acked });
				// C7: terminate every sibling on the same occurrence, or a
				// co-assignee keeps being escalated for a reminder already acked.
				const siblings = await tx.run(
					zql.reminderState
						.where("taskId", reminder.taskId)
						.where("occurrenceAt", reminder.occurrenceAt),
				);
				for (const sibling of siblings) {
					if (sibling.id === reminder.id) continue;
					if (
						(ACK_TERMINAL_STATUSES as readonly string[]).includes(
							sibling.status ?? "pending",
						)
					)
						continue;
					await tx.mutate.reminderState.update({ id: sibling.id, ...acked });
				}
			},
		),
	},
	focus: {
		// Server-side start of an interval, observed with the server's own clock.
		// A client-supplied time is never stored; replays keep the first start.
		startInterval: defineCheckedMutator(
			z.object({ intervalId: z.uuid() }),
			async ({ tx, ctx, args }) => {
				if (tx.location !== "server") return;
				await lockZeroPreferenceUser(tx, ctx.id);
				await tx.dbTransaction.query(
					"select pg_advisory_xact_lock(hashtextextended($1, 1164))",
					[ctx.id],
				);
				const existing = Array.from(
					await tx.dbTransaction.query(
						"select interval_id from focus_interval_start where user_id=$1 and interval_id=$2",
						[ctx.id, args.intervalId],
					),
				);
				if (existing.length) return;
				await tx.dbTransaction.query(
					"update server_private.focus_interval_clock set closed_at=clock_timestamp() where user_id=$1 and closed_at is null",
					[ctx.id],
				);
				await tx.dbTransaction.query(
					"insert into server_private.focus_interval_clock (user_id, interval_id, started_at) values ($1, $2, clock_timestamp())",
					[ctx.id, args.intervalId],
				);
				await tx.dbTransaction.query(
					"insert into focus_interval_start (user_id, interval_id) values ($1, $2)",
					[ctx.id, args.intervalId],
				);
			},
		),
		// Record one finished focus/break interval for the caller. Keyed to
		// ctx.id (never a client-supplied userId). No Karma.
		logSession: defineCheckedMutator(
			z
				.object({
					intervalId: z.uuid().optional(),
					proof: z.enum(["server", "monotonic"]).optional(),
					taskId: idArg.optional(),
					kind: z.enum(["work", "break"]),
					startedAt: z.number(),
					endedAt: z.number(),
					durationSec: z
						.number()
						.int()
						.min(1)
						.max(24 * 60 * 60),
					// Paused wall time the client measured; it can only raise the
					// server's required span, never lower it.
					pausedMs: z
						.number()
						.int()
						.min(0)
						.max(24 * 60 * 60 * 1000)
						.optional(),
				})
				// durationSec cannot disagree wildly with the interval it claims to
				// measure (small slack for rounding); guards a padded time-on-task sum.
				.refine((a) => a.endedAt >= a.startedAt, {
					message: "endedAt before startedAt",
				})
				.refine(
					(a) =>
						a.durationSec <= Math.ceil((a.endedAt - a.startedAt) / 1000) + 1,
					{ message: "durationSec exceeds elapsed span" },
				),
			async ({ tx, ctx, args }) => {
				const id = args.intervalId
					? `${ctx.id}:${args.intervalId}`
					: randomId();
				await lockZeroPreferenceUser(tx, ctx.id);
				if (tx.location === "server" && args.intervalId)
					await tx.dbTransaction.query(
						"select pg_advisory_xact_lock(hashtextextended($1, 1164))",
						[ctx.id],
					);
				if (
					args.intervalId &&
					(await tx.run(zql.focusSession.where("id", id).one()))
				)
					return;
				if (args.taskId !== undefined) {
					await requireFocusTask(tx, ctx.id, args.taskId);
				}
				if (tx.location === "server" && args.intervalId) {
					const started = Array.from(
						await tx.dbTransaction.query(
							`select (extract(epoch from least(clock_timestamp(), closed_at) - started_at) * 1000)::float8 as elapsed_ms,
						 closed_at is not null as closed from server_private.focus_interval_clock
						 where user_id=$1 and interval_id=$2 and started_at >= now() - interval '14 days'`,
							[ctx.id, args.intervalId],
						),
					)[0] as { elapsed_ms: number | string; closed: boolean } | undefined;
					if (!started && args.proof !== "monotonic")
						throw new Error(
							"focus start is missing or expired [focus-unverified]",
						);
					if (started) {
						const wait =
							focusRequiredMs(args.durationSec, args.pausedMs) -
							Number(started.elapsed_ms);
						if (wait > 0) {
							if (started.closed)
								throw new Error(
									"focus interval was superseded [focus-unverified]",
								);
							throw new FocusEarlyError(Math.ceil(wait));
						}
					}
				}
				await tx.mutate.focusSession.insert({
					id,
					userId: ctx.id,
					kind: args.kind,
					startedAt: args.startedAt,
					endedAt: args.endedAt,
					durationSec: args.durationSec,
					createdAt: Date.now(),
					...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
				});
			},
		),
	},
	list: {
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				workspaceId: idArg,
				title: titleArg,
				kind: listKind,
				sortKey: sortKeyArg,
				folderId: idArg.optional(),
				icon: listIconArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				await lockContentWorkspace(tx, ctx.id, args.workspaceId);
				await requireFolderInWorkspace(tx, args.workspaceId, args.folderId);
				if (await tx.run(zql.list.where("id", args.id).one()))
					throw new Error("list creation conflicts with existing state");
				await tx.mutate.list.insert({
					id: args.id,
					workspaceId: args.workspaceId,
					ownerId: ctx.id,
					title: args.title,
					kind: args.kind,
					sortKey: args.sortKey,
					completedDisplay: "sink",
					...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
					...(args.icon !== undefined ? { icon: args.icon } : {}),
				});
				const created = await tx.run(zql.list.where("id", args.id).one());
				if (
					!created ||
					created.workspaceId !== args.workspaceId ||
					created.ownerId !== ctx.id ||
					(created.folderId ?? null) !== (args.folderId ?? null)
				)
					throw new Error("list creation conflicts with existing state");
			},
		),
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				title: titleArg.optional(),
				icon: listIconArg.nullable().optional(),
				folderId: idArg.nullable().optional(),
				completedDisplay: completedDisplay.optional(),
				sortKey: sortKeyArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const list = await tx.run(zql.list.where("id", args.id).one());
				if (!list) throw new Error("list not found");
				await requireWrite(tx, ctx.id, list.workspaceId);
				await requireFolderInWorkspace(tx, list.workspaceId, args.folderId, {
					lock: false,
				});
				await lockZeroContainerWrite(tx, ctx.id, {
					listId: args.id,
					targetFolderId: args.folderId,
					listPatch: args,
				});
				await tx.mutate.list.update({
					id: args.id,
					...(args.title !== undefined ? { title: args.title } : {}),
					...(args.icon !== undefined ? { icon: args.icon } : {}),
					...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
					...(args.completedDisplay !== undefined
						? { completedDisplay: args.completedDisplay }
						: {}),
					...(args.sortKey !== undefined ? { sortKey: args.sortKey } : {}),
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const list = await tx.run(zql.list.where("id", args.id).one());
				if (!list) throw new Error("list not found");
				await requireCreatorOrAdminDelete(
					tx,
					ctx.id,
					list.workspaceId,
					list.ownerId,
					"list owner",
				);
				await lockZeroContainerWrite(tx, ctx.id, {
					listId: args.id,
					allowPending: true,
					deleteTasks: true,
				});
				await retireParentAttachments(tx, list.workspaceId, "list", args.id);
				// list_id FK is `no action`: delete tasks first (children before
				// parents), task_label cascades on task delete.
				if (tx.location === "server") await deleteZeroListTasks(tx, args.id);
				else {
					const tasks = await tx.run(zql.task.where("listId", args.id));
					for (const t of tasks) {
						if (t.parentId != null) await tx.mutate.task.delete({ id: t.id });
					}
					for (const t of tasks) {
						if (t.parentId == null) await tx.mutate.task.delete({ id: t.id });
					}
				}
				await tx.mutate.list.delete({ id: args.id });
			},
		),
	},
	folder: {
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				workspaceId: idArg,
				name: folderNameArg,
				sortKey: sortKeyArg,
			}),
			async ({ tx, ctx, args }) => {
				await requireWrite(tx, ctx.id, args.workspaceId);
				await tx.mutate.folder.insert({
					id: args.id,
					workspaceId: args.workspaceId,
					name: args.name,
					sortKey: args.sortKey,
				});
			},
		),
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				name: folderNameArg.optional(),
				sortKey: sortKeyArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const folder = await tx.run(zql.folder.where("id", args.id).one());
				if (!folder) throw new Error("folder not found");
				await requireWrite(tx, ctx.id, folder.workspaceId);
				await lockZeroContainerWrite(tx, ctx.id, {
					folderId: args.id,
					folderPatch: args,
				});
				await tx.mutate.folder.update({
					id: args.id,
					...(args.name !== undefined ? { name: args.name } : {}),
					...(args.sortKey !== undefined ? { sortKey: args.sortKey } : {}),
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const folder = await tx.run(zql.folder.where("id", args.id).one());
				if (!folder) throw new Error("folder not found");
				await requireWrite(tx, ctx.id, folder.workspaceId);
				// folder_id FK is `no action`; refuse to orphan lists.
				const lists = await tx.run(zql.list.where("folderId", args.id));
				if (lists.length > 0) throw new Error("folder not empty");
				await tx.mutate.folder.delete({ id: args.id });
			},
		),
	},
	label: {
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				workspaceId: idArg,
				name: labelNameArg,
				color: labelColorArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				await requireWrite(tx, ctx.id, args.workspaceId);
				const existing = await tx.run(
					zql.label
						.where("workspaceId", args.workspaceId)
						.where("name", args.name),
				);
				if (existing.length > 0)
					throw new MutatorError(
						"label_name_taken",
						"label name already exists",
					);
				await tx.mutate.label.insert({
					id: args.id,
					workspaceId: args.workspaceId,
					name: args.name,
					color: args.color ?? "gray",
				});
			},
		),
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				name: labelNameArg.optional(),
				color: labelColorArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const label = await tx.run(zql.label.where("id", args.id).one());
				if (!label) throw new Error("label not found");
				await requireWrite(tx, ctx.id, label.workspaceId);
				if (args.name !== undefined && args.name !== label.name) {
					const existing = await tx.run(
						zql.label
							.where("workspaceId", label.workspaceId)
							.where("name", args.name),
					);
					if (existing.length > 0)
						throw new MutatorError(
							"label_name_taken",
							"label name already exists",
						);
				}
				await tx.mutate.label.update({
					id: args.id,
					...(args.name !== undefined ? { name: args.name } : {}),
					...(args.color !== undefined ? { color: args.color } : {}),
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const label = await tx.run(zql.label.where("id", args.id).one());
				if (!label) throw new Error("label not found");
				await requireWrite(tx, ctx.id, label.workspaceId);
				// task_label rows clear via server FK cascade only; no client-side
				// cleanup here (optimistic clients drop them on the next sync).
				await tx.mutate.label.delete({ id: args.id });
			},
		),
	},
	taskLabel: {
		// Diff current vs desired in one mutator to stay atomic. Row id is the
		// deterministic `taskId:labelId` pair so client and server converge.
		set: defineCheckedMutator(
			z.object({
				taskId: idArg,
				labelIds: z.array(idArg).max(CONTENT_LIMITS.taskLabels),
			}),
			async ({ tx, ctx, args }) => {
				let task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				let list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.taskId],
					allowPending: true,
				});
				task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				list = task.list as List;
				const desired = new Set(args.labelIds);
				// Labels are workspace-scoped; reject attaching another workspace's
				// label (it would otherwise sync via taskLabels.mine).
				for (const labelId of desired) {
					const label = await tx.run(zql.label.where("id", labelId).one());
					if (!label || label.workspaceId !== list.workspaceId)
						throw new Error("label not in task workspace");
				}
				const current = await tx.run(
					zql.taskLabel.where("taskId", args.taskId),
				);
				const have = new Map(current.map((r) => [r.labelId, r.id]));
				for (const [labelId, id] of have) {
					if (!desired.has(labelId)) await tx.mutate.taskLabel.delete({ id });
				}
				for (const labelId of desired) {
					if (!have.has(labelId)) {
						await tx.mutate.taskLabel.insert({
							id: `${args.taskId}:${labelId}`,
							taskId: args.taskId,
							labelId,
						});
					}
				}
			},
		),
		// A task with a legacy oversized label set can still shed labels one at a time.
		remove: defineCheckedMutator(
			z.object({ taskId: idArg, labelId: idArg }),
			async ({ tx, ctx, args }) => {
				const task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				await requireWrite(tx, ctx.id, (task.list as List).workspaceId);
				await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [args.taskId],
					allowPending: true,
				});
				const link = await tx.run(
					zql.taskLabel
						.where("taskId", args.taskId)
						.where("labelId", args.labelId)
						.one(),
				);
				if (link) await tx.mutate.taskLabel.delete({ id: link.id });
			},
		),
	},
	template: {
		// Create a reusable template from a client-built content snapshot. Content
		// is validated against the domain schema so malformed jsonb never lands.
		save: defineCheckedMutator(
			z.object({
				id: idArg,
				workspaceId: idArg,
				name: titleArg,
				kind: templateKind,
				icon: listIconArg.optional(),
				content: templateWriteContentSchema,
			}),
			async ({ tx, ctx, args }) => {
				await requireWrite(tx, ctx.id, args.workspaceId);
				if (args.kind !== args.content.kind)
					throw new Error("template kind does not match content");
				await tx.mutate.template.insert({
					id: args.id,
					workspaceId: args.workspaceId,
					kind: args.kind,
					name: args.name,
					content: args.content as ReadonlyJSONValue,
					createdBy: ctx.id,
					...(args.icon !== undefined ? { icon: args.icon } : {}),
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const template = await tx.run(zql.template.where("id", args.id).one());
				if (!template) throw new Error("template not found");
				await requireCreatorOrAdminDelete(
					tx,
					ctx.id,
					template.workspaceId,
					template.createdBy,
					"template creator",
				);
				await tx.mutate.template.delete({ id: args.id });
			},
		),
		// Expand a list template into a fresh list + its tasks in the target
		// workspace. The client supplies the new list id + sortKey (like
		// list.create); child ids derive deterministically from the list id.
		instantiateList: defineCheckedMutator(
			z.object({
				templateId: idArg,
				name: titleArg.trim().min(1).optional(),
				workspaceId: idArg,
				listId: idArg,
				sortKey: sortKeyArg,
			}),
			async ({ tx, ctx, args }) => {
				await requireWrite(tx, ctx.id, args.workspaceId);
				const template = await tx.run(
					zql.template.where("id", args.templateId).one(),
				);
				if (!template) throw new Error("template not found");
				// Only usable from a workspace the caller can see the template in.
				const srcRole = await roleInWorkspace(tx, ctx.id, template.workspaceId);
				if (!srcRole) throw denied();
				const content = templateContentSchema.parse(template.content);
				if (content.kind !== "list") throw new Error("not a list template");
				const { list, tasks } = instantiate(
					content,
					seededIds(args.listId),
					keyBetween,
					{ sortKey: args.sortKey, title: args.name ?? template.name },
				);
				if (!list) throw new Error("list template produced no list");
				await insertInstantiatedList(tx, ctx.id, args.workspaceId, list, tasks);
			},
		),
		// Expand an inline list-template snapshot (a client-held content blob, e.g.
		// a code starter) into a fresh list + tasks in ONE tx — same server path as
		// instantiateList, so starters land atomically instead of via a client loop.
		instantiateContent: defineCheckedMutator(
			z.object({
				content: templateWriteContentSchema,
				workspaceId: idArg,
				listId: idArg,
				sortKey: sortKeyArg,
				name: titleArg,
				folderId: idArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				await requireWrite(tx, ctx.id, args.workspaceId);
				if (args.content.kind !== "list")
					throw new Error("not a list template");
				const { list, tasks } = instantiate(
					args.content,
					seededIds(args.listId),
					keyBetween,
					{ sortKey: args.sortKey, title: args.name },
				);
				if (!list) throw new Error("list template produced no list");
				await insertInstantiatedList(
					tx,
					ctx.id,
					args.workspaceId,
					list,
					tasks,
					args.folderId,
				);
			},
		),
		// Expand a task template into the target list. The client supplies the new
		// root task id + sortKey; subtask ids derive from it.
		instantiateTask: defineCheckedMutator(
			z.object({
				templateId: idArg,
				taskId: idArg,
				listId: idArg,
				sortKey: sortKeyArg,
			}),
			async ({ tx, ctx, args }) => {
				const targetList = await tx.run(
					zql.list.where("id", args.listId).one(),
				);
				if (!targetList) throw new Error("list not found");
				await requireWrite(tx, ctx.id, targetList.workspaceId);
				await lockZeroContainerWrite(tx, ctx.id, {
					listId: args.listId,
					allowPending: true,
				});
				const template = await tx.run(
					zql.template.where("id", args.templateId).one(),
				);
				if (!template) throw new Error("template not found");
				const srcRole = await roleInWorkspace(tx, ctx.id, template.workspaceId);
				if (!srcRole) throw denied();
				const content = templateContentSchema.parse(template.content);
				if (content.kind !== "task") throw new Error("not a task template");
				const { tasks } = instantiate(
					content,
					seededIds(args.taskId),
					keyBetween,
					{ sortKey: args.sortKey, listId: args.listId },
				);
				for (const t of tasks) await insertInstantiatedTask(tx, t);
			},
		),
	},
	// invite.create is NOT a Zero mutator: the whole row is server-written (token
	// is notNull and non-synced), so there is no optimistic benefit. It lives as
	// POST /api/invite/create (server generates the token, returns the link).
	invite: {
		revoke: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const inv = await tx.run(zql.invite.where("id", args.id).one());
				if (!inv) throw new Error("invite not found");
				const role = await roleInWorkspace(tx, ctx.id, inv.workspaceId);
				if (!role || !ADMIN_ROLES.has(role))
					throw new Error("access denied: need admin+");
				if (inv.claimedBy) throw new Error("invite already claimed");
				await tx.mutate.invite.update({ id: args.id, status: "revoked" });
			},
		),
	},
	membership: {
		leave: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				if (tx.location === "server") {
					await removeMembershipWithActivation(tx, ctx.id, args.id, "leave");
					return;
				}
				const target = await tx.run(zql.membership.where("id", args.id).one());
				if (!target || target.userId !== ctx.id)
					throw new Error("access denied: can only leave your own membership");
				const workspace = await tx.run(
					zql.workspace.where("id", target.workspaceId).one(),
				);
				if (!workspace) throw new Error("workspace not found");
				if (workspace.kind !== "shared")
					throw new MutatorError(
						"workspace_personal_leave",
						"cannot leave a personal workspace",
					);
				const others = await tx.run(
					zql.membership
						.where("workspaceId", target.workspaceId)
						.where("role", "owner")
						.where("userId", "!=", ctx.id),
				);
				if (
					(target.role === "owner" || workspace.ownerId === ctx.id) &&
					others.length === 0
				)
					throw new MutatorError(
						"workspace_last_owner",
						"cannot leave the last owner: transfer ownership first",
					);
				await removeOptimisticMembership(tx, target);
			},
		),
		setRole: defineCheckedMutator(
			z.object({ id: idArg, role: z.enum(ROLES) }),
			async ({ tx, ctx, args }) => {
				const callerRole =
					tx.location === "server"
						? await lockMembershipRoleChange(tx, ctx.id, args.id, args.role)
						: (
								await requireMembershipAdmin(
									tx,
									ctx.id,
									args.id,
									"cannot demote the last owner",
								)
							).callerRole;
				if (args.role === "owner" && callerRole !== "owner")
					throw new Error("access denied: only an owner may grant owner");
				await tx.mutate.membership.update({ id: args.id, role: args.role });
			},
		),
		remove: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				if (tx.location === "server") {
					await removeMembershipWithActivation(tx, ctx.id, args.id);
					return;
				}
				const { target } = await requireMembershipAdmin(
					tx,
					ctx.id,
					args.id,
					"cannot remove the last owner",
					true,
				);
				await removeOptimisticMembership(tx, target);
			},
		),
	},
	comment: {
		confirmAttachmentParent: defineCheckedMutator(
			z.object({ id: idArg, taskId: idArg }),
			async ({ tx, ctx, args }) => {
				// The optimistic row cannot prove that the upload can see its parent.
				if (tx.location === "client") return;
				const task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw denied();
				await requireWrite(tx, ctx.id, (task.list as List).workspaceId);
				const comment = await tx.run(
					zql.comment
						.where("id", args.id)
						.where("taskId", args.taskId)
						.where("authorId", ctx.id)
						.where("importedAt", "IS", null)
						.one(),
				);
				if (!comment)
					throw new MutatorError("comment_parent_missing", "comment not found");
			},
		),
		add: defineCheckedMutator(
			z.object({
				id: idArg,
				taskId: idArg,
				body: commentArg,
			}),
			async ({ tx, ctx, args }) => {
				let task = await tx.run(
					zql.task.where("id", args.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const { workspaceId } = task.list as List;
				await requireWrite(tx, ctx.id, workspaceId);
				// Only mentions that resolve to a current member of this workspace are
				// notified; a mention of anyone else is the invite-on-mention flow's
				// job, not a notification. Self-mentions are excluded.
				const mentioned = await resolveMentions(
					tx,
					args.body,
					workspaceId,
					ctx.id,
				);
				if (tx.location === "server") {
					await lockCommentWrite(tx, ctx.id, args.taskId, mentioned);
					task = await tx.run(
						zql.task.where("id", args.taskId).related("list").one(),
					);
					if (!task) throw new Error("task not found");
					const current = await resolveMentions(
						tx,
						args.body,
						workspaceId,
						ctx.id,
					);
					if (
						(task.list as List).workspaceId !== workspaceId ||
						current.length !== mentioned.length ||
						current.some((userId) => !mentioned.includes(userId))
					)
						throw new ConcurrentChangeError("comment recipients changed");
				}
				const existing = await tx.run(zql.comment.where("id", args.id).one());
				if (existing) {
					if (
						existing.taskId === args.taskId &&
						existing.authorId === ctx.id &&
						existing.body === args.body &&
						existing.importedAt == null
					)
						return;
					throw new Error("comment creation conflicts with existing state");
				}
				await tx.mutate.comment.insert({
					id: args.id,
					taskId: args.taskId,
					authorId: ctx.id,
					body: args.body,
				});
				const created = await tx.run(zql.comment.where("id", args.id).one());
				if (
					!created ||
					created.taskId !== args.taskId ||
					created.authorId !== ctx.id ||
					created.body !== args.body
				)
					throw new Error("comment creation conflicts with existing state");
				for (const userId of mentioned) {
					collectEvent({
						recipientUserId: userId,
						event: {
							kind: "mention",
							commentId: args.id,
							taskId: args.taskId,
							taskTitle: task.title,
							actorUserId: ctx.id,
						},
					});
				}
			},
		),
		edit: defineCheckedMutator(
			z.object({ id: idArg, body: commentArg }),
			async ({ tx, ctx, args }) => {
				const c = await tx.run(zql.comment.where("id", args.id).one());
				if (!c) throw new Error("comment not found");
				if (c.importedAt != null)
					throw new Error("access denied: imported comments cannot be edited");
				if (c.authorId !== ctx.id)
					throw new Error("access denied: comment author only");
				const task = await tx.run(
					zql.task.where("id", c.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const list = task.list as List;
				await requireWrite(tx, ctx.id, list.workspaceId);
				await tx.mutate.comment.update({
					id: args.id,
					body: args.body,
					editedAt: Date.now(),
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const c = await tx.run(zql.comment.where("id", args.id).one());
				if (!c) throw new Error("comment not found");
				const task = await tx.run(
					zql.task.where("id", c.taskId).related("list").one(),
				);
				if (!task) throw new Error("task not found");
				const list = task.list as List;
				await requireCreatorOrAdminDelete(
					tx,
					ctx.id,
					list.workspaceId,
					c.importedAt == null ? c.authorId : null,
					"comment author",
				);
				await lockZeroTaskWrite(tx, ctx.id, {
					taskIds: [c.taskId],
					allowPending: true,
				});
				if (tx.location === "server") {
					const rows = await tx.dbTransaction.query(
						`select c.id from comment c join task t on t.id=c.task_id
						 join list l on l.id=t.list_id
						 where c.id=$1 and c.task_id=$2
						 and c.author_id is not distinct from $3::text
						 and c.imported_at is not distinct from $4::timestamptz
						 and l.id=$5 and l.workspace_id=$6 for update of c`,
						[
							args.id,
							c.taskId,
							c.authorId ?? null,
							c.importedAt == null ? null : new Date(c.importedAt),
							list.id,
							list.workspaceId,
						],
					);
					if (Array.from(rows).length !== 1)
						throw new Error("comment deletion target changed");
					await requireCreatorOrAdminDelete(
						tx,
						ctx.id,
						list.workspaceId,
						c.importedAt == null ? c.authorId : null,
						"comment author",
					);
				}
				await retireParentAttachments(tx, list.workspaceId, "comment", args.id);
				await tx.mutate.comment.delete({ id: args.id });
			},
		),
	},
	view: {
		// filter/display are validated server-side against the domain AST/display
		// schemas (bounded field enum, operator length, nesting depth, breadth, and
		// total-node caps) so a member with shared-workspace write access cannot
		// store a malformed tree that DoSes co-members in taskMatchesFilter.
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				name: savedNameArg,
				icon: savedIconArg.optional(),
				scope: z.enum(["personal", "workspace"]),
				workspaceId: idArg.nullable(),
				filter: viewFilterArg,
				display: viewDisplayArg,
				sortKey: sortKeyArg,
			}),
			async ({ tx, ctx, args }) => {
				if (args.scope === "workspace") {
					if (!args.workspaceId)
						throw new Error("workspace view needs workspaceId");
					await requireWrite(tx, ctx.id, args.workspaceId);
				} else if (args.workspaceId != null) {
					throw new Error("personal view must not set workspaceId");
				}
				await tx.mutate.view.insert({
					id: args.id,
					ownerId: ctx.id,
					workspaceId: args.workspaceId,
					name: args.name,
					icon: args.icon ?? null,
					scope: args.scope,
					filter: args.filter,
					display: args.display,
					sortKey: args.sortKey,
				});
			},
		),
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				name: savedNameArg.optional(),
				icon: savedIconArg.nullable().optional(),
				filter: viewFilterArg.optional(),
				display: viewDisplayArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const view = await tx.run(zql.view.where("id", args.id).one());
				if (!view) throw new Error("view not found");
				await requireViewEdit(tx, ctx.id, view);
				await tx.mutate.view.update({
					id: args.id,
					...(args.name !== undefined ? { name: args.name } : {}),
					...(args.icon !== undefined ? { icon: args.icon } : {}),
					...(args.filter !== undefined ? { filter: args.filter } : {}),
					...(args.display !== undefined ? { display: args.display } : {}),
				});
			},
		),
		reorder: defineCheckedMutator(
			z.object({ id: idArg, sortKey: sortKeyArg }),
			async ({ tx, ctx, args }) => {
				const view = await tx.run(zql.view.where("id", args.id).one());
				if (!view) throw new Error("view not found");
				await requireViewEdit(tx, ctx.id, view);
				await tx.mutate.view.update({ id: args.id, sortKey: args.sortKey });
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const view = await tx.run(zql.view.where("id", args.id).one());
				if (!view) throw new Error("view not found");
				if (view.scope === "personal") {
					if (view.ownerId !== ctx.id)
						throw new Error("access denied: view owner only");
				} else {
					if (!view.workspaceId)
						throw new Error("workspace view missing workspaceId");
					await requireCreatorOrAdminDelete(
						tx,
						ctx.id,
						view.workspaceId,
						view.ownerId,
						"view owner",
					);
				}
				await tx.mutate.view.delete({ id: args.id });
			},
		),
	},
	dashboard: {
		// Panels are validated server-side against the domain panel schema (typed
		// panel union, MAX_PANELS cap, duplicate-id refine, bounded inline filter
		// AST) -- same posture as view filter/display above.
		create: defineCheckedMutator(
			z.object({
				id: idArg,
				name: savedNameArg,
				icon: savedIconArg.optional(),
				scope: z.enum(["personal", "workspace"]),
				workspaceId: idArg.nullable(),
				panels: dashboardPanelsArg,
				sortKey: sortKeyArg,
			}),
			async ({ tx, ctx, args }) => {
				if (args.scope === "workspace") {
					if (!args.workspaceId)
						throw new Error("workspace dashboard needs workspaceId");
					await requireWrite(tx, ctx.id, args.workspaceId);
				} else if (args.workspaceId != null) {
					throw new Error("personal dashboard must not set workspaceId");
				}
				await tx.mutate.dashboard.insert({
					id: args.id,
					ownerId: ctx.id,
					workspaceId: args.workspaceId,
					name: args.name,
					icon: args.icon ?? null,
					scope: args.scope,
					panels: args.panels,
					sortKey: args.sortKey,
				});
			},
		),
		// scope/workspaceId/ownerId are immutable after create: not in the arg
		// schema, never spread into the update.
		update: defineCheckedMutator(
			z.object({
				id: idArg,
				name: savedNameArg.optional(),
				icon: savedIconArg.nullable().optional(),
				panels: dashboardPanelChangesArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				const dashboard = await tx.run(
					zql.dashboard.where("id", args.id).one(),
				);
				if (!dashboard) throw new Error("dashboard not found");
				await requireDashboardEdit(tx, ctx.id, dashboard);
				await tx.mutate.dashboard.update({
					id: args.id,
					...(args.name !== undefined ? { name: args.name } : {}),
					...(args.icon !== undefined ? { icon: args.icon } : {}),
					...(args.panels !== undefined
						? {
								panels: validatePanelChanges(
									dashboard.panels,
									args.panels,
								) as ReadonlyJSONValue,
							}
						: {}),
					updatedAt: Date.now(),
				});
			},
		),
		reorder: defineCheckedMutator(
			z.object({ id: idArg, sortKey: sortKeyArg }),
			async ({ tx, ctx, args }) => {
				const dashboard = await tx.run(
					zql.dashboard.where("id", args.id).one(),
				);
				if (!dashboard) throw new Error("dashboard not found");
				await requireDashboardEdit(tx, ctx.id, dashboard);
				await tx.mutate.dashboard.update({
					id: args.id,
					sortKey: args.sortKey,
				});
			},
		),
		delete: defineCheckedMutator(
			z.object({ id: idArg }),
			async ({ tx, ctx, args }) => {
				const dashboard = await tx.run(
					zql.dashboard.where("id", args.id).one(),
				);
				if (!dashboard) throw new Error("dashboard not found");
				if (dashboard.scope === "personal") {
					if (dashboard.ownerId !== ctx.id)
						throw new Error("access denied: dashboard owner only");
				} else {
					if (!dashboard.workspaceId)
						throw new Error("workspace dashboard missing workspaceId");
					await requireCreatorOrAdminDelete(
						tx,
						ctx.id,
						dashboard.workspaceId,
						dashboard.ownerId,
						"dashboard owner",
					);
				}
				await tx.mutate.dashboard.delete({ id: args.id });
			},
		),
	},
	userPref: {
		// One row per user, keyed by ctx.id (never a client-supplied id, so a
		// caller can only ever write their own prefs). Upsert: update if present.
		set: defineCheckedMutator(
			z.object({
				// Caps mirror the M1b jsonb posture: bound the client-controlled
				// user_pref writes so a caller cannot store an unbounded blob.
				keymap: keymapArg.optional(),
				keymapProfile: z.enum(["default", "vim"]).optional(),
				homeViewRef: z
					.string()
					.max(CONTENT_LIMITS.homeViewRef)
					.nullable()
					.optional(),
				pinnedViews: z
					.array(z.string().max(CONTENT_LIMITS.viewRef))
					.max(CONTENT_LIMITS.pinnedViews)
					.optional(),
				// M2: bounded goal/vacation/focus prefs (fail-closed via z.custom caps).
				karmaGoals: karmaGoalsArg.optional(),
				vacation: vacationArg.optional(),
				focus: focusArg.optional(),
				// M3a: notification defaults. Null means "not configured", never
				// collapsed to a default here -- the scheduler resolves inheritance.
				timezone: timezoneArg.optional(),
				// Set with a settings pick; browser detection writes timezone alone.
				timezoneChosen: z.boolean().optional(),
				quietHours: quietHoursArg.optional(),
				escalationDefaults: escalationDefaultsArg.optional(),
				// M-i18n: null means "no preference set" (falls back to Accept-Language).
				locale: localeArg.optional(),
				// null means "follow the OS", which is the default and is not the
				// same as a stored "light".
				theme: themeArg.optional(),
				appearance: appearanceSchema.nullable().optional(),
				// null means "unset"; domain/e2e/auto-lock.ts resolves it. 0 is a
				// real choice ("never"), not an absence.
				e2eAutoLockMinutes: autoLockArg.optional(),
			}),
			async ({ tx, ctx, args }) => {
				await lockZeroPreferenceUser(tx, ctx.id);
				if (args.escalationDefaults) {
					const { fallbackUserId } = args.escalationDefaults as {
						fallbackUserId: string | null;
					};
					if (
						fallbackUserId &&
						!(await sharesWorkspace(tx, ctx.id, fallbackUserId))
					) {
						throw new Error(
							"escalation fallback must share a workspace with you",
						);
					}
				}
				const existing = await tx.run(zql.userPref.where("id", ctx.id).one());
				if (existing) await tx.mutate.userPref.update({ id: ctx.id, ...args });
				else
					await tx.mutate.userPref.insert({
						id: ctx.id,
						keymap: args.keymap ?? {},
						keymapProfile: args.keymapProfile ?? "default",
						homeViewRef: args.homeViewRef ?? null,
						pinnedViews: args.pinnedViews ?? [],
						karmaGoals: args.karmaGoals ?? null,
						vacation: args.vacation ?? null,
						focus: args.focus ?? null,
						timezone: args.timezone ?? "UTC",
						timezoneChosen: args.timezoneChosen ?? false,
						quietHours: args.quietHours ?? null,
						escalationDefaults: args.escalationDefaults ?? null,
						locale: args.locale ?? null,
						theme: args.theme ?? null,
						appearance: args.appearance ?? null,
						e2eAutoLockMinutes: args.e2eAutoLockMinutes ?? null,
					});
			},
		),
	},
};

export const mutators = defineMutators(mutatorDefinitions);
