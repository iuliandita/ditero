import { handleMutateRequest } from "@rocicorp/zero/server";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { retryMutations } from "../../src/server/retry-mutations.ts";
import { schema } from "../../src/zero/schema.gen.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");

const pool = new Pool({ connectionString: databaseURL });
pool.on("connect", (client) => client.on("error", () => {}));
pool.on("error", () => {});
const zdb = zeroNodePg(schema, pool);

// The tables Zero keeps its bookkeeping in, plus one to write to.
beforeAll(async () => {
	await pool.query(`
		drop schema if exists retry_test cascade;
		create schema retry_test;
		create table retry_test.clients (
			"clientGroupID" text, "clientID" text, "lastMutationID" bigint,
			primary key ("clientGroupID", "clientID"));
		create table retry_test.mutations (
			"clientGroupID" text, "clientID" text, "mutationID" bigint, result json);
		create table retry_test.note (id text primary key, n int not null);
	`);
});
afterAll(async () => {
	await pool.query("drop schema if exists retry_test cascade");
	await pool.end();
});

type Sql = { query(text: string, values?: unknown[]): Promise<unknown> };

function push(clientID: string, mutate: (sql: Sql) => Promise<void>) {
	return handleMutateRequest({
		dbProvider: retryMutations(zdb),
		handler: (transact) =>
			transact((tx) => mutate(tx.dbTransaction as unknown as Sql)),
		body: {
			clientGroupID: "group",
			mutations: [
				{
					type: "custom",
					id: 1,
					clientID,
					name: "note.add",
					args: [{}],
					timestamp: 0,
				},
			],
			pushVersion: 1,
			timestamp: 0,
			requestID: clientID,
		},
		query: { schema: "retry_test", appID: "zero" },
		userID: "user",
		logLevel: "error",
	});
}

const bookkeeping = async (clientID: string) => ({
	mutations: (
		await pool.query(
			`select "lastMutationID"::int as last from retry_test.clients where "clientID" = $1`,
			[clientID],
		)
	).rows,
	refusals: (
		await pool.query(
			`select 1 from retry_test.mutations where "clientID" = $1`,
			[clientID],
		)
	).rowCount,
});

it("applies both edits after a real deadlock", async () => {
	await pool.query("insert into retry_test.note values ('a', 0), ('b', 0)");
	let waiting = 0;
	let meet!: () => void;
	const met = new Promise<void>((resolve) => {
		meet = resolve;
	});
	let runs = 0;
	const lockInOrder = (first: string, second: string) => async (sql: Sql) => {
		runs++;
		const update = "update retry_test.note set n = n + 1 where id = $1";
		await sql.query(update, [first]);
		if (++waiting === 2) meet();
		await met;
		await sql.query(update, [second]);
	};
	const responses = await Promise.all([
		push("deadlock-1", lockInOrder("a", "b")),
		push("deadlock-2", lockInOrder("b", "a")),
	]);
	for (const response of responses)
		expect(response).toMatchObject({ mutations: [{ result: {} }] });
	expect(runs).toBeGreaterThan(2);
	const { rows } = await pool.query(
		"select n from retry_test.note where id in ('a', 'b')",
	);
	expect(rows).toEqual([{ n: 2 }, { n: 2 }]);
	for (const client of ["deadlock-1", "deadlock-2"])
		expect(await bookkeeping(client)).toEqual({
			mutations: [{ last: 1 }],
			refusals: 0,
		});
});

it("applies an edit once when its connection drops", async () => {
	let runs = 0;
	const response = await push("dropped", async (sql) => {
		await sql.query("insert into retry_test.note values ('dropped', 1)");
		if (++runs === 1)
			await sql.query("select pg_terminate_backend(pg_backend_pid())");
	});
	expect(response).toMatchObject({ mutations: [{ result: {} }] });
	expect(runs).toBe(2);
	expect(await bookkeeping("dropped")).toEqual({
		mutations: [{ last: 1 }],
		refusals: 0,
	});
});
