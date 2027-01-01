// Runs the Compose stack with its real roles and a real Zero client:
//   fresh     a new bundled install, objects it must refuse, and migrations
//   upgrade   volumes of an older release, where zero-cache connected as
//             `postgres` and copied every table in public; then a rollback
//   external  the handoff of an external TLS-only database, with the runbook's SQL
//   restore   an older release's dump, with the runbook's commands
// The last two use a shard other than the default zero_0.
// Pass scenario names to run only those.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Zero } from "@rocicorp/zero";
import { mutators } from "../../src/zero/mutators.ts";
import { queries } from "../../src/zero/queries.ts";
import { schema } from "../../src/zero/schema.gen.ts";
import { publicationComment } from "../zero-publication.ts";

// Set DITERO_COMPOSE_FILE to test the file from an unpacked release archive.
const composeFile =
	process.env.DITERO_COMPOSE_FILE || "deploy/docker/docker-compose.yml";
const scenarios = ["fresh", "upgrade", "external", "restore"] as const;
type Scenario = (typeof scenarios)[number];
const synced = Object.fromEntries(
	Object.values(schema.tables).map((table) => [
		String("serverName" in table ? table.serverName : table.name),
		Object.entries(table.columns)
			.map(([key, column]) =>
				String("serverName" in column ? column.serverName : key),
			)
			.sort(),
	]),
);
const passwords = {
	POSTGRES_PASSWORD: "postgres@:/%#?'pw",
	DITERO_MIGRATION_DB_PASSWORD: "migration@:/%#?'pw",
	DITERO_RUNTIME_DB_PASSWORD: "runtime@:/%#?'pw",
	DITERO_ZERO_DB_PASSWORD: "zero@:/%#?'pw",
};
const secrets = {
	BETTER_AUTH_SECRET: "zero-replica-container-only-secret",
	DITERO_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
	ZERO_ADMIN_PASSWORD: "zero-replica-admin",
};
// The last release that connected Zero as a superuser: 0.1.0-beta.5.
const previous = {
	app: "ghcr.io/iuliandita/ditero@sha256:3825b140af44e8209c25ea96d743fd35b2d8efdbf9aa6bba2022149533ab0ee6",
	zero: "ghcr.io/iuliandita/ditero@sha256:461142afaa5ebf536dd90b1866a130455fe2cef413b654a2d48d8b1b143215e4",
};

// The runbooks are what an operator runs, so the tests run them too.
async function documented(file: string, language: string, contains: string) {
	const text = await readFile(`docs/runbooks/${file}`, "utf8");
	const blocks = [
		...text.matchAll(/^( *)```(\w+)\n([\s\S]*?)^ *```$/gm),
	].filter((block) => block[2] === language && block[3].includes(contains));
	assert.equal(blocks.length, 1, `one ${language} block with ${contains}`);
	return blocks[0][3].replaceAll(new RegExp(`^${blocks[0][1]}`, "gm"), "");
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as { port: number };
	await new Promise((done) => server.close(done));
	return port;
}

async function until<T>(
	label: string,
	probe: () => Promise<T | undefined | false>,
	timeoutMs = 90_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await probe();
			if (value) return value;
		} catch (error) {
			last = error;
		}
		await Bun.sleep(500);
	}
	throw new Error(`timed out waiting for ${label}: ${last ?? "no result"}`);
}

async function scenario(mode: Scenario) {
	const project = `ditero-zero-replica-${mode}-${process.pid}`;
	const directory = await mkdtemp(join(tmpdir(), "ditero-zero-replica-"));
	const [appPort, zeroPort] = [await freePort(), await freePort()];
	const origin = `http://127.0.0.1:${appPort}`;
	const database = mode === "external" ? "external-db" : "upstream-db";
	const [appId, shardNum] =
		mode === "external" || mode === "restore" ? ["family", "2"] : ["zero", "0"];
	const shard = `${appId}_${shardNum}`;
	const dsn = (role: string, password: string, name = "ditero") =>
		`postgres://${role}:${encodeURIComponent(password)}@${database}:5432/${name}`;
	const admin = dsn("postgres", passwords.POSTGRES_PASSWORD);
	const zeroDsn = dsn("ditero_zero", passwords.DITERO_ZERO_DB_PASSWORD);
	const env: Record<string, string | undefined> = {
		...process.env,
		...secrets,
		...(mode === "external"
			? {
					// Unlike Zero, the app's client uses TLS only when asked to.
					DITERO_DATABASE_URL: `${dsn(
						"ditero_runtime",
						passwords.DITERO_RUNTIME_DB_PASSWORD,
					)}?sslmode=no-verify`,
					DITERO_MIGRATION_DATABASE_URL: `${dsn(
						"ditero_migrator",
						passwords.DITERO_MIGRATION_DB_PASSWORD,
					)}?sslmode=no-verify`,
				}
			: passwords),
		BETTER_AUTH_URL: origin,
		PUBLIC_ZERO_URL: `http://127.0.0.1:${zeroPort}`,
		DITERO_REGISTRATION_MODE: "open",
		DITERO_ZERO_SHARD_SCHEMA: shard,
	};

	const override = async (name: string, services: unknown) => {
		const path = join(directory, `${name}.yml`);
		// Compose would otherwise interpolate the dollar signs.
		await writeFile(path, JSON.stringify({ services }).replaceAll("$", "$$$$"));
		return path;
	};
	const ports = join(directory, "ports.yml");
	await writeFile(
		ports,
		`services:
  app:
    ports: !override ["127.0.0.1:${appPort}:3000"]
  zero-cache:
    ports: !override ["127.0.0.1:${zeroPort}:4848"]
    environment: { ZERO_APP_ID: ${appId}, ZERO_SHARD_NUM: "${shardNum}" }
`,
	);
	const files = [composeFile, ports];
	if (mode === "fresh") {
		// Zero's change log in its own database, and a server that logs everything.
		await writeFile(
			join(directory, "change-db.sql"),
			"create database zero_change;",
			{ mode: 0o644 },
		);
		// Runs while the initialization server is up and the roles exist.
		await writeFile(
			join(directory, "health.sh"),
			`#!/bin/sh
if sh /usr/local/lib/ditero/postgres-healthcheck.sh; then
	echo "health during initialization: healthy"
else
	echo "health during initialization: unhealthy"
fi
`,
			{ mode: 0o755 },
		);
		const environment = {
			ZERO_CHANGE_DB: dsn(
				"ditero_zero",
				passwords.DITERO_ZERO_DB_PASSWORD,
				"zero_change",
			).replace(":5432", ""),
		};
		files.push(
			await override("change-db", {
				"upstream-db": {
					command: [
						...["postgres", "-c", "wal_level=logical"],
						...[
							"-c",
							"log_statement=all",
							"-c",
							"log_min_duration_statement=0",
							"-c",
							"log_transaction_sample_rate=1",
						],
					],
					volumes: [
						`${join(directory, "change-db.sql")}:/docker-entrypoint-initdb.d/20-change-db.sql:ro`,
						`${join(directory, "health.sh")}:/docker-entrypoint-initdb.d/30-health.sh:ro`,
					],
				},
				"zero-db-role": { environment },
				"zero-cache": { environment },
			}),
		);
	}
	if (mode === "external") {
		const pem = Bun.spawnSync([
			...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes"],
			...["-subj", "/CN=external-db", "-days", "2"],
			...["-keyout", join(directory, "key.pem")],
			...["-out", join(directory, "cert.pem")],
		]);
		assert.equal(pem.exitCode, 0, pem.stderr.toString());
		await chmod(join(directory, "key.pem"), 0o644);
		await writeFile(
			join(directory, "tls.sh"),
			`#!/bin/sh
set -eu
install -m 600 /tls/key.pem "$PGDATA/server.key"
install -m 600 /tls/cert.pem "$PGDATA/server.crt"
echo "ssl = on" >> "$PGDATA/postgresql.conf"
printf 'local all all trust\\nhostssl all all all scram-sha-256\\n' > "$PGDATA/pg_hba.conf"
`,
			{ mode: 0o755 },
		);
		files.push(
			await override("external-db", {
				"external-db": {
					image:
						"postgres:18@sha256:4aabea78cf39b90e834caf3af7d602a18565f6fe2508705c8d01aa63245c2e20",
					environment: {
						...passwords,
						POSTGRES_DB: "ditero",
						DITERO_ZERO_SHARD_SCHEMA: shard,
					},
					command: "postgres -c wal_level=logical",
					volumes: [
						"./secret-file.sh:/usr/local/lib/ditero/secret-file.sh:ro",
						"./postgres-init.sh:/docker-entrypoint-initdb.d/10-ditero-roles.sh:ro",
						`${join(directory, "tls.sh")}:/docker-entrypoint-initdb.d/20-tls.sh:ro`,
						...["key.pem", "cert.pem"].map(
							(name) => `${join(directory, name)}:/tls/${name}:ro`,
						),
					],
				},
			}),
		);
	}
	// The older release had no zero-db-role service, and its Zero entrypoint
	// connected as `postgres` unless DITERO_ZERO_DATABASE_URL was set.
	const legacy = await override("legacy", {
		app: { image: previous.app },
		"zero-db-role": { entrypoint: ["true"] },
		"zero-cache": {
			image: previous.zero,
			environment: { POSTGRES_PASSWORD: passwords.POSTGRES_PASSWORD },
		},
	});

	const oldImages = {
		app: { image: previous.app },
		"zero-db-role": { image: previous.zero },
		"zero-cache": { image: previous.zero },
	};

	async function spawn(command: string[], stdin?: string | Blob) {
		const proc = Bun.spawn(command, {
			env,
			stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, output, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).arrayBuffer(),
			new Response(proc.stderr).text(),
		]);
		const stdout = new TextDecoder().decode(output).trim();
		return { exit, output, stdout, stderr };
	}
	const composeCommand = (extra: string[] = []) => [
		...["docker", "compose"],
		...[...files, ...extra].flatMap((file) => ["--file", file]),
		...["--project-name", project],
		...(mode === "external" ? [] : ["--profile", "bundled"]),
	];
	const run = (args: string[], stdin?: string | Blob) =>
		spawn([...composeCommand(), ...args], stdin);
	async function compose(...args: string[]) {
		const result = await run(args);
		assert.equal(result.exit, 0, result.stderr);
		return result.stdout;
	}
	async function start(extra: string[] = [], ...services: string[]) {
		const result = await spawn([
			...composeCommand(extra),
			...["up", "--no-build", "--detach", ...services],
		]);
		assert.equal(result.exit, 0, result.stderr);
	}
	const query = (
		role: string,
		password: string,
		statement: string,
		name = "ditero",
	) =>
		run(
			[
				...["exec", "-T", "--env", `PGPASSWORD=${password}`, database],
				...["psql", "-X", "-At", "-v", "ON_ERROR_STOP=1"],
				...["-h", database, "-U", role, "-d", name],
			],
			statement,
		);
	async function sql(statement: string, name?: string) {
		const result = await query(
			"postgres",
			passwords.POSTGRES_PASSWORD,
			statement,
			name,
		);
		assert.equal(result.exit, 0, result.stderr);
		return result.stdout;
	}
	const asZero = (statement: string) =>
		query("ditero_zero", passwords.DITERO_ZERO_DB_PASSWORD, statement);
	const databaseReady = () =>
		until("the database", () => sql("select 1 from pg_database"));

	// Reads the replica zero-cache is serving, plus a raw scan of its files.
	async function replica(sentinels: string[]) {
		const probe = `
			const { createRequire } = require("node:module");
			const { readdirSync, readFileSync, realpathSync } = require("node:fs");
			const zero = createRequire(realpathSync("/opt/app/node_modules/@rocicorp/zero/package.json"));
			const Database = zero("@rocicorp/zero-sqlite3");
			const db = new Database("/data/replica.db", { readonly: true });
			const names = db.prepare("select name from sqlite_master where type='table'").all()
				.map((row) => row.name).filter((name) => /^[a-z]/.test(name) && !name.includes(".") && !name.startsWith("sqlite_"));
			const files = readdirSync("/data").map((name) => readFileSync("/data/" + name));
			console.log(JSON.stringify({
				tables: Object.fromEntries(names.map((name) => [name, {
					rows: Number(db.prepare('select count(*) n from "' + name + '"').get().n),
					columns: db.prepare('pragma table_info("' + name + '")').all()
						.map((row) => row.name).filter((column) => column !== "_0_version").sort(),
				}])),
				version: db.prepare('select replicaVersion v from "_zero.replicationConfig"').get().v,
				leaked: ${JSON.stringify(sentinels)}.filter((value) => files.some((file) => file.includes(value))),
			}));`;
		return JSON.parse(
			await compose("exec", "-T", "zero-cache", "node", "-e", probe),
		) as {
			tables: Record<string, { rows: number; columns: string[] }>;
			version: string;
			leaked: string[];
		};
	}
	const ready = () =>
		until("zero-cache", async () => {
			const response = await fetch(`http://127.0.0.1:${zeroPort}/keepalive`);
			return response.ok;
		});
	// Starting the container again resets the counter, so check after each start.
	function assertSteady(label: string) {
		const inspected = Bun.spawnSync([
			...["docker", "inspect", "--format", "{{.RestartCount}}"],
			`${project}-zero-cache-1`,
		]);
		assert.equal(
			inspected.stdout.toString().trim(),
			"0",
			`zero-cache exited after ${label}`,
		);
	}
	const zeroLogins = () =>
		sql(`select string_agg(distinct usename::text, ',') from pg_stat_activity
			where application_name like 'zero%'`);

	const connect = (id: string, token: string) =>
		new Zero({
			cacheURL: `http://127.0.0.1:${zeroPort}`,
			userID: id,
			auth: token,
			context: { id },
			schema,
			mutators,
			kvStore: "mem",
			// Restarts on a busy machine outlast the default minute.
			disconnectTimeoutMs: 300_000,
		});
	let client: ReturnType<typeof connect> | undefined;

	const provision = (...options: string[]) =>
		run(["run", "--rm", "--no-deps", "-T", ...options, "zero-db-role"]);

	const changed =
		/publication ditero_sync is not the one .* nothing was granted/;
	// A database that already holds objects by Ditero's names must be refused,
	// before anything is granted from them.
	async function refusals() {
		await start([], database);
		await databaseReady();
		const refused = async (
			setup: string,
			message: RegExp,
			undo: string,
			...options: string[]
		) => {
			await sql(setup);
			const result = await provision(...options);
			assert.equal(result.exit, 1, `accepted: ${setup}`);
			assert.match(result.stderr, message);
			assert.equal(
				await sql(`select count(*) from pg_class, aclexplode(relacl) x
					where relname = 'unrelated' and x.grantee = to_regrole('ditero_zero')
					  and x.grantor = x.grantee`),
				"0",
			);
			await sql(undo);
		};
		await sql("create table public.unrelated (id text primary key)");
		for (const target of [
			"for all tables",
			"for tables in schema public",
			"for table public.unrelated",
			"for table public.unrelated (id)",
		])
			await refused(
				`create publication ditero_sync ${target}`,
				changed,
				"drop publication ditero_sync",
			);
		assert.equal(
			await sql("select count(*) from pg_roles where rolname='ditero_zero'"),
			"0",
			"a refused run left the role behind",
		);
		await sql("create role ditero_zero");
		await refused(
			"grant ditero_migrator to ditero_zero with inherit false, set true",
			/ditero_zero is a member of ditero_migrator/,
			"revoke ditero_migrator from ditero_zero",
		);
		for (const [grant, named, undo] of [
			[
				"grant select on public.unrelated to ditero_zero",
				/more than Zero needs: table public\.unrelated/,
				"revoke all on public.unrelated from ditero_zero",
			],
			[
				"grant select (id) on public.unrelated to ditero_zero",
				/more than Zero needs: table column public\.unrelated\.id/,
				"revoke all (id) on public.unrelated from ditero_zero",
			],
			[
				"alter default privileges for role ditero_migrator in schema public grant select on tables to ditero_zero",
				/more than Zero needs: default acl for role ditero_migrator/,
				"alter default privileges for role ditero_migrator in schema public revoke select on tables from ditero_zero",
			],
			[
				"grant create on schema public to ditero_zero",
				/more than Zero needs: CREATE on schema public/,
				"revoke create on schema public from ditero_zero",
			],
			[
				"grant temporary on database zero_change to ditero_zero",
				/more than Zero needs: TEMPORARY on database zero_change/,
				"revoke temporary on database zero_change from ditero_zero",
			],
		] as const)
			await refused(grant, named, undo);
		await refused(
			"grant create on database zero_change to ditero_zero",
			/more than Zero needs: CREATE on database zero_change.*ZERO_CHANGE_DB/,
			"select 1",
			...["--env", "ZERO_CHANGE_DB="],
		);
		// Zero's change database is named to the service, so grants on it are fine
		// on the first start and on every later one.
		for (const start of ["first", "second"]) {
			const accepted = await provision();
			assert.equal(accepted.exit, 0, `${start}: ${accepted.stderr}`);
			assert.equal(
				await sql(`select string_agg(privilege_type, ',' order by privilege_type)
					from pg_database, aclexplode(datacl)
					where datname = 'zero_change' and grantee = to_regrole('ditero_zero')`),
				"CONNECT,CREATE",
			);
		}
		await sql(
			"drop table public.unrelated; drop owned by ditero_zero cascade; drop role ditero_zero",
		);
	}

	try {
		if (mode === "fresh") {
			await refusals();
			assert.match(
				await compose("logs", database),
				/health during initialization: unhealthy/,
			);
			const old = await spawn([
				...composeCommand([await override("old-images", oldImages)]),
				...["up", "--no-build", "--detach"],
			]);
			assert.notEqual(
				old.exit,
				0,
				"started images older than the Compose file",
			);
			assert.match(
				await compose("logs", "zero-db-role"),
				/these images are older than this Compose file, so nothing was changed.*'up --build'/,
			);
			assert.equal(
				await sql(`select to_regclass('public.list') is null
					and to_regrole('ditero_zero') is null`),
				"t",
				"images older than the Compose file changed the database",
			);
			env.DITERO_ZERO_DB_PASSWORD = "";
			const missing = await run(["up", "--no-build", "--detach"]);
			assert.notEqual(missing.exit, 0, "started without the Zero password");
			assert.match(
				await compose("logs", "zero-db-role"),
				/DITERO_ZERO_DB_PASSWORD .* is required/,
			);
			assert.equal(
				await sql("select to_regclass('public.list') is null"),
				"t",
				"the app migrated without a working Zero role",
			);
			env.DITERO_ZERO_DB_PASSWORD = passwords.DITERO_ZERO_DB_PASSWORD;
			await start();
		} else {
			if (mode !== "upgrade") {
				await start([], database);
				await databaseReady();
			}
			if (mode === "external") env.DITERO_ZERO_DATABASE_URL = admin;
			// Kubernetes and the all-in-one bundle had this login as a superuser.
			if (mode === "restore") {
				env.DITERO_ZERO_DATABASE_URL = zeroDsn;
				await sql(
					`create role ditero_zero login superuser password '${passwords.DITERO_ZERO_DB_PASSWORD.replaceAll("'", "''")}';
					alter schema ${shard} owner to ditero_zero;
					alter default privileges for role ditero_zero in schema ${shard}
						grant all on tables to ditero_runtime, ditero_migrator`,
				);
			}
			await start([legacy]);
		}
		await ready();

		const headers = { "content-type": "application/json", origin };
		const credentials = {
			email: `sentinel-${randomUUID()}@example.test`,
			password: "replica-password-1",
			name: "Replica",
		};
		const authenticate = async (action: "sign-up" | "sign-in") => {
			const response = await fetch(`${origin}/api/auth/${action}/email`, {
				method: "POST",
				headers,
				body: JSON.stringify(credentials),
			});
			assert.equal(response.status, 200, await response.clone().text());
			return response;
		};
		await authenticate("sign-up");
		const signedIn = await authenticate("sign-in");
		const cookie = signedIn.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const { user } = (await signedIn.json()) as { user: { id: string } };
		const { token } = (await (
			await fetch(`${origin}/api/auth/token`, { headers: { cookie } })
		).json()) as { token: string };
		const workspaceId = await sql(
			`select id from workspace where owner_id='${user.id}'`,
		);
		// Server-only columns of synced tables, and rows of unsynced ones. Zero is
		// running, so they also cross the replication stream.
		const hidden = {
			verification: `sentinel-${randomUUID()}`,
			invite: `sentinel-${randomUUID()}`,
			channel: `sentinel-${randomUUID()}`,
			upload: `sentinel-${randomUUID()}`,
		};
		await sql(`insert into verification (id, identifier, value, expires_at)
				values ('sentinel', 'sentinel', '${hidden.verification}', now());
			insert into invite (id, workspace_id, token, created_by)
				values ('sentinel', '${workspaceId}', '${hidden.invite}', '${user.id}');
			insert into notification_channel (id, user_id, kind, config)
				values ('sentinel', '${user.id}', 'ntfy', '{"token": "${hidden.channel}"}');
			insert into attachment (id, workspace_id, parent_kind, parent_id, key_version,
				filename_ciphertext, content_type_ciphertext, dek_wrapped, declared_bytes,
				storage_key, upload_token, uploaded_by)
				values ('sentinel', '${workspaceId}', 'task', 'sentinel', 1, 'x', 'x', 'x', 1,
				'sentinel-storage', '${hidden.upload}', '${user.id}');`);
		const sentinels = [
			credentials.email,
			...Object.values(hidden),
			...(
				await sql(
					"select password from account union all select token from session",
				)
			).split("\n"),
		];
		assert.equal(sentinels.length, 7);

		const zero = connect(user.id, token);
		client = zero;
		const lists = zero.materialize(queries.lists.mine(), { ttl: "none" });
		let titles: string[] = [];
		lists.addListener((rows) => {
			titles = [...rows].map((row) => row.title);
		});
		// The client-side mutators check the synced membership.
		const memberships = zero.materialize(queries.memberships.mine(), {
			ttl: "none",
		});
		let member = false;
		memberships.addListener((rows) => {
			member = [...rows].some((row) => row.workspaceId === workspaceId);
		});
		await until("the membership to sync", async () => member);
		const create = (title: string) =>
			zero.mutate(
				mutators.list.create({
					id: randomUUID(),
					workspaceId,
					title,
					kind: "tasks",
					sortKey: "a0",
				}),
			);
		const stored = (title: string) =>
			sql(`select count(*) from list where title='${title}'`);
		// An edit made while Zero is down must survive whatever `change` does.
		async function acrossChange(title: string, change: () => Promise<void>) {
			await compose("stop", "zero-cache");
			const queued = create(title);
			await queued.client;
			await change();
			await ready();
			assert.notEqual((await queued.server).type, "error", title);
			assert.equal(await stored(title), "1");
			assertSteady(title);
		}
		assert.notEqual((await create("connected").server).type, "error");
		assert.equal(await stored("connected"), "1");

		if (mode !== "fresh") {
			// Positive control: this is what the old layout copied, and proof that
			// the replica probe sees it.
			const old = await until(
				"the old replica to hold the secrets",
				async () => {
					const state = await replica(sentinels);
					return state.leaked.length === sentinels.length && state;
				},
			);
			assert.ok("user_secret" in old.tables && "account" in old.tables);
			assert.notEqual(await sql("select count(*) from pg_event_trigger"), "0");
		}
		if (mode === "upgrade") {
			assert.equal(await zeroLogins(), "postgres");
			await acrossChange("queued during upgrade", start);
		}
		if (mode === "external") {
			const forShard = async (contains: string) => {
				const text = await documented("database-roles.md", "sql", contains);
				assert.match(text, /\\set app_id zero\n *\\set shard_num 0\n/);
				return text
					.replace("app_id zero", `app_id ${appId}`)
					.replace("shard_num 0", `shard_num ${shardNum}`);
			};
			const handoff = await forShard("hand Zero's objects to ditero_zero");
			const applied = () =>
				query("postgres", passwords.POSTGRES_PASSWORD, handoff);
			await sql(
				(
					await documented(
						"database-roles.md",
						"sql",
						"create role ditero_zero login",
					)
				).replace(
					"replace-me",
					passwords.DITERO_ZERO_DB_PASSWORD.replaceAll("'", "''"),
				),
			);
			assert.match((await applied()).stderr, /Zero is still connected/);
			await acrossChange("queued during handoff", async () => {
				await compose("stop", "app");
				await until(
					"the slot to be released",
					async () =>
						(await sql(
							"select count(*) from pg_replication_slots where active",
						)) === "0",
				);
				const moved = await applied();
				assert.equal(moved.exit, 0, moved.stderr);
				env.DITERO_ZERO_DATABASE_URL = zeroDsn;
				await start([], "app");
				await until(
					"the app",
					async () => (await fetch(`${origin}/health`)).ok,
				);
				const check = await forShard("Zero's login: every column must be t");
				assert.equal((await asZero(check)).stdout, "t|t|t|t|t|t");
				// The same check has to notice the login this replaces.
				assert.match(await sql(check), /^f\|/);
				await start();
			});
			assert.match(
				await compose("logs", "zero-db-role"),
				/not managing the ditero_zero role/,
			);
			// Neither DSN names an sslmode, and this server accepts nothing else.
			assert.equal(
				await sql(`select bool_and(ssl) from pg_stat_ssl join pg_stat_activity using (pid)
					where usename = 'ditero_zero'`),
				"t",
			);
		}
		if (mode === "restore") {
			const clients = `select string_agg("clientID" || ':' || "lastMutationID", ',' order by "clientID")
				from ${shard}.clients`;
			await acrossChange("queued during restore", async () => {
				await compose("stop", "app");
				const before = await sql(clients);
				assert.match(before, /:[1-9]/);
				const dump = await run([
					...["exec", "-T", database, "pg_dump", "-U", "postgres"],
					...["-d", "ditero", "--format=custom"],
				]);
				assert.equal(dump.exit, 0, dump.stderr);
				await compose("down", "--volumes");
				env.DITERO_ZERO_DATABASE_URL = undefined;
				await start([], database);
				await databaseReady();
				await compose("run", "--rm", "-T", "zero-db-role");
				const archive = new Blob([dump.output]);
				// Without the list, the demoted role cannot own the event triggers.
				const unfiltered = await run(
					[
						...["exec", "-T", database, "pg_restore", "-U", "postgres"],
						...["-d", "ditero", "--clean", "--if-exists", "--exit-on-error"],
					],
					archive,
				);
				assert.notEqual(unfiltered.exit, 0);
				assert.match(unfiltered.stderr, /EVENT TRIGGER|event trigger/);
				const inDatabase = `${composeCommand().join(" ")} exec -T ${database}`;
				const bundled = (
					await documented("backup-restore.md", "sh", "exec -T upstream-db sh")
				)
					.replace(/docker compose[\s\S]*?exec -T upstream-db/, inDatabase)
					.replace("< ditero.dump", "");
				const kubernetes = (
					await documented("backup-restore.md", "sh", "WORKDIR/restore")
				)
					.replace(/kubectl .* DATABASE_POD --/, inDatabase)
					.replace("shard=zero_0", `shard=${shard}`)
					.replace("WORKDIR", "/var/lib/postgresql")
					.replace("< database.dump", "");
				assert.ok(
					kubernetes.includes(inDatabase) && kubernetes.includes(shard),
				);
				// Each also has to work after the failed attempt before it.
				for (const command of [bundled, kubernetes]) {
					const restored = await spawn(["sh", "-euc", command], archive);
					assert.equal(restored.exit, 0, restored.stderr);
					assert.equal(await sql(clients), before);
					assert.equal(await sql("select count(*) from pg_event_trigger"), "0");
				}
				await start();
			});
		}

		// The Zero login: no superuser, and SELECT on the synced columns only.
		assert.equal(await zeroLogins(), "ditero_zero");
		assert.equal(
			await sql(`select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
				from pg_roles where rolname='ditero_zero'`),
			"f|f|f|t|t",
		);
		const readable = JSON.parse(
			await sql(`select json_object_agg(relname, columns) from (
				select c.relname, json_agg(a.attname order by a.attname collate "C") as columns
				from pg_class c join pg_namespace n on n.oid=c.relnamespace
				join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
				where n.nspname in ('public', 'server_private') and c.relkind in ('r','p')
				and has_column_privilege('ditero_zero', c.oid, a.attnum, 'SELECT,INSERT,UPDATE,REFERENCES')
				group by c.relname) readable`),
		);
		assert.deepEqual(readable, synced);
		assert.equal((await asZero("select count(*) from list")).exit, 0);
		for (const denied of [
			...["user_secret", "personal_access_token", "user_key_secret"],
			...["membership_key", "session", "account"],
		].map((table) => `select * from public.${table}`))
			assert.match((await asZero(denied)).stderr, /permission denied/);
		for (const column of [
			"token from invite",
			"config from notification_channel",
			"upload_token from attachment",
			'email from "user"',
		])
			assert.match(
				(await asZero(`select ${column}`)).stderr,
				/permission denied/,
			);
		assert.match(
			(await asZero("create publication everything for all tables")).stderr,
			/must be superuser/,
		);
		assert.equal(await sql("select count(*) from pg_event_trigger"), "0");

		// Rows written outside Zero reach the client through the replica. Updates
		// and deletes need the primary key in every column list.
		const outside = randomUUID();
		await sql(`insert into list (id, workspace_id, owner_id, title, kind, sort_key)
			values ('${outside}', '${workspaceId}', '${user.id}', 'replicated', 'tasks', 'a1')`);
		await until("the replicated row", async () =>
			titles.includes("replicated"),
		);
		await sql(`update list set title='renamed' where id='${outside}';
			update invite set token=token || '-again', uses=1 where id='sentinel'`);
		await until("the replicated update", async () =>
			titles.includes("renamed"),
		);
		await sql(`delete from list where id='${outside}'`);
		await until(
			"the replicated delete",
			async () => titles.length > 0 && !titles.includes("renamed"),
		);

		const publishedColumns = async () =>
			JSON.parse(
				await sql(`select json_object_agg(tablename,
						(select json_agg(name order by name collate "C") from unnest(attnames) as name))
					from pg_publication_tables where pubname='ditero_sync'`),
			) as Record<string, string[]>;
		async function assertReplica(previous?: string) {
			const published = await publishedColumns();
			const rows = JSON.parse(
				await sql(
					`select json_object_agg(name, rows) from (${Object.keys(published)
						.map(
							(name) =>
								`select '${name}' as name, count(*) as rows from public."${name}"`,
						)
						.join(" union all ")}) counts`,
				),
			) as Record<string, number>;
			const expected = Object.fromEntries(
				Object.entries(published).map(([name, columns]) => [
					name,
					{ rows: rows[name], columns },
				]),
			);
			const state = await until("a complete replica", async () => {
				const current = await replica(sentinels);
				return (
					current.version !== previous &&
					Bun.deepEquals(current.tables, expected) &&
					current
				);
			});
			assert.deepEqual(state.leaked, [], "a secret is in the replica files");
			return state;
		}
		// Row counts include the tables under row security, so a login that lost
		// BYPASSRLS would fail here with a silently partial copy.
		const first = await assertReplica();
		assert.deepEqual(
			Object.fromEntries(
				Object.entries(first.tables).map(([name, table]) => [
					name,
					table.columns,
				]),
			),
			synced,
		);
		// zero-cache drops a superseded slot after five idle minutes; until then it
		// holds WAL. Do the same drop as the same role instead of waiting for it.
		await until(
			"one active replication slot",
			async () =>
				(await sql(
					"select count(*) from pg_replication_slots where active",
				)) === "1",
		);
		const dropped = await asZero(
			"select pg_drop_replication_slot(slot_name) from pg_replication_slots where not active",
		);
		assert.equal(dropped.exit, 0, dropped.stderr);
		assert.equal(await sql("select count(*) from pg_replication_slots"), "1");
		if (mode === "fresh" || mode === "upgrade")
			assert.equal(
				await sql(
					`select count(*) from "zero_0/cdc"."changeLog"
						where change::text like any (array['%${sentinels.join("%','%")}%'])`,
					mode === "fresh" ? "zero_change" : undefined,
				),
				"0",
			);

		if (mode === "fresh") {
			const log = (await run(["logs", "--no-log-prefix", database])).stdout;
			// Positive control: the server does log statements and their values.
			assert.ok(log.includes(hidden.invite));
			for (const [name, password] of Object.entries(passwords))
				assert.ok(
					!log.includes(password.split("'")[0]),
					`${name} is in the database log`,
				);
			await migrations(first.version);
		}
		// Synced tables changed by a migration must resync without zero-cache
		// exiting: the all-in-one bundle treats an exit as a failure.
		async function migrations(initial: string) {
			let version = initial;
			const restart = async (label: string, resyncs: boolean) => {
				await compose("stop", "zero-cache");
				await start();
				await ready();
				const state = await assertReplica(resyncs ? version : undefined);
				assert.equal(state.version !== version, resyncs, label);
				assertSteady(label);
				version = state.version;
				return state;
			};
			// What a migration does last: record what it published.
			const record = async () =>
				sql(
					`comment on publication ditero_sync is '${publicationComment(await publishedColumns())}'`,
				);
			await compose("stop", "zero-cache");
			for (const [widen, undo] of [
				[
					"alter publication ditero_sync add table public.session (id, token)",
					"alter publication ditero_sync drop table public.session",
				],
				[
					`alter publication ditero_sync drop table public.invite;
						alter publication ditero_sync add table public.invite (${synced.invite.join(", ")}, token)`,
					`alter publication ditero_sync drop table public.invite;
						alter publication ditero_sync add table public.invite (${synced.invite.join(", ")})`,
				],
			]) {
				await sql(widen);
				const result = await provision();
				assert.equal(result.exit, 1, `accepted: ${widen}`);
				assert.match(result.stderr, changed);
				for (const table of ["session", "invite"])
					assert.match(
						(await asZero(`select token from ${table}`)).stderr,
						/permission denied/,
					);
				await sql(undo);
			}
			const listColumns = synced.list.join(", ");
			const unpublished = await (async () => {
				await sql("alter table list add column replica_probe text");
				return restart("an unpublished column", false);
			})();
			assert.ok(!unpublished.tables.list.columns.includes("replica_probe"));
			const publish = `alter publication ditero_sync add table public.list (${listColumns}, replica_probe);
				grant select (replica_probe) on public.list to ditero_zero;`;
			await sql(`begin; alter publication ditero_sync drop table public.list; ${publish}
				create table public.probe (id text primary key, other text not null);
				insert into probe values ('a', 'b');
				alter publication ditero_sync add table public.probe (id, other);
				grant select (id, other) on public.probe to ditero_zero; commit`);
			await record();
			const added = await restart("a published column", true);
			assert.ok(added.tables.list.columns.includes("replica_probe"));
			for (const [label, change] of [
				[
					"a column recreated with the same name and type",
					`begin; alter publication ditero_sync drop table public.list;
						alter table list drop column replica_probe;
						alter table list add column replica_probe text; ${publish} commit`,
				],
				["a renamed table", "alter table probe rename to probe_renamed"],
				[
					"another primary key",
					`alter table probe_renamed drop constraint probe_pkey,
						add constraint probe_pkey primary key (other)`,
				],
			]) {
				await sql(change);
				await record();
				await restart(label, true);
			}
			await restart("no change", false);
		}
		assertSteady("the start");
		assert.notEqual((await create("after resync").server).type, "error");

		if (mode === "upgrade") {
			// The documented rollback, then this release again.
			env.DITERO_ZERO_DATABASE_URL = zeroDsn;
			env.ZERO_APP_PUBLICATIONS = "ditero_sync";
			await acrossChange("queued during rollback", async () => {
				await compose("stop", "app");
				await start([legacy]);
			});
			assert.equal(await zeroLogins(), "ditero_zero");
			assert.deepEqual((await replica(sentinels)).leaked, []);
			env.DITERO_ZERO_DATABASE_URL = undefined;
			env.ZERO_APP_PUBLICATIONS = undefined;
			await acrossChange("queued during second upgrade", start);
			await assertReplica();
		}
		console.log(`zero-replica: ${mode} passed`);
	} catch (error) {
		console.error((await run(["logs", "--tail", "40"])).stdout);
		throw error;
	} finally {
		await client?.close().catch(() => {});
		await run(["down", "--volumes", "--remove-orphans"]);
		await rm(directory, { recursive: true, force: true });
	}
}

const requested = process.argv.slice(2);
const unknown = requested.filter(
	(name) => !(scenarios as readonly string[]).includes(name),
);
if (unknown.length) throw new Error(`unknown scenario: ${unknown.join(", ")}`);
const pending = scenarios.filter(
	(name) => !requested.length || requested.includes(name),
);
let failed = false;
// Two stacks at a time is what a CI runner carries.
await Promise.all(
	[0, 1].map(async () => {
		for (let mode = pending.shift(); mode; mode = pending.shift())
			await scenario(mode).catch((error) => {
				failed = true;
				console.error(mode, error);
			});
	}),
);
process.exit(failed ? 1 : 0);
