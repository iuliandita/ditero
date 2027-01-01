import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// Two writers that lock the same rows in different orders deadlock. Ids are
// mixed-case and a database's own collation may sort "a" before "B", while
// JavaScript sorts "B" first, so every ordered lock names the "C" collation.
const root = fileURLToPath(new URL("..", import.meta.url));
const LOCK = /\bfor (?:no key )?(?:update|share|key share)\b(?! skip locked)/i;

function unorderedLocks(source: string): string[] {
	return source.split(/(?=\bselect\b)/i).flatMap((part) => {
		const lock = LOCK.exec(part);
		if (!lock) return [];
		const statement = part.slice(0, lock.index);
		const order = /\border by\b([^;]*)$/i.exec(statement)?.[1];
		const several = /= ?any\(/i.test(statement);
		if (order === undefined ? !several : /collate "C"/.test(order)) return [];
		return [`${statement}${lock[0]}`.replace(/\s+/g, " ")];
	});
}

test("the scan finds locks in language order and in no order", () => {
	expect(
		unorderedLocks(`
			"select id from task where id = any($1) order by id for update"
			"select id from task where id = any($1) for share"
			'select id from task where id = any($1) order by id collate "C" for update'
			"select id from task where id = $1 for update"
			"select id from task order by due_at, id for update skip locked"`),
	).toEqual([
		"select id from task where id = any($1) order by id for update",
		"select id from task where id = any($1) for share",
	]);
});

test("every lock on several rows is taken in code unit order", () => {
	const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
		(file) =>
			file.endsWith(".ts") &&
			!file.endsWith(".test.ts") &&
			!file.startsWith("paraglide"),
	);
	expect(files.length).toBeGreaterThan(100);
	const found = files.flatMap((file) =>
		unorderedLocks(readFileSync(`${root}/${file}`, "utf8")).map(
			(statement) => `${file}: ${statement}`,
		),
	);
	expect(found).toEqual([]);
});
