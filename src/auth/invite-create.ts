// Server-side invite creation. The token is generated here and returned ONCE over
// HTTP (never synced, never stored client-side). Role-escalation is the crown-jewel
// gate: a caller can only mint an invite for a role they are entitled to grant.
import { and, eq, notLike } from "drizzle-orm";
import { db as defaultDb } from "../db/client.ts";
import { invite, list, task, workspace } from "../db/schema.ts";
import { canIssueInvite, newInviteToken } from "../domain/invite.ts";
import { isValidInviteEmail } from "../domain/invite-email.ts";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";
import { ROLES, type Role } from "../domain/role.ts";
import {
	ackBaseUrl,
	takeRateToken,
} from "../server/notifications/capability.ts";
import type { Transaction } from "./credential-write.ts";
import {
	InviteTaskUnavailable,
	inviteActivationClientFromDrizzle,
	inviteQueryFromDrizzle,
	lockInviteTask,
} from "./invite-task-activation.ts";
import { isRestrictedAccount } from "./managed-account.ts";
import {
	type AppEnv,
	memberInvitePolicy,
	roleInWorkspace,
} from "./membership-role.ts";

export class InviteCreateError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
		this.name = "InviteCreateError";
	}
}

// The route now sends a real invite mail to a caller-supplied address, so an
// unbounded /api/invite/create would let one authenticated member mail-bomb a
// third party and burn the deployment's SMTP reputation. Spent per user BEFORE
// createInvite, the budget also caps the invite ROWS a caller can spawn, not
// just the mail. A burst of 20 refilling one per minute is enough to invite a
// whole team in one sitting, and far too slow to be a source of mail traffic.
// Distinct `invite-create:` namespace from `channel-test:`/`ack:` so no bucket
// can drain another.
export const INVITE_CREATE_CAPACITY = 20;
export const INVITE_CREATE_REFILL_PER_SEC = 1 / 60;

// Gated in the route between the caller's authentication and createInvite: a
// spent-out caller cannot spawn rows or mail. Placing it before createInvite's
// role/workspace validation keeps the 429 from becoming an oracle for those
// checks (you get 429 either way), mirroring test-send's spend-before-validate.
export async function spendInviteCreateBudget(
	callerId: string,
	database: typeof defaultDb = defaultDb,
	capacity: number = INVITE_CREATE_CAPACITY,
	refillPerSec: number = INVITE_CREATE_REFILL_PER_SEC,
): Promise<void> {
	const allowed = await takeRateToken(
		database,
		`invite-create:${callerId}`,
		capacity,
		refillPerSec,
	);
	if (!allowed) {
		throw new InviteCreateError(429, "too many invites, try again shortly");
	}
}

export type CreateInviteInput = {
	workspaceId: string;
	role: Role;
	email?: string | null;
	expiresAt?: number | null; // epoch ms
	maxUses?: number | null;
	attachTaskId?: string | null;
	attachKind?: "assign" | "mention" | null;
};

// ackBaseUrl is the codebase's single notion of a public origin
// (DITERO_PUBLIC_URL, then BETTER_AUTH_URL); this used to read BETTER_AUTH_URL
// alone, which was a second one. The localhost fallback stays for the returned
// copy-me link -- invite mail refuses to send without a real public URL rather
// than mailing an unusable one.
export function publicBaseUrl(env: AppEnv): string {
	return ackBaseUrl(env) ?? `http://localhost:${env.API_PORT ?? 3000}`;
}

export function inviteLink(token: string, env: AppEnv): string {
	return `${publicBaseUrl(env).replace(/\/+$/, "")}/accept#token=${encodeURIComponent(token)}`;
}

export async function createInvite(
	input: CreateInviteInput,
	callerId: string,
	database: typeof defaultDb = defaultDb,
	env: AppEnv = process.env,
	// The HTTP route passes this for an Owner or Admin invite; it spends the proof.
	authorize?: (tx: Transaction) => Promise<void>,
): Promise<{ id: string; token: string; link: string }> {
	if (!ROLES.includes(input.role)) {
		throw new InviteCreateError(400, "invalid role");
	}
	// attachKind is set IFF attachTaskId is set.
	const hasTask = input.attachTaskId != null;
	const hasKind = input.attachKind != null;
	if (hasTask !== hasKind) {
		throw new InviteCreateError(
			400,
			"attachKind and attachTaskId must be set together",
		);
	}

	// Server backstop: a restricted managed ("kid") account can mint no invites via
	// any path, regardless of its workspace role. Checked before the role gate.
	if (await isRestrictedAccount(callerId, database)) {
		throw new InviteCreateError(403, "restricted accounts cannot invite");
	}

	const callerRole = await roleInWorkspace(
		database,
		callerId,
		input.workspaceId,
	);
	if (!callerRole) throw new InviteCreateError(403, "not a workspace member");
	const [targetWorkspace] = await database
		.select({ kind: workspace.kind })
		.from(workspace)
		.where(eq(workspace.id, input.workspaceId))
		.limit(1);
	if (targetWorkspace?.kind !== "shared") {
		throw new InviteCreateError(403, "invitations require a shared workspace");
	}

	if (!canIssueInvite(callerRole, input.role, memberInvitePolicy(env))) {
		throw new InviteCreateError(403, "insufficient role to grant this invite");
	}

	if (hasTask && input.attachTaskId) {
		// The attached task must live in the invite's workspace (no foreign attach).
		const rows = await database
			.select({ workspaceId: list.workspaceId })
			.from(task)
			.innerJoin(list, eq(task.listId, list.id))
			.where(
				and(
					eq(task.id, input.attachTaskId),
					notLike(task.id, PRIVATE_ID_PATTERN),
					notLike(list.id, PRIVATE_ID_PATTERN),
				),
			)
			.limit(1);
		const row = rows[0];
		if (!row) throw new InviteCreateError(400, "attach task not found");
		if (row.workspaceId !== input.workspaceId) {
			throw new InviteCreateError(400, "attach task not in workspace");
		}
	}

	const token = newInviteToken();
	const id = crypto.randomUUID();
	// A targeted (email) invite is single-use by default: it should redeem once,
	// then acceptInvite flips it to 'accepted' so the owner's pending entry clears.
	// Open link/code invites (email null) stay reusable unless a cap is given.
	const email = input.email?.toLowerCase() ?? null;
	// A targeted invite address must be a real, bounded email (RFC 5321 max 320).
	if (email != null && !isValidInviteEmail(email)) {
		throw new InviteCreateError(400, "invalid email");
	}
	if (
		input.maxUses != null &&
		(!Number.isInteger(input.maxUses) ||
			input.maxUses < 1 ||
			input.maxUses > 32767)
	)
		throw new InviteCreateError(
			400,
			"maxUses must be an integer from 1 to 32767",
		);
	if (
		input.expiresAt != null &&
		(!Number.isSafeInteger(input.expiresAt) ||
			input.expiresAt <= Date.now() ||
			input.expiresAt > 8_640_000_000_000_000)
	)
		throw new InviteCreateError(400, "expiresAt must be a future timestamp");
	const maxUses =
		input.maxUses !== undefined ? input.maxUses : email != null ? 1 : null;
	const values = {
		id,
		workspaceId: input.workspaceId,
		role: input.role,
		email,
		token,
		status: "pending" as const,
		uses: 0,
		expiresAt: input.expiresAt != null ? new Date(input.expiresAt) : null,
		maxUses,
		attachTaskId: input.attachTaskId ?? null,
		attachKind: input.attachKind ?? null,
		createdBy: callerId,
	};
	const assignTaskId = input.attachKind === "assign" && input.attachTaskId;
	if (assignTaskId || authorize) {
		try {
			await database.transaction(async (tx) => {
				if (assignTaskId) {
					await lockInviteTask(
						inviteQueryFromDrizzle(tx),
						inviteActivationClientFromDrizzle(tx),
						{
							taskId: assignTaskId,
							workspaceId: input.workspaceId,
							actorId: callerId,
						},
					);
					const lockedRole = await roleInWorkspace(
						tx,
						callerId,
						input.workspaceId,
					);
					if (lockedRole !== callerRole)
						throw new InviteCreateError(403, "workspace role changed");
				}
				// After the task lock, which takes several user rows in a fixed order.
				await authorize?.(tx);
				await tx.insert(invite).values(values);
			});
		} catch (error) {
			if (error instanceof InviteTaskUnavailable)
				throw new InviteCreateError(
					error.reason === "pending" ? 409 : 400,
					`attach task ${error.reason}`,
				);
			throw error;
		}
	} else {
		await database.insert(invite).values(values);
	}

	return { id, token, link: inviteLink(token, env) };
}
