import { PRIVATE_ID_PREFIX } from "../domain/private-id.ts";

// For raw SQL with static column expressions. A nullable reference can be absent.
export function standardIds(...columns: string[]): string {
	return columns
		.map(
			(column) => `starts_with(${column}, '${PRIVATE_ID_PREFIX}') is not true`,
		)
		.join(" and ");
}
