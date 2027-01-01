// Upgrading from 0098 owes a notice for each request that lost its own.
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import * as tables from "../../src/db/schema.ts";
import { retryGrantNotices } from "../../src/server/e2e/grants.ts";

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error("DATABASE_URL is required");
const suffix = randomBytes(6).toString("hex");
const database = `notice_upgrade_${suffix}`;
const ownerRole = `notice_owner_${suffix}`;
const runtimeRole = `notice_runtime_${suffix}`;
const password = randomBytes(24).toString("hex");
const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
const TAG = "0099_key_grant_notice";

function connect(username?: string): Pool {
	const url = new URL(databaseURL as string);
	url.pathname = `/${database}`;
	if (username) {
		url.username = username;
		url.password = password;
	}
	return new Pool({ connectionString: url.toString(), max: 1 });
}
const server = new Pool({ connectionString: databaseURL });
const admin = connect();
const owner = connect(ownerRole);
const runtime = connect(runtimeRole);

// Each requester has one request, named after what happened to it before the
// upgrade.
type Request = {
	name: string;
	state?: string;
	age?: string;
	outbox?: string;
	enrolled?: boolean;
	rotation?: boolean;
	owed: boolean;
};
const requests: Request[] = [
	{ name: "Lost", owed: true },
	{ name: "lost-enrolled", enrolled: true, owed: true },
	{ name: "lost-29-days", age: "29 days", owed: true },
	{ name: "told-queued", outbox: "queued", owed: false },
	{ name: "told-sent", outbox: "sent", owed: false },
	{ name: "told-failed", outbox: "failed", owed: false },
	{ name: "ready", state: "ready", owed: false },
	{ name: "failed", state: "failed", owed: false },
	{ name: "revoked", state: "revoked", owed: false },
	{ name: "older-than-the-outbox", age: "31 days", owed: false },
	{ name: "rotation-unenrolled", rotation: true, owed: false },
	{ name: "rotation-enrolled", rotation: true, enrolled: true, owed: true },
];
const expected = requests
	.filter((request) => request.owed)
	.map(({ name }) => ({ request_id: `kgr_${name}`, requester_id: name }))
	.sort((a, b) => (a.request_id < b.request_id ? -1 : 1));

beforeAll(async () => {
	for (const role of [ownerRole, runtimeRole])
		await server.query(
			`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
		);
	await server.query(`create database "${database}" owner "${ownerRole}"`);
	// The setup in docs/runbooks/database-roles.md. New tables get no other grant.
	await admin.query(`alter schema public owner to "${ownerRole}"`);
	await owner.query(`grant usage on schema public to "${runtimeRole}"`);
	await owner.query(
		`alter default privileges in schema public grant select, insert, update, delete on tables to "${runtimeRole}"`,
	);

	const journal = JSON.parse(
		readFileSync(join(migrations, "meta/_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const index = journal.entries.findIndex((entry) => entry.tag === TAG);
	expect(index).toBeGreaterThan(0);
	const baseline = mkdtempSync(join(tmpdir(), "ditero-notice-upgrade-"));
	try {
		mkdirSync(join(baseline, "meta"));
		const entries = journal.entries.slice(0, index);
		writeFileSync(
			join(baseline, "meta/_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const { tag } of entries)
			copyFileSync(
				join(migrations, `${tag}.sql`),
				join(baseline, `${tag}.sql`),
			);
		await migrate(drizzle(owner), { migrationsFolder: baseline });
	} finally {
		rmSync(baseline, { recursive: true, force: true });
	}

	await admin.query(
		`insert into "user" (id, name, email, email_verified) values ('holder', 'Holder', 'holder@upgrade.test', true)`,
	);
	await admin.query(
		"insert into workspace (id, name, owner_id, kind) values ('home', 'Home', 'holder', 'shared')",
	);
	await admin.query(
		"insert into membership (id, user_id, workspace_id, role) values ('m-holder', 'holder', 'home', 'owner')",
	);
	await admin.query(
		"insert into user_key (id, user_id, public_key, state) values ('uk-holder', 'holder', 'pk', 'ready')",
	);
	await admin.query(
		"insert into workspace_key (id, workspace_id, version, commitment, minted_by, created_at) values ('wk', 'home', 2, 'c', 'holder', now() - interval '5 days')",
	);
	await admin.query(
		`insert into membership_key (id, membership_id, user_id, workspace_id, key_version, enc, ciphertext, recipient_public_key, granted_by)
		values ('mk', 'm-holder', 'holder', 'home', 2, 'e', 'c', 'pk', 'holder')`,
	);
	await admin.query(
		"insert into notification_channel (id, user_id, kind, config, enabled) values ('ntfy', 'holder', 'ntfy', '{}', true)",
	);
	for (const request of requests) {
		const { name } = request;
		await admin.query(
			`insert into "user" (id, name, email, email_verified) values ($1, $1, $1 || '@upgrade.test', true)`,
			[name],
		);
		await admin.query(
			"insert into membership (id, user_id, workspace_id, role) values ('m-' || $1, $1, 'home', 'member')",
			[name],
		);
		if (request.enrolled)
			await admin.query(
				"insert into user_key (id, user_id, public_key, state) values ('uk-' || $1, $1, 'pk-' || $1, 'ready')",
				[name],
			);
		await admin.query(
			`insert into key_grant_request (id, membership_id, user_id, workspace_id, requested_version, state, requested_at)
			select 'kgr_' || $1, 'm-' || $1, $1, 'home', 2, $2::key_grant_state,
				case when $3 then k.created_at else now() - $4::interval end
			from workspace_key k where k.id = 'wk'`,
			[
				name,
				request.state ?? "key_pending",
				request.rotation ?? false,
				request.age ?? "1 day",
			],
		);
		if (request.outbox)
			await admin.query(
				`insert into notification_outbox (id, recipient_user_id, channel_kind, payload, idempotency_key, status)
				values ('o-' || $1, 'holder', 'ntfy', '{"kind":"key_grant","workspaceId":"home"}', 'key_grant:kgr_' || $1 || ':holder:ntfy', $2::outbox_status)`,
				[name, request.outbox],
			);
	}
}, 60_000);

afterAll(async () => {
	await Promise.all([admin.end(), owner.end(), runtime.end()]);
	await server.query(`drop database if exists "${database}"`);
	for (const role of [ownerRole, runtimeRole])
		await server.query(`drop role if exists "${role}"`);
	await server.end();
});

const owed = async () =>
	(
		await admin.query(
			'select request_id, requester_id from key_grant_notice order by request_id collate "C"',
		)
	).rows;

test("the upgrade owes a notice only for requests nobody was told about", async () => {
	// Row security hides every request from the migration role without a member.
	expect(
		(
			await owner.query(
				`select r.rolsuper, r.rolbypassrls, (select count(*)::int from key_grant_request) as visible
				from pg_roles r where r.rolname = current_user`,
			)
		).rows,
	).toEqual([{ rolsuper: false, rolbypassrls: false, visible: 0 }]);

	await migrate(drizzle(owner), { migrationsFolder: migrations });
	expect(await owed()).toEqual(expected);

	const backfill = readFileSync(join(migrations, `${TAG}.sql`), "utf8")
		.split("--> statement-breakpoint")
		.at(-1) as string;
	expect(backfill).toContain("INSERT INTO public.key_grant_notice");
	await owner.query("begin");
	await owner.query("select set_config('ditero.user_id', 'holder', true)");
	await owner.query(backfill);
	expect(
		(await owner.query("select current_setting('ditero.user_id') as id")).rows,
	).toEqual([{ id: "holder" }]);
	await owner.query("commit");
	expect(await owed()).toEqual(expected);
});

test("the runtime role announces each owed request once", async () => {
	expect(
		(
			await runtime.query(
				`select privilege, has_table_privilege('key_grant_notice', privilege) as granted
				from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) privilege`,
			)
		).rows.filter((row) => !row.granted),
	).toEqual([]);
	const db = drizzle(runtime, { schema: tables });
	expect(await retryGrantNotices(db)).toBe(expected.length);
	expect(await retryGrantNotices(db)).toBe(0);
	expect(await owed()).toEqual([]);
	expect(
		(
			await admin.query(
				`select idempotency_key as key from notification_outbox
				order by idempotency_key collate "C"`,
			)
		).rows,
	).toEqual(
		requests
			.filter((request) => request.owed || request.outbox)
			.map(({ name }) => ({ key: `key_grant:kgr_${name}:holder:ntfy` }))
			.sort((a, b) => (a.key < b.key ? -1 : 1)),
	);
});
