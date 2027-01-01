// Database steps that run beside zero-cache, never inside a live one.
//
//   role     Bundled Compose only, as the administrator: create or repair the
//            ditero_zero login and hand it the schemas an older release let
//            zero-cache create as `postgres`.
//   prepare  As Zero's own login, right before zero-cache starts: point an
//            existing shard at the ditero_sync publication, and ask for a resync
//            after a migration changed what it publishes.
//
// Both are idempotent. Error messages never contain connection strings.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

const ROLE = "ditero_zero";
const PUBLICATION = "ditero_sync";
// Migrations end this comment with a digest of what they publish.
const MANAGED = "managed by ditero migrations: sha256 ";

const env = process.env;
const shard =
	env.DITERO_ZERO_SHARD_SCHEMA ||
	`${env.ZERO_APP_ID || "zero"}_${env.ZERO_SHARD_NUM || "0"}`;
const app = shard.slice(0, shard.lastIndexOf("_"));
const shardNum = shard.slice(app.length + 1);

const postgres = createRequire(
	realpathSync("/opt/app/node_modules/@rocicorp/zero/package.json"),
)("postgres");

// Provisioning sends a password, and an operator may log every statement. Same
// settings as the all-in-one bootstrap. They are sent with the connection,
// because PostgreSQL decides at BEGIN whether to log a sampled transaction.
const PRIVATE_LOGGING = {
	log_statement: "none",
	log_min_error_statement: "panic",
	log_min_duration_statement: "-1",
	log_min_duration_sample: "-1",
	log_statement_sample_rate: "0",
	log_transaction_sample_rate: "0",
	log_duration: "off",
	log_parameter_max_length: "0",
	log_parameter_max_length_on_error: "0",
	log_error_verbosity: "terse",
	debug_print_parse: "off",
	debug_print_rewritten: "off",
	debug_print_plan: "off",
	log_statement_stats: "off",
	log_parser_stats: "off",
	log_planner_stats: "off",
	log_executor_stats: "off",
};

// Zero's change log and CVRs may live in other databases of the same server.
function configuredDatabases() {
	const address = (url) => `${url.hostname}:${url.port || 5432}`;
	const server = address(new URL(env.DITERO_ADMIN_DB));
	return ["ZERO_CVR_DB", "ZERO_CHANGE_DB"].flatMap((name) => {
		if (!env[name]) return [];
		if (!URL.canParse(env[name])) throw new Error(`${name} is not a valid URL`);
		const url = new URL(env[name]);
		return address(url) === server && decodeURIComponent(url.username) === ROLE
			? [decodeURIComponent(url.pathname.slice(1))]
			: [];
	});
}

async function provisionRole(sql) {
	for (const [name, value] of Object.entries(PRIVATE_LOGGING)) {
		const [{ set }] = await sql`select current_setting(${name}) as set`;
		if (set !== value) throw new Error(`the server refused ${name}=${value}`);
	}
	const schemas = [app, shard, `${shard}/cdc`, `${shard}/cvr`];
	const [live] = await sql`
		select 1 from pg_replication_slots s
		join pg_namespace n on n.nspname = ${shard}
		where s.active and starts_with(s.slot_name, ${`${shard}_`})
		  and n.nspowner <> coalesce(to_regrole(${ROLE})::oid, 0)`;
	if (live) throw new Error("stop the running zero-cache, then start again");
	const memberships = await sql`
		select roleid::regrole::text as name from pg_auth_members
		where member = to_regrole(${ROLE}) order by 1`;
	if (memberships.length)
		throw new Error(
			`the existing role ${ROLE} is a member of ${list(memberships)}, which it could switch to. As the administrator, REVOKE each of those roles from ${ROLE}, then start again`,
		);
	await checkPublication(sql);

	const [role] = await sql`select 1 from pg_roles where rolname = ${ROLE}`;
	if (!role) await sql`create role ${sql(ROLE)}`;
	const [{ statement }] = await sql`
		select format(
			'alter role %I login nosuperuser nocreatedb nocreaterole noinherit replication bypassrls password %L',
			${ROLE}::text, ${env.DITERO_ZERO_DB_PASSWORD}::text) as statement`;
	await sql.unsafe(statement);
	const [{ database }] = await sql`select current_database() as database`;
	const databases = [...new Set([database, ...configuredDatabases()])];
	for (const name of databases)
		await sql`grant connect, create on database ${sql(name)} to ${sql(ROLE)}`;
	await sql`grant usage on schema public to ${sql(ROLE)}`;
	// The migration grants these too, unless the role did not exist when it ran.
	const grants = await sql`
		select format('grant select (%s) on %I.%I to %I',
			(select string_agg(quote_ident(name), ', ') from unnest(attnames) as name),
			schemaname, tablename, ${ROLE}::text) as statement
		from pg_publication_tables where pubname = ${PUBLICATION}`;
	for (const { statement } of grants) await sql.unsafe(statement);

	// Zero's functions become ditero_zero's, so a trigger that runs them as
	// whoever issues DDL, including an administrator, must not survive. Only a
	// superuser may own the old publication of every table in public.
	await dropSuperuserObjects(sql);
	await sql`create schema if not exists ${sql(shard)}`;
	const owned = await sql`
		select format('alter schema %I owner to %I', nspname, ${ROLE}::text) as statement
		from pg_namespace where nspname in ${sql(schemas)}
		union all
		select format('alter %s %I.%I owner to %I',
			case c.relkind when 'S' then 'sequence' else 'table' end,
			n.nspname, c.relname, ${ROLE}::text)
		from pg_class c join pg_namespace n on n.oid = c.relnamespace
		where n.nspname in ${sql(schemas)} and c.relkind in ('r', 'p', 'S')
		  and not exists (select 1 from pg_depend d
			where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i'))
		union all
		select format('alter routine %s owner to %I', p.oid::regprocedure, ${ROLE}::text)
		from pg_proc p join pg_namespace n on n.oid = p.pronamespace
		where n.nspname in ${sql(schemas)}
		union all
		select format('alter publication %I owner to %I', pubname, ${ROLE}::text)
		from pg_publication where pubname = ${`_${app}_metadata_${shardNum}`}`;
	for (const { statement } of owned) await sql.unsafe(statement);

	// The runtime role records lastMutationID in the shard inside each mutation.
	await sql`grant usage on schema ${sql(shard)} to ditero_runtime, ditero_migrator`;
	await sql`alter default privileges for role ${sql(ROLE)} in schema ${sql(shard)}
		grant select, insert, update, delete on tables to ditero_runtime, ditero_migrator`;
	await sql`alter default privileges for role ${sql(ROLE)} in schema ${sql(shard)}
		grant usage, select, update on sequences to ditero_runtime, ditero_migrator`;
	await checkScope(sql, schemas, databases);
}

const list = (rows) => rows.map((row) => row.name).join(", ");

// Refuses to derive grants from a publication that is not exactly what the last
// migration published. The digest is in the database rather than in this image,
// because this runs before a new release's migrations and after a rollback.
async function checkPublication(sql) {
	const [found] = await sql`
		select obj_description(p.oid, 'pg_publication') is not distinct from ${MANAGED} || (
			select encode(sha256(convert_to(string_agg(line, E'\\n' order by line collate "C"), 'UTF8')), 'hex')
			from (select format('%s.%s(%s)%s', schemaname, tablename,
					(select string_agg(name::text, ',' order by name::text collate "C") from unnest(attnames) as name),
					' where ' || rowfilter) as line
				from pg_publication_tables where pubname = p.pubname) published) as managed
		from pg_publication p where pubname = ${PUBLICATION}`;
	if (found && !found.managed)
		throw new Error(
			`the existing publication ${PUBLICATION} is not the one this release's migrations create, or its tables or columns were changed afterwards, so nothing was granted from it. Undo that change, or drop or rename a publication that is not Ditero's, then start again`,
		);
}

// A role this service did not create may hold more than Zero needs. Runs after
// the hand-over, inside the same transaction, so a refusal changes nothing.
async function checkScope(sql, schemas, databases) {
	const excess = await sql`
		with role as (select to_regrole(${ROLE})::oid as oid), published as (
			select format('%I.%I', schemaname, tablename)::regclass::oid as relid, name
			from pg_publication_tables, unnest(attnames) as name where pubname = ${PUBLICATION}
		)
		select o.type || ' ' || o.identity as name
		from role, pg_shdepend d, pg_identify_object(d.classid, d.objid, d.objsubid) o
		where d.refclassid = 'pg_authid'::regclass and d.refobjid = role.oid
		  and d.dbid in (0, (select oid from pg_database where datname = current_database()))
		  and d.deptype in ('o', 'a')
		  and not (d.classid = 'pg_database'::regclass and d.deptype = 'a')
		  and not (d.classid = 'pg_namespace'::regclass and d.deptype = 'a'
			and d.objid = 'public'::regnamespace)
		  and not coalesce(o.schema, case o.type when 'schema' then o.name end, '')
			= any(array(select quote_ident(name) from unnest(${schemas}::text[]) as name))
		  and not (o.type = 'publication' and o.name = quote_ident(${`_${app}_metadata_${shardNum}`}))
		  and not exists (select 1 from pg_default_acl a join pg_namespace n on n.oid = a.defaclnamespace
			where d.classid = 'pg_default_acl'::regclass and a.oid = d.objid
			  and n.nspname in ${sql(schemas)})
		  and not exists (select 1 from published p join pg_attribute a
			on a.attrelid = p.relid and a.attname = p.name
			where d.classid = 'pg_class'::regclass and d.deptype = 'a'
			  and d.objid = p.relid and d.objsubid = a.attnum)
		union
		select format('%s on table column %s.%I', x.privilege_type, a.attrelid::regclass, a.attname)
		from role, pg_attribute a, aclexplode(a.attacl) x
		where x.grantee = role.oid and x.privilege_type <> 'SELECT'
		union
		select format('%s on database %I', x.privilege_type, datname)
		from role, pg_database, aclexplode(datacl) x
		where x.grantee = role.oid
		  and not (datname in ${sql(databases)} and x.privilege_type in ('CONNECT', 'CREATE'))
		union
		select format('%s on schema public', x.privilege_type)
		from role, pg_namespace n, aclexplode(n.nspacl) x
		where n.nspname = 'public' and x.grantee = role.oid and x.privilege_type <> 'USAGE'
		order by 1`;
	if (excess.length)
		throw new Error(
			`the existing role ${ROLE} owns or can use more than Zero needs: ${list(excess)}. As the administrator, REVOKE those privileges or change the owner, then start again. A database for Zero's CVRs or change log must be set as ZERO_CVR_DB or ZERO_CHANGE_DB on this service too`,
		);
}

async function dropSuperuserObjects(sql) {
	await sql`drop event trigger if exists ${sql(`${app}_ddl_start_${shardNum}`)}`;
	await sql`drop event trigger if exists ${sql(`${app}_ddl_end_${shardNum}`)}`;
	await sql`drop publication if exists ${sql(`_${app}_public_${shardNum}`)}`;
}

async function prepareShard(sql) {
	const [published] = await sql`
		select 1 from pg_publication where pubname = ${PUBLICATION}`;
	if (!published)
		throw new Error(
			`publication ${PUBLICATION} is missing; run this release's app migrations before Zero`,
		);
	const filtered = await sql`
		select c.relname as name from pg_publication p
		join pg_publication_rel r on r.prpubid = p.oid
		join pg_class c on c.oid = r.prrelid
		where p.pubname = ${PUBLICATION} and row_security_active(c.oid)`;
	if (filtered.length)
		throw new Error(
			`Zero's login needs BYPASSRLS; row security would hide rows of ${filtered.map((row) => row.name).join(", ")}`,
		);
	const [{ initialized }] = await sql`
		select to_regclass(${`"${shard}"."shardConfig"`}) is not null as initialized`;
	if (!initialized) return;

	const wanted = [`_${app}_metadata_${shardNum}`, PUBLICATION];
	const [config] = await sql`
		select publications = ${wanted}::text[] as current, "ddlDetection" as detects
		from ${sql(shard)}."shardConfig"`;
	if (!config.current) {
		// Left alone, zero-cache would drop the whole shard schema here: every
		// client's lastMutationID, which queued edits need to be accepted, and the
		// app roles' grants. Changing the shard in place only resyncs the replica.
		await dropSuperuserObjects(sql);
		await sql`update ${sql(shard)}."shardConfig"
			set publications = ${wanted}, "ddlDetection" = false`;
		console.log(`ditero: Zero now replicates only ${PUBLICATION}; resyncing`);
		return;
	}
	if (config.detects) return;
	// Without event triggers zero-cache notices a migration only after it starts
	// streaming, and then exits to resync. Ask for that resync up front, on the
	// same differences zero-cache looks for.
	const [{ changed }] = await sql`
		with replica as (
			select "initialSchema"->'tables' as tables from ${sql(shard)}.replicas
			where "initialSchema" is not null order by rank desc limit 1
		), before as (
			select (t->>'oid')::oid, t->>'schema', t->>'name',
				array(select json_array_elements_text(
					case json_typeof(t->'primaryKey') when 'array' then t->'primaryKey' end)),
				c.key, (c.value->>'pos')::int, (c.value->>'typeOID')::oid,
				coalesce((c.value->>'notNull')::boolean, false)
			from replica, json_array_elements(tables) t, json_each(t->'columns') c
		), after as (
			select c.oid, p.schemaname::text, p.tablename::text,
				array(select k.attname::text from pg_constraint pk
					cross join unnest(pk.conkey) with ordinality as key(attnum, pos)
					join pg_attribute k on k.attrelid = c.oid and k.attnum = key.attnum
					where pk.conrelid = c.oid and pk.contype = 'p' and k.attname = any(p.attnames)
					order by key.pos),
				a.attname::text, a.attnum::int, a.atttypid, a.attnotnull
			from pg_publication_tables p
			join pg_namespace n on n.nspname = p.schemaname
			join pg_class c on c.relnamespace = n.oid and c.relname = p.tablename
			join pg_attribute a on a.attrelid = c.oid and a.attname = any(p.attnames)
			where p.pubname = any(${wanted}::text[])
			  and (current_setting('server_version_num')::int >= 160000 or a.attgenerated = '')
		)
		select exists (select 1 from replica) and (
			exists (table before except table after) or
			exists (table after except table before)) as changed`;
	return changed;
}

// The flag lives beside zero-cache's change log, which may be another database.
async function requestResync(sql) {
	const cdc = `"${shard}/cdc"."replicationConfig"`;
	const [{ here }] = await sql`select to_regclass(${cdc}) is not null as here`;
	if (!here) return;
	await sql.unsafe(`update ${cdc} set "resetRequired" = true`);
	console.log("ditero: synced tables changed; resyncing");
}

// The same TLS choice as zero-cache's own client, which defaults to "prefer".
function tls(url) {
	const { searchParams } = new URL(url);
	const mode =
		searchParams.get("ssl") ?? searchParams.get("sslmode") ?? "prefer";
	if (mode === "disable" || mode === "false") return false;
	return mode === "no-verify" ? { rejectUnauthorized: false } : mode;
}

async function transaction(url, run, connection = {}) {
	const sql = postgres(url, {
		max: 1,
		ssl: tls(url),
		connection,
		onnotice() {},
	});
	try {
		return await sql.begin(run);
	} finally {
		await sql.end();
	}
}

const modes = {
	role: () => transaction(env.DITERO_ADMIN_DB, provisionRole, PRIVATE_LOGGING),
	async prepare() {
		if (await transaction(env.ZERO_UPSTREAM_DB, prepareShard))
			await transaction(
				env.ZERO_CHANGE_DB || env.ZERO_UPSTREAM_DB,
				requestResync,
			);
	},
};
try {
	await modes[process.argv[2]]();
} catch (error) {
	console.error(
		`ditero: Zero database setup failed: ${error.message}. See docs/runbooks/database-roles.md`,
	);
	process.exitCode = 1;
}
