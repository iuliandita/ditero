import type { Pool } from "pg";

export async function queriesBlockedBy(
	pool: Pool,
	pid: number,
): Promise<string[]> {
	const { rows } = await pool.query<{ query: string }>(
		"select query from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))",
		[pid],
	);
	return rows.map(({ query }) => query.trim());
}
