import { randomBytes, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { defineMutator, defineMutators } from "@rocicorp/zero";
import { makeSignature } from "better-auth/crypto";
import { Pool } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
	vi,
} from "vitest";
import {
	deriveTextKey,
	openText,
	sealText,
} from "../../src/domain/e2e/text.ts";
import { E2E_ACCOUNT_HEADER } from "../../src/domain/e2e/wire.ts";
import { MutatorError } from "../../src/domain/mutator-error.ts";
import { PRIVATE_ID_PREFIX } from "../../src/domain/private-id.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import {
	privateRefusedEditListSchema,
	REFUSED_EDIT_LIMITS,
	refusedEditListSchema,
} from "../../src/domain/refused-edit.ts";

const fixture = vi.hoisted(() => ({
	open: true,
	accept: false,
	retries: 0,
	calls: 0,
}));
vi.mock("../../src/config/private-workspaces.ts", async (original) => {
	const actual =
		await original<typeof import("../../src/config/private-workspaces.ts")>();
	return {
		...actual,
		privateWorkspacePolicy: () =>
			actual.privateWorkspacePolicy(process.env, fixture.open),
	};
});
vi.mock("../../src/server/ctx.ts", async (original) => ({
	...(await original<typeof import("../../src/server/ctx.ts")>()),
	ctxFromAuthHeader: async (header: string | null) => {
		const [kind, id] = header?.split(" ") ?? [];
		return id && (kind === "browser" || kind === "native")
			? { id, kind }
			: undefined;
	},
}));
vi.mock("../../src/server/private-calls.ts", async (original) => ({
	...(await original<typeof import("../../src/server/private-calls.ts")>()),
	PRIVATE_MUTATORS: new Set([
		"privateList.create",
		"privateList.update",
		"privateTask.create",
		"privateTask.update",
	]),
}));
vi.mock("../../src/zero/mutators.ts", async (original) => {
	const actual = await original<typeof import("../../src/zero/mutators.ts")>();
	const fakePrivateWrite = () =>
		defineMutator(async () => {
			fixture.calls++;
			if (fixture.retries > 0) {
				fixture.retries--;
				throw Object.assign(new Error("test serialization failure"), {
					code: "40001",
				});
			}
			if (!fixture.accept) throw new MutatorError("denied", "access denied");
		});
	return {
		...actual,
		mutators: defineMutators(actual.mutators, {
			privateList: { create: fakePrivateWrite(), update: fakePrivateWrite() },
			privateTask: { create: fakePrivateWrite(), update: fakePrivateWrite() },
		}),
	};
});

const databaseURL = process.env.DATABASE_URL;
if (
	!databaseURL ||
	process.env.NODE_ENV !== "test" ||
	new URL(databaseURL).pathname !== "/ditero_e2e"
)
	throw new Error("Explicit integration database required");
const admin = new Pool({ connectionString: databaseURL });
const role = `private_refusals_${randomBytes(8).toString("hex")}`;
const password = randomBytes(32).toString("hex");
const origin = new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3000")
	.origin;
const previousE2E = process.env.DITERO_E2E_ENABLED;
const previousAuthURL = process.env.BETTER_AUTH_URL;
const users: string[] = [];
const path = "/api/refused-edits";
const privatePath = `${path}?private=1`;
const legacyDismiss = `${path}/dismiss`;
const privateDismiss = `${path}/private/dismiss`;
let app: typeof import("../../src/server/index.ts").app;
let auth: typeof import("../../src/auth/auth.ts").auth;
let createSession: typeof import("../../src/auth/auth.ts").createNativeExchangeSession;
let runtime: Pool;

beforeAll(async () => {
	await admin.query(`
		create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
		create schema "${role}";
		create table "${role}".clients ("clientGroupID" text, "clientID" text, "lastMutationID" bigint, primary key ("clientGroupID", "clientID"));
		create table "${role}".mutations ("clientGroupID" text, "clientID" text, "mutationID" bigint, result json, primary key ("clientGroupID", "clientID", "mutationID"));
		grant usage on schema public, "${role}" to "${role}";
		grant select, insert, update, delete on all tables in schema public, "${role}" to "${role}";
		grant execute on function public.prune_refused_edits() to "${role}";
	`);
	const url = new URL(databaseURL);
	url.username = role;
	url.password = password;
	process.env.DATABASE_URL = url.toString();
	process.env.BETTER_AUTH_URL = origin;
	process.env.DITERO_E2E_ENABLED = "true";
	({ auth, createNativeExchangeSession: createSession } = await import(
		"../../src/auth/auth.ts"
	));
	({ app } = await import("../../src/server/index.ts"));
	({ pool: runtime } = await import("../../src/db/client.ts"));
	expect(
		(
			await runtime.query(
				"select row_security_active('refused_edit') as rls, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
			)
		).rows,
	).toEqual([{ rls: true, rolsuper: false, rolbypassrls: false }]);
});

beforeEach(() => {
	Object.assign(fixture, { open: true, accept: false, retries: 0, calls: 0 });
});
afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
	process.env.DATABASE_URL = databaseURL;
	if (previousAuthURL === undefined) delete process.env.BETTER_AUTH_URL;
	else process.env.BETTER_AUTH_URL = previousAuthURL;
	if (previousE2E === undefined) delete process.env.DITERO_E2E_ENABLED;
	else process.env.DITERO_E2E_ENABLED = previousE2E;
	await runtime?.end();
	try {
		await admin.query('delete from "user" where id = any($1)', [users]);
		await admin.query(`drop schema "${role}" cascade`);
		await admin.query(`drop owned by "${role}"`);
		await admin.query(`drop role "${role}"`);
	} finally {
		await admin.end();
	}
});

async function actor() {
	const userId = randomUUID();
	users.push(userId);
	await admin.query(
		"insert into \"user\" (id, name, email) values ($1, $1, $1 || '@example.test')",
		[userId],
	);
	const session = await createSession(userId);
	const context = await auth.$context;
	const signature = await makeSignature(session.token, context.secret);
	const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
	return { userId, sessionId: session.id, token: session.token, cookie };
}

type Actor = Awaited<ReturnType<typeof actor>>;
type Edit = { name: string; args: unknown[] };
function pushBody(edits: Edit[]) {
	const clientID = randomUUID();
	return {
		clientID,
		clientGroupID: `group-${clientID}`,
		pushVersion: 1,
		timestamp: Date.now(),
		requestID: randomUUID(),
		mutations: edits.map((edit, index) => ({
			...edit,
			type: "custom",
			id: index + 1,
			clientID,
			timestamp: Date.now(),
		})),
	};
}

async function push(
	who: Actor,
	body: ReturnType<typeof pushBody>,
	kind = "browser",
) {
	const response = await app.handle(
		new Request(`${origin}/api/zero/mutate?schema=${role}&appID=ditero`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `${kind} ${who.userId}`,
			},
			body: JSON.stringify(body),
		}),
	);
	expect(response.status).toBe(200);
	const result = (await response.json()) as {
		kind: string;
		mutations: { result: { error?: string; message?: string } }[];
	};
	expect(result.kind).toBe("MutateResponse");
	return result.mutations.map(({ result }) => result);
}

function call(
	who: Actor,
	url: string,
	init: { id?: string; headers?: Record<string, string | null> } = {},
) {
	const headers = new Headers({
		cookie: who.cookie,
		[E2E_ACCOUNT_HEADER]: who.userId,
	});
	if (init.id !== undefined) {
		headers.set("origin", origin);
		headers.set("content-type", "application/json");
	}
	for (const [name, value] of Object.entries(init.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	return app.handle(
		new Request(`${origin}${url}`, {
			method: init.id === undefined ? "GET" : "POST",
			headers,
			body: init.id === undefined ? undefined : JSON.stringify({ id: init.id }),
		}),
	);
}

async function list(who: Actor) {
	const response = await call(who, privatePath);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return privateRefusedEditListSchema.parse(await response.json());
}

const stored = async (who: Actor) =>
	(
		await admin.query<{
			id: string;
			mutator: string;
			args: unknown;
			args_bytes: number;
			reason: string;
		}>(
			"select id, mutator, args, args_bytes, reason from refused_edit where user_id = $1 order by created_at, mutation_id, id",
			[who.userId],
		)
	).rows;

async function content(plaintext = "Draft") {
	const scope = {
		workspaceId: newPrivateId(),
		id: newPrivateId(),
		keyVersion: 2,
	};
	const key = await deriveTextKey(
		randomBytes(32),
		scope.workspaceId,
		scope.keyVersion,
	);
	const [listTitle, title, notes, quantity, unit, category] = await Promise.all(
		[
			sealText(plaintext, key, "list.title", scope.id),
			sealText(plaintext, key, "task.title", scope.id),
			sealText(plaintext, key, "task.notes", scope.id),
			sealText(plaintext, key, "task.quantity", scope.id),
			sealText(plaintext, key, "task.unit", scope.id),
			sealText(plaintext, key, "task.category", scope.id),
		],
	);
	return {
		scope,
		key,
		listTitle,
		title,
		notes,
		quantity,
		unit,
		category,
		listFields: { "list.title": listTitle },
		taskFields: {
			"task.title": title,
			"task.notes": notes,
			"task.quantity": quantity,
			"task.unit": unit,
			"task.category": category,
		},
	};
}

const update = (item: Awaited<ReturnType<typeof content>>) =>
	({
		name: "privateTask.update",
		args: [{ ...item.scope, actedAt: Date.now(), title: item.title }],
	}) satisfies Edit;

test("accepts a private edit after a transient fault without keeping a refusal", async () => {
	const who = await actor();
	const body = pushBody([update(await content())]);
	fixture.retries = 1;
	fixture.accept = true;
	expect(await push(who, body)).toEqual([{}]);
	expect(fixture.calls).toBe(2);
	expect(
		(
			await admin.query(
				`select "lastMutationID" from "${role}".clients where "clientID" = $1`,
				[body.clientID],
			)
		).rows,
	).toEqual([{ lastMutationID: "1" }]);
	expect(await stored(who)).toEqual([]);
	expect((await list(who)).edits).toEqual([]);
});

test("keeps only the sealed fields of the four text edits, once per mutation", async () => {
	const who = await actor();
	const marker = `cny-${randomBytes(6).toString("hex")}`;
	const {
		scope,
		key,
		listTitle,
		title,
		notes,
		quantity,
		unit,
		category,
		listFields,
		taskFields,
	} = await content(marker);
	const body = pushBody([
		{
			name: "privateList.create",
			args: [{ ...scope, title: listTitle, kind: "shopping", sortKey: "a0" }],
		},
		{
			name: "privateList.update",
			args: [{ ...scope, title: listTitle, completedDisplay: "hide" }],
		},
		{
			name: "privateTask.create",
			args: [
				{
					...scope,
					actedAt: Date.now(),
					listId: newPrivateId(),
					parentId: newPrivateId(),
					title,
					notes,
					quantity,
					unit,
					category,
					sortKey: "a0",
					priority: 2,
				},
			],
		},
		{
			name: "privateTask.update",
			args: [
				{
					...scope,
					actedAt: Date.now(),
					notes,
					unit: null,
					dueAt: 0,
					rrule: "FREQ=DAILY;INTERVAL=1",
				},
			],
		},
	]);
	const errors = await push(who, body);
	expect(errors).toEqual(
		body.mutations.map(() =>
			expect.objectContaining({
				error: "app",
				message: "access denied [code:denied]",
			}),
		),
	);
	expect(fixture.calls).toBe(4);
	const rows = await stored(who);
	const expected = [
		listFields,
		listFields,
		taskFields,
		{ "task.notes": notes },
	].map((fields) => ({ ...scope, fields }));
	expect(
		rows.map(({ mutator, args, reason, args_bytes }) => ({
			mutator,
			args,
			reason,
			args_bytes,
		})),
	).toEqual(
		expected.map((args, index) => ({
			mutator: body.mutations[index].name,
			args,
			reason: "denied",
			args_bytes: Buffer.byteLength(JSON.stringify(args)),
		})),
	);
	const listed = await list(who);
	expect(listed.owner).toBe(who.userId);
	expect(listed.edits.map((edit) => edit.recovery).reverse()).toEqual(expected);
	await expect(openText(notes, key, "task.notes", scope.id)).resolves.toBe(
		marker,
	);
	expect(JSON.stringify([rows, errors, listed])).not.toContain(marker);

	expect((await push(who, body)).map(({ error }) => error)).toEqual(
		Array(4).fill("alreadyProcessed"),
	);
	// Force the same edits through final recording, independent of Zero's dedupe.
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	for (const table of ["clients", "mutations"]) {
		await admin.query(`delete from "${role}".${table} where "clientID" = $1`, [
			body.clientID,
		]);
	}
	expect((await push(who, body)).map(({ error }) => error)).toEqual(
		Array(4).fill("app"),
	);
	expect(fixture.calls).toBe(8);
	expect(await stored(who)).toEqual(rows);
	expect(log).not.toHaveBeenCalled();
});

test("drops plaintext from malformed, unknown, and unauthorized private refusals", async () => {
	const [who, control] = [await actor(), await actor()];
	const marker = `cny-${randomBytes(6).toString("hex")}`;
	const item = await content(marker);
	const [valid] = update(item).args;
	const malformed = pushBody([
		...["title", "notes", "quantity", "unit", "category"].flatMap((column) => [
			{
				name: "privateTask.create",
				args: [
					{ ...valid, listId: newPrivateId(), sortKey: "a0", [column]: marker },
				],
			},
			{ name: "privateTask.update", args: [{ ...valid, [column]: marker }] },
		]),
		{
			name: "privateList.create",
			args: [{ ...item.scope, title: marker, kind: "tasks", sortKey: "a0" }],
		},
		{ name: "privateList.update", args: [{ ...item.scope, title: marker }] },
		{
			name: "privateTask.create",
			args: [
				{
					...valid,
					listId: newPrivateId(),
					parentId: [{ id: marker }],
					sortKey: "a0",
				},
			],
		},
		{ name: "privateTask.update", args: [valid, { notes: marker }] },
		{ name: "privateTask.update", args: [{ ...valid, plaintext: marker }] },
		{
			name: "privateTask.update",
			args: [{ ...valid, notes: `dtxt1.2.${marker}` }],
		},
		{
			name: `privateTask.${marker}`,
			args: [{ id: "ordinary", notes: marker }],
		},
		{ name: "privateTask|update", args: [{ ...valid, notes: marker }] },
		{
			name: "task.update",
			args: [
				{ id: [{ taskId: `${PRIVATE_ID_PREFIX}${marker}` }], title: marker },
			],
		},
		{
			name: `task.annotate-${marker}`,
			args: [
				{ target: { [`${PRIVATE_ID_PREFIX}${marker}`]: true }, notes: marker },
			],
		},
		{
			name: "privateTask.update",
			args: [{ ...item.scope, actedAt: Date.now(), notes: null }],
		},
	]);
	const logs: unknown[] = [];
	for (const level of ["error", "warn", "info", "log", "debug"] as const) {
		vi.spyOn(console, level).mockImplementation((...args) => {
			logs.push(args);
		});
	}
	const response = await push(who, malformed);
	expect(response.map(({ error }) => error)).toEqual(
		Array(malformed.mutations.length).fill("app"),
	);
	const mixed = pushBody([
		{ name: "userPref.set", args: [{ keymapProfile: "vim" }] },
		update(item),
		{ name: "userPref.set", args: [{ timezone: "Europe/Paris" }] },
	]);
	const native = await push(who, mixed, "native");
	expect(native).toEqual([{}, expect.objectContaining({ error: "app" }), {}]);
	expect(
		(
			await admin.query(
				"select keymap_profile, timezone from user_pref where id = $1",
				[who.userId],
			)
		).rows,
	).toEqual([{ keymap_profile: "vim", timezone: "Europe/Paris" }]);
	expect(
		(
			await admin.query(
				`select "lastMutationID" from "${role}".clients where "clientID" = $1`,
				[mixed.clientID],
			)
		).rows,
	).toEqual([{ lastMutationID: "3" }]);
	const rows = await stored(who);
	const privateResult = await list(who);
	const legacyResult = await (await call(who, path)).json();
	expect(rows).toEqual([]);
	expect(privateResult.edits).toEqual([]);
	expect(refusedEditListSchema.parse(legacyResult).edits).toEqual([]);

	// The same probe observes stored text, returned text and logged errors of a
	// standard refusal when there is no private name or reference.
	const scan = (value: unknown) =>
		inspect(value, {
			depth: null,
			maxArrayLength: null,
			maxStringLength: null,
		});
	const reported = await admin.query(
		`select result from "${role}".mutations where "clientID" = $1`,
		[malformed.clientID],
	);
	expect(reported.rowCount).toBe(malformed.mutations.length);
	expect(
		scan([
			rows,
			response,
			native,
			reported.rows,
			legacyResult,
			privateResult,
			logs,
		]),
	).not.toContain(marker);
	const positive = await push(
		control,
		pushBody([{ name: `task.annotate-${marker}`, args: [{ notes: marker }] }]),
	);
	expect(scan(positive)).toContain(marker);
	expect(scan(await stored(control))).toContain(marker);
	expect(scan(await (await call(control, path)).json())).toContain(marker);
	expect(scan(logs)).toContain(marker);

	expect((await push(who, pushBody([update(item)])))[0].error).toBe("app");
	expect((await list(who)).edits[0].recovery?.fields["task.title"]).toBe(
		item.title,
	);
});

test("isolates the private variant, validator, ETags, and explicit dismissal", async () => {
	const [who, other] = [await actor(), await actor()];
	const item = await content();
	const title = `${PRIVATE_ID_PREFIX} is part of this ordinary title`;
	const initial = await call(who, path);
	const initialPrivate = await call(who, privatePath, {
		headers: { "if-none-match": initial.headers.get("etag") },
	});
	expect(initialPrivate.status).toBe(200);
	expect(initialPrivate.headers.get("etag")).not.toBe(
		initial.headers.get("etag"),
	);
	await push(who, pushBody([update(item)]));
	expect(
		(
			await call(who, path, {
				headers: { "if-none-match": initial.headers.get("etag") },
			})
		).status,
	).toBe(304);
	const onlyPrivate = await call(who, privatePath);
	await push(
		who,
		pushBody([{ name: "task.update", args: [{ id: "missing", title }] }]),
	);
	const [sealed, ordinary] = await stored(who);
	const legacy = await call(who, path, {
		headers: { [E2E_ACCOUNT_HEADER]: null },
	});
	expect(refusedEditListSchema.parse(await legacy.json())).toEqual({
		owner: who.userId,
		edits: [
			expect.objectContaining({
				id: ordinary.id,
				fields: [{ field: "title", text: title }],
			}),
		],
	});
	const variant = await call(who, privatePath);
	const etag = variant.headers.get("etag");
	expect(etag).toBeTruthy();
	expect(etag).toBe(onlyPrivate.headers.get("etag"));
	expect(
		privateRefusedEditListSchema.parse(await variant.json()).edits,
	).toEqual([
		expect.objectContaining({
			id: sealed.id,
			recovery: { ...item.scope, fields: { "task.title": item.title } },
		}),
	]);
	const cached = await call(who, privatePath, {
		headers: { "if-none-match": etag },
	});
	expect(cached.status).toBe(304);
	expect(cached.headers.get("cache-control")).toBe("no-store");
	expect(await cached.text()).toBe("");
	expect(
		(await call(who, path, { headers: { "if-none-match": etag } })).status,
	).toBe(200);
	expect((await list(other)).edits).toEqual([]);

	for (const [person, url, id] of [
		[who, legacyDismiss, sealed.id],
		[who, privateDismiss, ordinary.id],
		[other, privateDismiss, sealed.id],
	] as const) {
		expect(await (await call(person, url, { id })).json()).toEqual({
			dismissed: false,
		});
	}
	expect((await stored(who)).map(({ id }) => id)).toEqual([
		sealed.id,
		ordinary.id,
	]);
	expect(
		await (await call(who, privateDismiss, { id: sealed.id })).json(),
	).toEqual({ dismissed: true });
	expect(
		await (await call(who, privateDismiss, { id: sealed.id })).json(),
	).toEqual({ dismissed: false });
	const changed = await call(who, privatePath, {
		headers: { "if-none-match": etag },
	});
	expect(changed.status).toBe(200);
	expect(
		privateRefusedEditListSchema.parse(await changed.json()).edits,
	).toEqual([]);
	expect(
		await (await call(who, legacyDismiss, { id: ordinary.id })).json(),
	).toEqual({ dismissed: true });

	// Even an invalid payload already on disk must not cross either list API.
	const marker = `cny-${randomUUID()}`;
	await admin.query(
		`insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args, args_bytes, reason)
		 values ($1, $2, 'seed', 1, 'privateTask.update', $3::json, 0, 'denied')`,
		[
			sealed.id,
			who.userId,
			JSON.stringify({ ...item.scope, fields: { "task.title": marker } }),
		],
	);
	const corrupt = await call(who, privatePath);
	expect(corrupt.status).toBe(200);
	expect(await corrupt.json()).toEqual({
		owner: who.userId,
		edits: [
			expect.objectContaining({
				id: sealed.id,
				recovery: null,
				reason: "denied",
			}),
		],
	});
	for (const url of [path, privatePath]) {
		expect(await (await call(who, url)).text()).not.toContain(marker);
	}
});

test("requires browser authority and a matching account header, and hides the closed variant", async () => {
	const [who, native] = [await actor(), await actor()];
	const body = pushBody([update(await content())]);
	await push(who, body);
	const [{ id }] = await stored(who);
	// A live cookie session can also be linked to a native device.
	const device = randomUUID();
	await admin.query(
		"insert into user_device (id, user_id, label) values ($1, $2, 'Native test')",
		[device, native.userId],
	);
	await admin.query(
		"insert into native_session_link (session_id, user_id, device_id) values ($1, $2, $3)",
		[native.sessionId, native.userId, device],
	);
	expect(
		await auth.api.getSession({
			headers: new Headers({ cookie: native.cookie }),
		}),
	).toMatchObject({ session: { id: native.sessionId } });

	for (const [url, options] of [
		[privatePath, {}],
		[privateDismiss, { id }],
	] as const) {
		for (const [headers, status] of [
			[{ cookie: null }, 401],
			[{ authorization: `Bearer ${native.token}` }, 401],
			[{ cookie: native.cookie, [E2E_ACCOUNT_HEADER]: native.userId }, 401],
			[{ [E2E_ACCOUNT_HEADER]: null }, 403],
			[{ [E2E_ACCOUNT_HEADER]: native.userId }, 403],
			[{ origin: "https://elsewhere.example" }, 403],
		] as const) {
			const response = await call(who, url, { ...options, headers });
			expect(response.status).toBe(status);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("etag")).toBeNull();
		}
	}
	expect((await list(who)).edits.map((edit) => edit.id)).toEqual([id]);
	fixture.open = false;
	const hidden = await call(who, privatePath);
	const unsupported = await call(who, `${path}?unsupported=1`);
	expect([hidden.status, await hidden.text()]).toEqual([
		unsupported.status,
		await unsupported.text(),
	]);
	expect((await call(who, privateDismiss, { id })).status).toBe(404);
	expect((await push(who, pushBody([update(await content())])))[0].error).toBe(
		"app",
	);
	expect((await stored(who)).map((row) => row.id)).toEqual([id]);
});

test("shares text count, byte and total caps, and frees expired capacity", async () => {
	const who = await actor();
	const item = await content();
	const fill = (count: number, args: string | null) =>
		admin.query(
			`insert into refused_edit (id, user_id, client_id, mutation_id, mutator, args, args_bytes, reason)
			 select gen_random_uuid()::text, $1, 'fill', n, 'task.update', $3::json, $4, 'denied'
			 from generate_series(1, $2::int) n`,
			[who.userId, count, args, args === null ? 0 : Buffer.byteLength(args)],
		);
	const clear = () =>
		admin.query("delete from refused_edit where user_id = $1", [who.userId]);
	const refuse = async () => {
		expect((await push(who, pushBody([update(item)])))[0].error).toBe("app");
		return (await stored(who)).filter(
			({ mutator }) => mutator === "privateTask.update",
		);
	};

	await fill(REFUSED_EDIT_LIMITS.rows - 1, '{"title":"Ordinary"}');
	const [kept] = await refuse();
	expect(kept.args).toEqual({
		...item.scope,
		fields: { "task.title": item.title },
	});
	expect(await refuse()).toEqual([
		kept,
		expect.objectContaining({ args: null, args_bytes: 0, reason: "denied" }),
	]);
	expect((await list(who)).edits.map(({ recovery }) => recovery)).toEqual([
		null,
		kept.args,
	]);

	await clear();
	const max = JSON.stringify({
		notes: "x".repeat(REFUSED_EDIT_LIMITS.rowBytes - '{"notes":""}'.length),
	});
	await fill(REFUSED_EDIT_LIMITS.userBytes / REFUSED_EDIT_LIMITS.rowBytes, max);
	expect(await refuse()).toEqual([
		expect.objectContaining({ args: null, args_bytes: 0, reason: "denied" }),
	]);

	await clear();
	const [expired] = await refuse();
	await fill(REFUSED_EDIT_LIMITS.totalRows - 1, null);
	expect(await refuse()).toEqual([expired]);
	await admin.query(
		"update refused_edit set created_at = now() - interval '30 days 1 second' where user_id = $1",
		[who.userId],
	);
	expect((await list(who)).edits).toEqual([]);
	expect(
		await (await call(who, privateDismiss, { id: expired.id })).json(),
	).toEqual({ dismissed: false });
	const afterExpiry = await refuse();
	expect(afterExpiry).toEqual([
		expired,
		expect.objectContaining({ args: kept.args }),
	]);
	expect((await list(who)).edits).toEqual([
		expect.objectContaining({ recovery: kept.args }),
	]);
	const client = await runtime.connect();
	try {
		const { sweepRefusedEdits } = await import(
			"../../src/server/refused-edits.ts"
		);
		expect(await sweepRefusedEdits(client)).toBeGreaterThanOrEqual(
			REFUSED_EDIT_LIMITS.totalRows,
		);
	} finally {
		client.release();
	}
	expect(await stored(who)).toEqual([afterExpiry[1]]);
});
