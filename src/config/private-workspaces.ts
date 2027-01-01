import type { Pool } from "pg";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";
import { e2eEnabled } from "./e2e.ts";
import { booleanFlag } from "./env.ts";

// Keeps private workspaces closed, whatever the operator sets, until every
// part of the feature ships.
const PRIVATE_WORKSPACES_RELEASED = false;

// `create` follows the operator's setting. `open` does not: turning the setting
// off must leave existing private data readable and editable.
export function privateWorkspacePolicy(
	env: Record<string, string | undefined> = process.env,
	released: boolean = PRIVATE_WORKSPACES_RELEASED,
): { open: boolean; create: boolean } {
	const requested = booleanFlag(
		"DITERO_PRIVATE_WORKSPACES",
		env.DITERO_PRIVATE_WORKSPACES,
		false,
	);
	const encrypted = e2eEnabled(env);
	if (requested && !encrypted)
		throw new Error(
			"DITERO_PRIVATE_WORKSPACES=true requires DITERO_E2E_ENABLED=true",
		);
	return { open: released && encrypted, create: released && requested };
}

export async function verifyPrivateWorkspaceConfig(
	database: Pick<Pool, "query">,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	privateWorkspacePolicy(env);
	if (e2eEnabled(env)) return;
	// Row level security would hide a private workspace from this role, and a
	// hidden row must not read as "none".
	const { rows } = await database.query<{ hidden: boolean; found: boolean }>(
		`select row_security_active('workspace') as hidden,
		   exists (select 1 from workspace where id like $1) as found`,
		[PRIVATE_ID_PATTERN],
	);
	if (rows[0]?.hidden !== false)
		throw new Error(
			"Cannot check for private workspaces: row level security applies to the runtime database role on the workspace table",
		);
	if (rows[0].found)
		throw new Error(
			"This database contains private workspaces. Set DITERO_E2E_ENABLED=true",
		);
}
