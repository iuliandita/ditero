import {
	type NodePgClient,
	type NodePgDatabase,
	NodePgSession,
	NodePgTransaction,
} from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type * as tables from "../../db/schema.ts";

type Database = NodePgDatabase<typeof tables>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

// Drizzle over a transaction the caller already opened on `client`. Plain
// drizzle(client) would turn a nested transaction() into BEGIN and COMMIT and so
// commit the caller's work early; this one uses savepoints.
export function joinTransaction(client: NodePgClient): Transaction {
	const dialect = new PgDialect();
	return new NodePgTransaction(
		dialect,
		new NodePgSession(client, dialect, undefined),
		undefined,
	) as unknown as Transaction;
}
