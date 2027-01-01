import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { verifyPrivateWorkspaceConfig } from "../../src/config/private-workspaces.ts";
import { deriveTextKey, sealText } from "../../src/domain/e2e/text.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: databaseURL });
const name = `private_policy_${randomBytes(8).toString("hex")}`;
const workspace = newPrivateId();
const encryptionOff = { DITERO_E2E_ENABLED: "false" };
let storage: string;

async function storeWorkspace(db: Pick<Pool, "query">) {
	const key = await deriveTextKey(new Uint8Array(32), workspace, 1);
	const sealedName = await sealText("Stored", key, "workspace.name", workspace);
	await db.query(
		`insert into "user" (id, name, email) values ($1, 'Policy', $2)`,
		[name, `${name}@example.test`],
	);
	await db.query(
		"insert into workspace (id, name, owner_id) values ($1, $2, $3)",
		[workspace, sealedName, name],
	);
}

beforeAll(async () => {
	storage = await mkdtemp(join(tmpdir(), "ditero-private-policy-"));
});
afterAll(async () => {
	await pool.query("delete from workspace where id = $1", [workspace]);
	await pool.query('delete from "user" where id = $1', [name]);
	await pool.end();
	await rm(storage, { recursive: true, force: true });
});

test("the runtime role sees a stored private workspace, and a hidden one is not read as none", async () => {
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query(
			`create role "${name}" nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
		);
		await client.query(`grant usage on schema public to "${name}"`);
		await client.query(`grant select on workspace to "${name}"`);
		const check = async (env: Record<string, string>) => {
			await client.query(`set local role "${name}"`);
			await verifyPrivateWorkspaceConfig(client, env);
			await client.query("reset role");
		};
		await check(encryptionOff);

		await storeWorkspace(client);
		await expect(check(encryptionOff)).rejects.toThrow(
			/contains private workspaces/,
		);
		await client.query("reset role");
		await check({ DITERO_E2E_ENABLED: "true" });

		await client.query("alter table workspace enable row level security");
		await client.query(`set local role "${name}"`);
		expect((await client.query("select id from workspace")).rows).toEqual([]);
		await expect(check(encryptionOff)).rejects.toThrow(/row level security/);
	} finally {
		await client.query("rollback");
		client.release();
	}
});

async function start(env: Record<string, string>) {
	const child = spawn("bun", ["src/server/index.ts"], {
		env: {
			...process.env,
			DATABASE_URL: databaseURL,
			API_PORT: "0",
			DITERO_BACKGROUND_JOBS: "0",
			DITERO_ATTACHMENT_FS_PATH: storage,
			...env,
		},
		stdio: "pipe",
	});
	let output = "";
	const listening = new Promise<"listening">((resolve) => {
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (chunk) => {
				output += String(chunk);
				if (output.includes("ditero api on")) resolve("listening");
			});
	});
	const exited = once(child, "close").then(([code]) => code as number | null);
	const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
	try {
		const result = await Promise.race([listening, exited]);
		return { result, output };
	} finally {
		child.kill("SIGKILL");
		await exited;
		clearTimeout(timer);
	}
}

test("the server does not listen with an inconsistent setting or a stored private workspace", async () => {
	const on = { DITERO_E2E_ENABLED: "true" };
	const [flagOnly, flagReady] = await Promise.all([
		start({ ...encryptionOff, DITERO_PRIVATE_WORKSPACES: "true" }),
		start({ ...on, DITERO_PRIVATE_WORKSPACES: "true" }),
	]);
	expect(flagOnly.result, flagOnly.output).toBe(1);
	expect(flagOnly.output).toContain("requires DITERO_E2E_ENABLED=true");
	expect(flagReady.result, flagReady.output).toBe("listening");
	await storeWorkspace(pool);
	const [rowOnly, rowReady] = await Promise.all([
		start(encryptionOff),
		start(on),
	]);
	expect(rowOnly.result, rowOnly.output).toBe(1);
	expect(rowOnly.output).toContain("contains private workspaces");
	expect(rowReady.result, rowReady.output).toBe("listening");
}, 30_000);
