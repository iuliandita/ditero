import { Pool } from "pg";
import { expect, test } from "vitest";
import { schema } from "../../src/zero/schema.gen.ts";
import { publicationComment } from "../zero-publication.ts";

// Zero copies every published column into its replica file and backups, so the
// publication has to be exactly the synced schema plus each primary key, which
// PostgreSQL needs as replica identity. To change what is synced, see "Changing
// what Zero syncs" in docs/runbooks/database-roles.md.
test("ditero_sync publishes exactly the columns in the Zero schema", async () => {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	try {
		const { rows: published } = await pool.query<{
			name: string;
			columns: string[] | null;
		}>(
			`select c.relname as name, case when r.prattrs is null then null else
					array(select a.attname::text from pg_attribute a
						where a.attrelid = c.oid and a.attnum = any(r.prattrs::int2[])
						order by 1) end as columns
				from pg_publication p join pg_publication_rel r on r.prpubid = p.oid
				join pg_class c on c.oid = r.prrelid
				where p.pubname = 'ditero_sync' and r.prqual is null and c.relreplident = 'd'`,
		);
		const { rows: keys } = await pool.query<{
			name: string;
			columns: string[];
		}>(
			`select c.relname as name, array(
					select attname::text from pg_attribute
					where attrelid = conrelid and attnum = any(conkey)) as columns
				from pg_constraint join pg_class c on c.oid = conrelid
				where contype = 'p' and connamespace = 'public'::regnamespace`,
		);
		const primaryKeys = new Map(keys.map((row) => [row.name, row.columns]));
		const synced = Object.values(schema.tables).map((table) => {
			const name = String(
				"serverName" in table ? table.serverName : table.name,
			);
			const columns = Object.entries(table.columns).map(([key, column]) =>
				String("serverName" in column ? column.serverName : key),
			);
			const key = primaryKeys.get(name) ?? ["(no primary key)"];
			return [name, [...new Set([...columns, ...key])].sort()] as const;
		});
		expect(
			Object.fromEntries(
				published.map((row) => [
					row.name,
					row.columns?.sort() ?? "every column",
				]),
			),
		).toEqual(Object.fromEntries(synced));
		const { rows } = await pool.query(
			`select puballtables or exists (
					select 1 from pg_publication_namespace where pnpubid = oid) as broad,
				obj_description(oid, 'pg_publication') as comment
				from pg_publication p where pubname = 'ditero_sync'`,
		);
		expect(rows).toEqual([
			{ broad: false, comment: publicationComment(Object.fromEntries(synced)) },
		]);
	} finally {
		await pool.end();
	}
});
