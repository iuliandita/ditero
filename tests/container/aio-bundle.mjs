import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildConfiguration,
	defaultReadSecretFile,
	health,
	parseSecretFileContent,
	renderPgHba,
	roleBootstrapSql,
	roleReuseSql,
	startHealthMonitor,
	validateClusterState,
	validateVolumeTopdir,
} from "../../deploy/docker/aio/rootfs/usr/local/lib/ditero-aio/config.mjs";

let checks = 0;
const check = (fn) => {
	fn();
	checks++;
};
check(() => {
	const lock = JSON.parse(
		readFileSync(
			new URL("../../deploy/docker/aio/packages.lock.json", import.meta.url),
		),
	);
	for (const architecture of ["x86_64", "aarch64"]) {
		const packages = lock.packages.filter(
			(pkg) => pkg.architecture === architecture,
		);
		const musl = packages.filter((pkg) => pkg.name === "musl");
		const utils = packages.filter((pkg) => pkg.name === "musl-utils");
		assert.equal(musl.length, 1);
		assert.equal(utils.length, 1);
		assert.equal(utils[0].version, musl[0].version);
	}
});
check(() => {
	const dockerfile = readFileSync(
		new URL("../../deploy/docker/Dockerfile.all-in-one", import.meta.url),
		"utf8",
	);
	assert.match(dockerfile, /^ARG LITESTREAM_IMAGE$/m);
	const publication = readFileSync(
		new URL("../../.github/workflows/aio-experimental.yml", import.meta.url),
		"utf8",
	);
	assert.match(publication, /--target zero-runtime/);
	assert.match(publication, /--platform "linux\/\$ARCH"/);
	assert.match(
		publication,
		/--build-arg LITESTREAM_IMAGE=ditero-zero:aio-candidate/,
	);
});
const pg = {
	POSTGRES_PASSWORD: "admin synthetic",
	DITERO_MIGRATION_DB_PASSWORD: "migration synthetic",
	DITERO_RUNTIME_DB_PASSWORD: "runtime synthetic",
	ZERO_DATABASE_PASSWORD: "replication synthetic",
};
const api = {
	DITERO_RUNTIME_DB_PASSWORD: pg.DITERO_RUNTIME_DB_PASSWORD,
	BETTER_AUTH_SECRET: "auth synthetic",
	DITERO_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
	BETTER_AUTH_URL: "https://example.com",
	PUBLIC_ZERO_URL: "https://sync.example.com",
};
check(() => {
	for (const suffix of ["/path", "/?query=1", "/#fragment"])
		assert.throws(
			() =>
				buildConfiguration("api", {
					...api,
					BETTER_AUTH_URL: `https://example.com${suffix}`,
				}),
			/BETTER_AUTH_URL.*path, query or fragment/,
		);
	assert.equal(
		buildConfiguration("api", {
			...api,
			BETTER_AUTH_URL: "https://example.com/",
		}).env.BETTER_AUTH_URL,
		"https://example.com",
	);
});
check(() => {
	for (const value of ["", "private", "invalid"]) {
		assert.equal(
			buildConfiguration("api", { ...api, DITERO_DISCOVERY: value }).env
				.DITERO_DISCOVERY,
			value,
		);
	}
});
check(() => {
	const config = buildConfiguration("postgres", pg);
	assert.equal(config.env.PGDATABASE, "postgres");
	assert.equal(config.env.PGUSER, "ditero_pgadmin");
});
check(() => {
	const password = " leading and trailing spaces ";
	const config = buildConfiguration(
		"api",
		{
			...api,
			DITERO_RUNTIME_DB_PASSWORD: "",
			DITERO_RUNTIME_DB_PASSWORD_FILE: "/synthetic",
			BETTER_AUTH_SECRET: password,
		},
		() => Buffer.from(`${password}\r\n`),
	);
	assert.equal(
		decodeURIComponent(new URL(config.env.DATABASE_URL).password),
		password,
	);
	assert.equal(config.env.BETTER_AUTH_SECRET, password);
});
check(() => {
	const providers = {
		...api,
		GITHUB_CLIENT_ID: "gh-id",
		GITHUB_CLIENT_SECRET_FILE: "/synthetic",
		MICROSOFT_TENANT: "organizations",
		DITERO_OIDC_PROVIDERS: "family",
		DITERO_OIDC_FAMILY_ISSUER: "https://idp.example.com",
		DITERO_OIDC_FAMILY_CLIENT_SECRET_FILE: "/run/secrets/family",
	};
	const config = buildConfiguration("api", providers, () =>
		Buffer.from("gh-secret\n"),
	);
	assert.equal(config.env.GITHUB_CLIENT_ID, "gh-id");
	assert.equal(config.env.GITHUB_CLIENT_SECRET, "gh-secret");
	assert.equal(config.env.GITHUB_CLIENT_SECRET_FILE, undefined);
	assert.equal(config.env.MICROSOFT_TENANT, "organizations");
	assert.equal(config.env.DITERO_OIDC_PROVIDERS, "family");
	assert.equal(config.env.DITERO_OIDC_FAMILY_ISSUER, "https://idp.example.com");
	assert.equal(
		config.env.DITERO_OIDC_FAMILY_CLIENT_SECRET_FILE,
		"/run/secrets/family",
	);
	for (const role of ["postgres", "migrate", "zero"])
		assert.throws(
			() =>
				buildConfiguration(role, {
					...(role === "postgres" ? pg : {}),
					...(role === "migrate"
						? { DITERO_MIGRATION_DB_PASSWORD: pg.DITERO_MIGRATION_DB_PASSWORD }
						: {}),
					...(role === "zero"
						? { ZERO_DATABASE_PASSWORD: "x", ZERO_ADMIN_PASSWORD: "y" }
						: {}),
					DITERO_OIDC_FAMILY_ISSUER: "https://idp.example.com",
				}),
			/not allowed for this role/,
		);
});
check(() => {
	const config = buildConfiguration("api", api);
	for (const failed of ["none", "database", "health", "query", "mutate"]) {
		const visited = [];
		const result = health(config, (command, args) => {
			if (command === "psql")
				return {
					status: failed === "database" ? 1 : 0,
					stdout: "ditero_runtime|ditero\n",
				};
			const route = args.at(-1).split("/").at(-1);
			visited.push(route);
			return {
				status: route === "health" && failed === route ? 1 : 0,
				stdout: failed === route ? "200" : "401",
			};
		});
		assert.equal(result, failed === "none", `${failed} probe`);
		if (failed === "none")
			assert.deepEqual(visited, ["health", "query", "mutate"]);
	}
});
// A retained volume starts a private, socket-only server first. It answers the
// administrator check with the same state file, so only TCP tells them apart.
check(() => {
	const config = buildConfiguration("postgres", pg);
	const probe = (up, state = "roles-complete\n") =>
		health(
			config,
			(command, args) => ({
				status: up.includes(command === "psql" ? "socket" : args[2]) ? 0 : 1,
			}),
			() => state,
		);
	assert.equal(probe(["socket", "127.0.0.1"]), true);
	assert.equal(probe(["socket"]), false, "private bootstrap server");
	assert.equal(probe(["127.0.0.1"]), false, "no administrator access");
	assert.equal(probe(["socket", "127.0.0.1"], "initdb-complete\n"), false);
});
// Compose creates the same roles with passwords and must hide them the same way.
check(() => {
	const source = readFileSync(
		new URL("../../deploy/docker/zero-database.mjs", import.meta.url),
		"utf8",
	);
	const init = readFileSync(
		new URL("../../deploy/docker/postgres-init.sh", import.meta.url),
		"utf8",
	);
	const settings = [
		...roleBootstrapSql().matchAll(/^SET (\w+) TO '([^']+)';$/gm),
	];
	assert.equal(settings.length, 17);
	for (const [, name, value] of settings) {
		assert.ok(source.includes(`\t${name}: "${value}",\n`), name);
		assert.match(init, new RegExp(`[ "]-c ${name}=${value}[ "]`), name);
	}
	// PostgreSQL decides at BEGIN whether to log a sampled transaction.
	const bootstrap = roleBootstrapSql();
	assert.ok(
		bootstrap.indexOf("SET log_transaction_sample_rate") <
			bootstrap.indexOf("\nBEGIN;"),
	);
});
for (const [role, env, uid] of [
	["postgres", pg, 1001],
	[
		"migrate",
		{ DITERO_MIGRATION_DB_PASSWORD: pg.DITERO_MIGRATION_DB_PASSWORD },
		1000,
	],
	["api", api, 1000],
	[
		"zero",
		{
			ZERO_DATABASE_PASSWORD: pg.ZERO_DATABASE_PASSWORD,
			ZERO_ADMIN_PASSWORD: "zero admin synthetic",
		},
		1002,
	],
]) {
	const config = buildConfiguration(role, env);
	check(() => assert.equal(config.uid, uid));
	if (role !== "postgres")
		check(() => assert.equal(config.env.POSTGRES_PASSWORD, undefined));
	if (role !== "api")
		check(() => assert.equal(config.env.DITERO_ENCRYPTION_KEY, undefined));
	if (role !== "zero")
		check(() => assert.equal(config.env.ZERO_ADMIN_PASSWORD, undefined));
	check(() =>
		assert.throws(() =>
			buildConfiguration(role, {
				...env,
				[role === "api" ? "POSTGRES_PASSWORD" : "BETTER_AUTH_SECRET"]:
					"foreign",
			}),
		),
	);
}
check(() =>
	assert.throws(() =>
		buildConfiguration("api", { ...api, NODE_OPTIONS: "--inspect" }),
	),
);
check(() =>
	assert.throws(() => buildConfiguration("api", { ...api, API_PORT: "9999" })),
);
check(() =>
	assert.throws(() =>
		buildConfiguration(
			"api",
			{ ...api, DITERO_RUNTIME_DB_PASSWORD_FILE: "/synthetic" },
			() => "file value",
		),
	),
);
check(() =>
	assert.throws(() =>
		buildConfiguration("postgres", {
			...pg,
			ZERO_DATABASE_PASSWORD: pg.POSTGRES_PASSWORD,
		}),
	),
);
check(() =>
	assert.equal(
		parseSecretFileContent("X", Buffer.from(" secret with spaces \r\n")),
		" secret with spaces ",
	),
);
check(() =>
	assert.throws(() => parseSecretFileContent("X", Buffer.from("bad\nvalue"))),
);
const top = { exists: true, type: "dir", uid: 1001, mode: 0o700, entries: [] };
check(() =>
	assert.deepEqual(validateVolumeTopdir(top, { name: "postgres", uid: 1001 }), {
		fresh: true,
		adopt: false,
	}),
);
check(() =>
	assert.throws(() =>
		validateVolumeTopdir({ ...top, uid: 0 }, { name: "postgres", uid: 1001 }),
	),
);
check(() =>
	assert.throws(() =>
		validateVolumeTopdir(
			{ ...top, mode: 0o755 },
			{ name: "postgres", uid: 1001 },
		),
	),
);
check(() =>
	assert.throws(() =>
		validateClusterState({
			topdir: { ...top, entries: ["data", "ditero-init.state"] },
			data: { ...top, entries: ["PG_VERSION"] },
			pgVersion: "18\n",
			marker: "initdb-complete\n",
		}),
	),
);
check(() => {
	const attributes =
		/ROLE ditero_zero (?:LOGIN )?NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT REPLICATION BYPASSRLS/;
	assert.match(roleBootstrapSql(), attributes);
	assert.match(roleReuseSql(), attributes);
	const network = renderPgHba()
		.split("\n")
		.filter((line) => line.startsWith("host"));
	assert.deepEqual(
		network.map((line) => line.split(/\s+/)),
		[
			[
				"host",
				"ditero",
				"ditero_migrator,ditero_runtime,ditero_zero",
				"samenet",
				"scram-sha-256",
			],
		],
	);
});
const zero = buildConfiguration("zero", {
	ZERO_DATABASE_PASSWORD: pg.ZERO_DATABASE_PASSWORD,
	ZERO_ADMIN_PASSWORD: "admin",
});
check(() =>
	assert.equal(zero.env.ZERO_QUERY_URL, "http://api:3000/api/zero/query"),
);
check(() =>
	assert.equal(new URL(zero.env.ZERO_UPSTREAM_DB).hostname, "postgres"),
);
check(() => assert.equal(zero.env.ZERO_ENABLE_CRUD_MUTATIONS, "false"));
check(() => assert.equal(zero.env.ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS, "30"));
check(() => {
	for (const [name, value] of Object.entries({
		ZERO_IN_CONTAINER: "1",
		ZERO_LITESTREAM_CONFIG_PATH: "/etc/litestream.yml",
		ZERO_LITESTREAM_CONFIG_PATH_V5: "/etc/litestream-v5.yml",
		ZERO_LITESTREAM_EXECUTABLE: "/usr/local/bin/litestream",
		ZERO_LITESTREAM_EXECUTABLE_V5: "/usr/local/bin/litestream-v5",
		ZERO_LOG_FORMAT: "json",
		ZERO_SERVER_VERSION: "1.11.6",
		ZERO_AUTH_REQUIRE_SERVER_USER_ID: "true",
		ZERO_REPLICA_FILE: "/var/lib/ditero/zero/replica.db",
		ZERO_APP_PUBLICATIONS: "ditero_sync",
		ZERO_MUTATE_URL: "http://api:3000/api/zero/mutate",
	}))
		assert.equal(zero.env[name], value, name);
});
check(() =>
	assert.throws(() =>
		buildConfiguration("zero", {
			ZERO_DATABASE_PASSWORD: pg.ZERO_DATABASE_PASSWORD,
			ZERO_ADMIN_PASSWORD: "zero admin synthetic",
			ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS: "300",
		}),
	),
);
const dir = mkdtempSync(join(tmpdir(), "ditero-aio-source-"));
try {
	const file = join(dir, "credential");
	writeFileSync(file, "synthetic", { mode: 0o600 });
	check(() =>
		assert.equal(defaultReadSecretFile(file).toString(), "synthetic"),
	);
	for (const mode of [0o640, 0o604, 0o620, 0o602, 0o610, 0o601]) {
		chmodSync(file, mode);
		check(() => assert.throws(() => defaultReadSecretFile(file)));
	}
	chmodSync(file, 0o600);
	const link = join(dir, "link");
	symlinkSync(file, link);
	check(() => assert.throws(() => defaultReadSecretFile(link)));
	for (const mode of [0o740, 0o704, 0o720, 0o702, 0o710, 0o701]) {
		chmodSync(dir, mode);
		check(() => assert.throws(() => defaultReadSecretFile(file)));
	}
	chmodSync(dir, 0o700);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

check(() =>
	assert.throws(() =>
		buildConfiguration("zero", {
			ZERO_DATABASE_PASSWORD: "replication",
			ZERO_ADMIN_PASSWORD: "admin",
			DITERO_SMTP_PASSWORD: "foreign",
		}),
	),
);

// Exercise the actual monitor's consecutive-failure reset and terminal callback.
await new Promise((resolve, reject) => {
	const results = [true, false, false, true, false, false, false];
	let probes = 0;
	const deadline = setTimeout(() => {
		cancel();
		reject(new Error("monitor deadline"));
	}, 2000);
	const cancel = startHealthMonitor({
		intervalMs: 1,
		startupMs: 0,
		probe: async () => results[probes++],
		onFailure: () => {
			clearTimeout(deadline);
			try {
				assert.equal(probes, 7);
				checks++;
				resolve();
			} catch (error) {
				reject(error);
			}
		},
	});
});

// A fake Compose executable exercises host process ownership without Docker.
const lifecycle = mkdtempSync(join(tmpdir(), "ditero-aio-lifecycle-"));
const wrapper = fileURLToPath(
	new URL("../../deploy/docker/aio/run-bundle.sh", import.meta.url),
);
const configuration = new URL(
	"../../deploy/docker/aio/rootfs/usr/local/lib/ditero-aio/config.mjs",
	import.meta.url,
).href;
const fakeDocker = join(lifecycle, "docker");
writeFileSync(
	fakeDocker,
	`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const file = name => path.join(process.env.AIO_TEST_DIR, name);
const args = process.argv.slice(2);
if (args.includes("config")) process.exit(0);
if (args.includes("stop")) {
 fs.writeFileSync(file("stopped"), "scoped graph stopped");
 try { process.kill(Number(fs.readFileSync(file("up-pid"), "utf8")), "SIGTERM"); } catch(error) { if(error.code !== "ESRCH") throw error; }
 process.exit(0);
}
if (!args.includes("up")) process.exit(2);
fs.writeFileSync(file("up-pid"), String(process.pid));
if (process.env.AIO_TEST_MODE === "failure") process.exit(7);
process.on("SIGTERM", () => { fs.writeFileSync(file("reaped"), "terminated"); process.exit(0); });
if (process.env.AIO_TEST_MODE === "health") {
 import(process.env.AIO_TEST_CONFIG).then(({startHealthMonitor}) => {
  let probes = 0;
  startHealthMonitor({intervalMs: 5, startupMs: 0, probe: async () => ++probes === 1,
   onFailure: () => { fs.writeFileSync(file("health-failed"), String(probes)); process.exit(1); }});
 });
} else setInterval(() => {}, 1000);
`,
	{ mode: 0o700 },
);
async function lifecycleCase(mode) {
	const caseDir = join(lifecycle, mode);
	// Keep each mocked graph's receipt separate.
	const { mkdirSync } = await import("node:fs");
	mkdirSync(caseDir, { mode: 0o700 });
	// Instrument shell builtins while sourcing unchanged wrapper bytes. The
	// wrapper stays $0 so its own relative Compose path remains unchanged.
	const shellArgs =
		mode === "failure"
			? [
					"-c",
					`
kill() { printf '%s\\n' "$*" >> "$AIO_TEST_DIR/kill-calls"; command kill "$@"; }
wait() { printf '%s\\n' "$*" >> "$AIO_TEST_DIR/wait-calls"; command wait "$@"; }
. "$0"
`,
					wrapper,
				]
			: [wrapper];
	const child = spawn("sh", shellArgs, {
		env: {
			...process.env,
			PATH: `${lifecycle}:${process.env.PATH}`,
			DITERO_AIO_IMAGE: `example/image@sha256:${"1".repeat(64)}`,
			AIO_TEST_DIR: caseDir,
			AIO_TEST_MODE: mode,
			AIO_TEST_CONFIG: configuration,
		},
		stdio: "ignore",
	});
	let upPid;
	let completed = false;
	const completion = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
	try {
		const until = Date.now() + 2000;
		while (!existsSync(join(caseDir, "up-pid"))) {
			assert.ok(Date.now() < until, "mock Compose did not start");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		upPid = Number(readFileSync(join(caseDir, "up-pid"), "utf8"));
		if (mode === "term") child.kill("SIGTERM"); // Only the host wrapper receives this signal.
		const result = await completion;
		completed = true;
		assert.deepEqual(result, {
			code: mode === "term" ? 143 : mode === "failure" ? 7 : 1,
			signal: null,
		});
		assert.ok(existsSync(join(caseDir, "stopped")));
		assert.throws(() => process.kill(upPid, 0), { code: "ESRCH" });
		if (mode === "term") assert.ok(existsSync(join(caseDir, "reaped")));
		else if (mode === "failure") {
			assert.equal(existsSync(join(caseDir, "kill-calls")), false);
			assert.equal(
				readFileSync(join(caseDir, "wait-calls"), "utf8"),
				`${upPid}\n`,
			);
			checks++;
		} else
			assert.equal(readFileSync(join(caseDir, "health-failed"), "utf8"), "4");
		checks += 4;
	} finally {
		clearTimeout(deadline);
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		if (upPid && !completed) {
			try {
				process.kill(upPid, "SIGKILL");
			} catch (error) {
				if (error.code !== "ESRCH") {
					console.error("Owned mock process cleanup failed", error);
					process.exitCode = 1;
				}
			}
		}
	}
}
try {
	await lifecycleCase("term");
	await lifecycleCase("health");
	await lifecycleCase("failure");
} finally {
	rmSync(lifecycle, { recursive: true, force: true });
}
console.log(`${checks} source controls passed; no runtime qualification`);
