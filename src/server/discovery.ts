// User lookup powering invite-on-assign pickers. Never returns email addresses
// (only id/name/image). "email" mode: exact-email match only. "directory" mode:
// exact-email match plus a name/email prefix search restricted to users who share
// a workspace with the caller — never the whole instance. "private" mode:
// exact-email matches only among co-workspace users.
import { and, eq, ilike, inArray, ne, notLike, or } from "drizzle-orm";
import type { AppEnv } from "../auth/membership-role.ts";
import { db as defaultDb } from "../db/client.ts";
import { membership, user } from "../db/schema.ts";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";

export type DiscoveryMode = "email" | "directory" | "private";

export function resolveDiscoveryMode(env: AppEnv): DiscoveryMode {
	const value = env.DITERO_DISCOVERY;
	if (!value || value === "email") return "email";
	if (value === "directory" || value === "private") return value;
	throw new Error(
		`DITERO_DISCOVERY: invalid value "${value}". Expected email, directory, or private.`,
	);
}

export type LookupResult = { id: string; name: string; image: string | null };

// Escape LIKE wildcards so a query of "a%" is a literal prefix, not a pattern.
function likePrefix(q: string): string {
	return `${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export async function lookupUsers(
	query: string,
	callerId: string,
	database: typeof defaultDb = defaultDb,
	env: AppEnv = process.env,
	exactOnly = false,
): Promise<LookupResult[]> {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const cols = { id: user.id, name: user.name, image: user.image };

	const mode = resolveDiscoveryMode(env);
	if (mode === "private") {
		const callerWorkspaces = database
			.select({ workspaceId: membership.workspaceId })
			.from(membership)
			.where(
				and(
					eq(membership.userId, callerId),
					notLike(membership.workspaceId, PRIVATE_ID_PATTERN),
					notLike(membership.id, PRIVATE_ID_PATTERN),
				),
			);
		// Keep the database work independent of whether the address exists.
		const members = await database
			.selectDistinct({ ...cols, email: user.email })
			.from(user)
			.innerJoin(membership, eq(membership.userId, user.id))
			.where(
				and(
					inArray(membership.workspaceId, callerWorkspaces),
					notLike(membership.id, PRIVATE_ID_PATTERN),
				),
			);
		return members
			.filter((member) => member.email === q)
			.map(({ id, name, image }) => ({ id, name, image }));
	}

	// Email and directory modes allow exact matches across the instance.
	const exact = await database
		.select(cols)
		.from(user)
		.where(eq(user.email, q))
		.limit(1);

	if (mode === "email" || exactOnly) return exact;

	// Directory mode: additionally prefix-search co-workspace users only.
	const callerWorkspaces = await database
		.select({ workspaceId: membership.workspaceId })
		.from(membership)
		.where(
			and(
				eq(membership.userId, callerId),
				notLike(membership.workspaceId, PRIVATE_ID_PATTERN),
				notLike(membership.id, PRIVATE_ID_PATTERN),
			),
		);
	const workspaceIds = callerWorkspaces.map((r) => r.workspaceId);
	if (workspaceIds.length === 0) return exact;

	const coMembers = await database
		.selectDistinct(cols)
		.from(user)
		.innerJoin(membership, eq(membership.userId, user.id))
		.where(
			and(
				inArray(membership.workspaceId, workspaceIds),
				notLike(membership.id, PRIVATE_ID_PATTERN),
				ne(user.id, callerId),
				or(ilike(user.name, likePrefix(q)), ilike(user.email, likePrefix(q))),
			),
		)
		.limit(20);

	const seen = new Set<string>();
	const merged: LookupResult[] = [];
	for (const row of [...exact, ...coMembers]) {
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		merged.push(row);
	}
	return merged;
}
