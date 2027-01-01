import { type SQL, sql } from "drizzle-orm";
import { check, type PgColumn } from "drizzle-orm/pg-core";
import {
	maxSealedTextLength,
	SEALED_TEXT_PREFIX,
	type SealedTextField,
} from "../domain/e2e/text.ts";
import { PRIVATE_ID_PATTERN } from "../domain/private-id.ts";
import { PRIVATE_ROW_ID } from "../domain/private-workspace.ts";

function standardId(column: PgColumn) {
	return sql`${column} not like ${sql.raw(`'${PRIVATE_ID_PATTERN}'`)}`;
}

export function standardIds(table: string, ...columns: PgColumn[]) {
	return check(
		`${table}_standard_ids`,
		sql.join(columns.map(standardId), sql` and `),
	);
}

export function privateRowId(column: PgColumn) {
	return sql`(${column} collate "C" ~ ${sql.raw(`'${PRIVATE_ROW_ID.source}'`)})`;
}

// Nullable references were allowed by the original CHECK. Preserve that
// behavior explicitly so unknown results cannot pass the replacement.
export function scopeIds(table: string, columns: PgColumn[], privateRow: SQL) {
	const standardRow = sql.join(
		columns.map((column) => sql`(${column} is null or ${standardId(column)})`),
		sql` and `,
	);
	return check(
		`${table}_scope_ids`,
		sql`((${standardRow}) or (${privateRow})) is true`,
	);
}

const sealedShape = `'^${SEALED_TEXT_PREFIX.replace(".", "[.]")}[1-9][0-9]{0,9}[.][A-Za-z0-9_-]+$'`;

export function sealedField(column: PgColumn, field: SealedTextField) {
	return sql`(octet_length(${column}) <= ${sql.raw(String(maxSealedTextLength(field)))} and ${column} collate "C" ~ ${sql.raw(sealedShape)})`;
}

export function optionalSealedField(column: PgColumn, field: SealedTextField) {
	return sql`(${column} is null or ${sealedField(column, field)})`;
}
