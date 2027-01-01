import { createHash } from "node:crypto";

// The comment a migration must leave on ditero_sync. Provisioning recomputes the
// digest from the live publication (checkPublication in
// deploy/docker/zero-database.mjs) and refuses one that was changed by hand.
export function publicationComment(tables: Record<string, string[]>) {
	const lines = Object.entries(tables)
		.map(([name, columns]) => `public.${name}(${columns.toSorted().join(",")})`)
		.sort();
	const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
	return `managed by ditero migrations: sha256 ${digest}`;
}
