import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { serialize } from "node:v8";
import {
	createSchema,
	defineMutator,
	defineMutators,
	string,
	table,
	Zero,
} from "@rocicorp/zero";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SEALED_TEXT_PREFIX } from "../../domain/e2e/text.ts";
import { encodeBytes } from "../../domain/e2e/wire.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import {
	earlierEditRecoveryJson,
	readRecoveryGroups,
} from "./earlier-edit-recovery.ts";
import {
	readEarlierUnsyncedEdits,
	scanEarlierUnsyncedEdits,
} from "./earlier-edits.ts";

const SEALED = `${SEALED_TEXT_PREFIX}1.${encodeBytes(new Uint8Array(92))}`;

const original = createSchema({
	tables: [table("item").columns({ id: string() }).primaryKey("id")],
});
const updated = createSchema({
	tables: [
		table("item")
			.columns({ id: string(), extra: string().optional() })
			.primaryKey("id"),
	],
});
const thirdSchema = createSchema({
	tables: [
		table("item")
			.columns({
				id: string(),
				extra: string().optional(),
				other: string().optional(),
			})
			.primaryKey("id"),
	],
});
const mutators = defineMutators({
	task: {
		create: defineMutator(async ({ tx, args }) => {
			const { id } = args as unknown as { id: string };
			// @ts-expect-error This fixture schema differs from the app's DefaultTypes.
			await tx.mutate.item.insert({ id });
		}),
		complete: defineMutator(async () => {}),
	},
	future: { publish: defineMutator(async () => {}) },
	privateList: { create: defineMutator(async () => {}) },
	privateTask: {
		update: defineMutator(async () => {}),
		delete: defineMutator(async () => {}),
	},
	template: {
		save: defineMutator(async () => {}),
		instantiateContent: defineMutator(async () => {}),
	},
});

type Client = {
	idbName: string;
	clientID: string;
	clientGroupID: Promise<string>;
	mutate(request: unknown): { client: Promise<unknown> };
	pendingMutations(): Promise<number>;
	close(): Promise<void>;
};
const clients = new Set<Client>();

beforeEach(() => {
	const items = new Map<string, string>();
	vi.stubGlobal("sessionStorage", {
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => items.set(key, value),
		removeItem: (key: string) => items.delete(key),
	});
});
afterEach(async () => {
	await Promise.all([...clients].map((client) => client.close()));
	clients.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function open(
	userID: string,
	schema: typeof original | typeof updated | typeof thirdSchema = original,
	storageKey = "server-a",
) {
	const client = new Zero({
		userID,
		storageKey,
		cacheURL: null,
		schema,
		mutators,
		logSink: { log: () => {} },
	} as never) as unknown as Client;
	clients.add(client);
	return client;
}

function mutate(
	client: Client,
	mutator: (args: never) => unknown,
	args: Record<string, unknown>,
) {
	return client.mutate(mutator(args as never)).client;
}

function add(
	client: Client,
	title: string,
	extra: Record<string, unknown> = {},
) {
	return mutate(client, mutators.task.create, {
		id: randomUUID(),
		title,
		...extra,
	});
}

async function close(client: Client) {
	await client.close();
	clients.delete(client);
}

async function storedEdit(user: string, title: string, storageKey?: string) {
	const client = open(user, original, storageKey);
	await add(client, title);
	await close(client);
	return client;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function onChunks<T>(
	name: string,
	mode: IDBTransactionMode,
	work: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
	const db = await done(indexedDB.open(name));
	try {
		return await work(db.transaction("chunks", mode).objectStore("chunks"));
	} finally {
		db.close();
	}
}

type Group = {
	headHash: string;
	mutationIDs: Record<string, number>;
	lastServerAckdMutationIDs: Record<string, number>;
	disabled: boolean;
};

async function groupsOf(store: IDBObjectStore) {
	const key = `c/${await done(store.get("h/client-groups"))}/d`;
	const groups = (await done(store.get(key))) as Record<string, Group>;
	return { key, groups };
}

const bytes = (name: string) =>
	onChunks(name, "readonly", async (s) =>
		serialize([await done(s.getAllKeys()), await done(s.getAll())]),
	);

const task = (title: string) => ({
	mutator: "task.create",
	fields: [{ field: "title", text: title }],
});

it("reads the previous real Zero schema in chain order after the acknowledged prefix, with per-client IDs and no writes", async () => {
	const user = randomUUID();
	const first = open(user);
	await add(first, "Acknowledged");
	await add(first, "First client's second edit");
	const second = open(user);
	await second.pendingMutations();
	expect(second.clientID).not.toBe(first.clientID);
	const groupId = await first.clientGroupID;
	expect(await second.clientGroupID).toBe(groupId);
	await add(second, "Second client's first edit");
	await add(second, "Second client's second edit");
	await close(first);
	await close(second);

	await onChunks(first.idbName, "readwrite", async (s) => {
		const { key, groups } = await groupsOf(s);
		expect(groups[groupId].mutationIDs).toEqual({
			[first.clientID]: 2,
			[second.clientID]: 2,
		});
		groups[groupId].lastServerAckdMutationIDs[first.clientID] = 1;
		await done(s.put(groups, key));
	});
	const current = open(user, updated);
	expect(await current.pendingMutations()).toBe(0);
	expect(current.idbName).not.toBe(first.idbName);
	await add(current, "Current client still sends this edit");
	await close(current);

	const names = ["replicache-dbs-v0", first.idbName, current.idbName];
	const before = await Promise.all(names.map(bytes));
	const versions = await indexedDB.databases();
	const transactions = vi.spyOn(IDBDatabase.prototype, "transaction");
	const result = await readEarlierUnsyncedEdits(current.idbName);
	const calls = [...transactions.mock.calls];
	transactions.mockRestore();
	expect(await indexedDB.databases()).toEqual(versions);
	expect(await Promise.all(names.map(bytes))).toEqual(before);
	expect(calls).toEqual(names.map(() => ["chunks", "readonly"]));
	expect(result).toEqual({
		edits: [
			task("First client's second edit"),
			task("Second client's first edit"),
			task("Second client's second edit"),
		],
		incomplete: false,
	});
});

it("includes disabled groups in the current database, and readable damaged copies", async () => {
	const user = randomUUID();
	const damaged = await storedEdit(user, "Text from a damaged database");
	await onChunks("replicache-dbs-v0", "readwrite", async (s) => {
		const entries = await done(s.get("dbs"));
		entries[damaged.idbName].corruptAt = Date.now();
		await done(s.put(entries, "dbs"));
	});
	await onChunks(damaged.idbName, "readwrite", async (s) => {
		await done(s.put(-1, `c/${await done(s.get("h/clients"))}/r`));
	});

	const disabled = open(user, updated);
	await add(disabled, "Text from a disabled client group");
	const disabledGroup = await disabled.clientGroupID;
	await close(disabled);
	await onChunks(disabled.idbName, "readwrite", async (s) => {
		const { key, groups } = await groupsOf(s);
		groups[disabledGroup].disabled = true;
		await done(s.put(groups, key));
	});
	const current = open(user, updated);
	await add(current, "Active client group");
	expect(await current.clientGroupID).not.toBe(disabledGroup);
	await close(current);

	const result = await readEarlierUnsyncedEdits(current.idbName);
	expect(result.incomplete).toBe(false);
	expect(result.edits).toHaveLength(2);
	expect(result.edits).toEqual(
		expect.arrayContaining([
			task("Text from a damaged database"),
			task("Text from a disabled client group"),
		]),
	);
	expect(
		(await readEarlierUnsyncedEdits(current.idbName, { inMemory: true })).edits,
	).toContainEqual(task("Active client group"));
});

it("keeps the other client's edits when one client's counter is invalid", async () => {
	const user = randomUUID();
	const first = open(user);
	await add(first, "First client's edit");
	const second = open(user);
	await second.pendingMutations();
	const groupId = await first.clientGroupID;
	expect(await second.clientGroupID).toBe(groupId);
	await add(second, "Second client's edit");
	await close(first);
	await close(second);

	await onChunks(first.idbName, "readwrite", async (s) => {
		const { key, groups } = await groupsOf(s);
		groups[groupId].lastServerAckdMutationIDs[second.clientID] = -1;
		await done(s.put(groups, key));
	});

	expect(
		await readEarlierUnsyncedEdits(first.idbName, { inMemory: true }),
	).toEqual({ edits: [task("First client's edit")], incomplete: true });
});

it("does not read other accounts or other servers, even with a mismatched registry entry", async () => {
	const user = randomUUID();
	await storedEdit(user, "Own edit");
	const otherUser = await storedEdit(randomUUID(), "Other account");
	const otherServer = await storedEdit(user, "Other server", "server-b");
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);
	const read = () => readEarlierUnsyncedEdits(current.idbName);
	expect(await read()).toEqual({
		edits: [task("Own edit")],
		incomplete: false,
	});

	await onChunks("replicache-dbs-v0", "readwrite", async (s) => {
		const entries = await done(s.get("dbs"));
		for (const { idbName } of [otherUser, otherServer])
			entries[idbName].replicacheName = entries[current.idbName].replicacheName;
		await done(s.put(entries, "dbs"));
	});
	expect(await read()).toEqual({ edits: [task("Own edit")], incomplete: true });
});

it("keeps the notice's database selection when the registry exceeds the cap", async () => {
	const user = randomUUID();
	const earlier = await storedEdit(user, "Edit reported by the notice");
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);

	const names = Array.from({ length: 20 }, (_, index) =>
		earlier.idbName.replace(/:[^:]+$/, `:00.${index}`),
	);
	await Promise.all(
		names.map(async (name) => {
			const request = indexedDB.open(name);
			request.onupgradeneeded = () =>
				request.result.createObjectStore("chunks");
			(await done(request)).close();
		}),
	);
	await onChunks("replicache-dbs-v0", "readwrite", async (s) => {
		const entries = await done(s.get("dbs"));
		for (const name of names) {
			entries[name] = {
				...entries[earlier.idbName],
				name,
				schemaVersion: name.split(":").at(-1),
			};
		}
		await done(s.put(entries, "dbs"));
	});

	expect(await scanEarlierUnsyncedEdits(current.idbName, () => {})).toEqual({
		found: [earlier.idbName],
		incomplete: true,
	});
	expect(await readEarlierUnsyncedEdits(current.idbName)).toEqual({
		edits: [task("Edit reported by the notice")],
		incomplete: true,
	});
});

it("reports an owned unsupported format without changing the notice or opening that database", async () => {
	const user = randomUUID();
	const older = await storedEdit(user, "Unreadable format");
	const other = await storedEdit(randomUUID(), "Other account");
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);
	await onChunks("replicache-dbs-v0", "readwrite", async (s) => {
		const entries = await done(s.get("dbs"));
		entries[other.idbName].replicacheFormatVersion++;
		await done(s.put(entries, "dbs"));
	});
	expect(await readEarlierUnsyncedEdits(current.idbName)).toEqual({
		edits: [task("Unreadable format")],
		incomplete: false,
	});
	await onChunks("replicache-dbs-v0", "readwrite", async (s) => {
		const entries = await done(s.get("dbs"));
		entries[older.idbName].replicacheFormatVersion++;
		await done(s.put(entries, "dbs"));
	});
	expect(await scanEarlierUnsyncedEdits(current.idbName, () => {})).toEqual({
		found: [],
		incomplete: false,
	});
	const opens = vi.spyOn(indexedDB, "open");
	expect(await readEarlierUnsyncedEdits(current.idbName)).toEqual({
		edits: [],
		incomplete: true,
	});
	expect(opens.mock.calls.map(([name]) => name)).not.toContain(older.idbName);
});

it.each([
	["missing chunk", [2]],
	["missing snapshot", [1, 2]],
	["cycle", [1, 2]],
	["mutation ID gap", []],
	["bad acknowledgement", []],
	["bad snapshot counter", [2]],
	["non-JSON record", [1]],
] as const)("keeps verified edits after %s and keeps a separate readable database", async (damage, recovered) => {
	const user = randomUUID();
	const blocked = open(user, original);
	await add(blocked, "Edit 1");
	await add(blocked, "Edit 2");
	const groupId = await blocked.clientGroupID;
	await close(blocked);
	await onChunks(blocked.idbName, "readwrite", async (s) => {
		const { key, groups } = await groupsOf(s);
		const group = groups[groupId];
		const chunkKey = (hash: string) => `c/${hash}/d`;
		const headKey = chunkKey(group.headHash);
		const head = await done(s.get(headKey));
		const basisKey = chunkKey(head.meta.basisHash);
		switch (damage) {
			case "missing chunk":
				await done(s.delete(basisKey));
				break;
			case "missing snapshot": {
				const basis = await done(s.get(basisKey));
				await done(s.delete(chunkKey(basis.meta.basisHash)));
				break;
			}
			case "cycle": {
				const basis = await done(s.get(basisKey));
				basis.meta.basisHash = head.meta.basisHash;
				await done(s.put(basis, basisKey));
				break;
			}
			case "mutation ID gap":
				group.mutationIDs[blocked.clientID]++;
				await done(s.put(groups, key));
				break;
			case "bad acknowledgement":
				group.lastServerAckdMutationIDs[blocked.clientID] = -1;
				await done(s.put(groups, key));
				break;
			case "bad snapshot counter": {
				const basis = await done(s.get(basisKey));
				const snapshotKey = chunkKey(basis.meta.basisHash);
				const snapshot = await done(s.get(snapshotKey));
				snapshot.meta.lastMutationIDs[blocked.clientID] = 1;
				await done(s.put(snapshot, snapshotKey));
				break;
			}
			case "non-JSON record":
				head.meta.mutatorArgsJSON = new Map([["title", "not a JSON object"]]);
				await done(s.put(head, headKey));
				break;
		}
	});
	const disabled = open(user, updated);
	await add(disabled, "Readable edit");
	await close(disabled);
	// With no running database, this copy is also a candidate.
	const result = await readEarlierUnsyncedEdits(disabled.idbName, {
		inMemory: true,
	});
	expect(result.incomplete).toBe(true);
	expect(result.edits).toEqual([
		...recovered.map((id) => task(`Edit ${id}`)),
		task("Readable edit"),
	]);
});

it.each([
	1_000, 1_001,
])("recovers up to 1,000 newest commits out of %i", async (count) => {
	const read = vi.fn(async (key: string) => {
		if (key === "c/groups/d")
			return {
				group: {
					headHash: String(count),
					mutationIDs: { client: count },
					lastServerAckdMutationIDs: {},
					disabled: false,
				},
			};
		const id = Number(key.split("/")[1]);
		return id === 0
			? { meta: { type: 5, lastMutationIDs: {} } }
			: {
					meta: {
						type: 4,
						clientID: "client",
						mutationID: id,
						mutatorName: "task.create",
						mutatorArgsJSON: { title: `Edit ${id}` },
						basisHash: String(id - 1),
					},
				};
	});
	expect(await readRecoveryGroups(read, "groups", false)).toEqual({
		edits: Array.from({ length: 1_000 }, (_, i) =>
			task(`Edit ${count - 999 + i}`),
		),
		incomplete: count > 1_000,
	});
	expect(read).toHaveBeenCalledTimes(1_002);
});

it.each([
	22, 38,
])("recovers the newest text from %i large commits and budgets other databases separately", async (count) => {
	const user = randomUUID();
	const earlier = open(user);
	const notes = "x".repeat(32_000);
	const title = (id: number) => `Task ${id}`;
	for (let id = 1; id <= count; id++) await add(earlier, title(id), { notes });
	await close(earlier);
	const current = open(user, updated);
	await add(current, "Independent database");
	await close(current);
	const result = await readEarlierUnsyncedEdits(current.idbName, {
		inMemory: true,
	});
	const retained = Math.min(count, 32);
	expect(result.incomplete).toBe(count > 32);
	expect(result.edits).toEqual([
		...Array.from({ length: retained }, (_, i) => {
			const edit = task(title(count - retained + i + 1));
			edit.fields.push({ field: "notes", text: notes });
			return edit;
		}),
		task("Independent database"),
	]);
});

it("skips a persisted 1.2 MB template and still reads its three earlier edits", async () => {
	const earlier = open(randomUUID());
	for (const title of ["First", "Second", "Third"]) await add(earlier, title);
	await mutate(earlier, mutators.template.instantiateContent, {
		name: "Large template",
		listId: randomUUID(),
		workspaceId: randomUUID(),
		sortKey: "a0",
		content: {
			kind: "list",
			tasks: Array.from({ length: 40 }, (_, i) => ({
				title: `Template item ${i}`,
				notes: "x".repeat(30_000),
			})),
		},
	});
	await close(earlier);
	expect(
		await readEarlierUnsyncedEdits(earlier.idbName, { inMemory: true }),
	).toEqual({
		edits: ["First", "Second", "Third"].map(task),
		incomplete: true,
	});
});

it.each([
	{ bound: "commit", count: 1_001, retained: 500, notes: "" },
	{
		bound: "argument byte",
		count: 38,
		retained: 16,
		notes: "x".repeat(32_000),
	},
])("splits the $bound budget between two persisted groups in either group ID order", async ({
	count,
	retained,
	notes,
}) => {
	const user = randomUUID();
	const older = open(user);
	for (let i = 1; i <= count; i++)
		await add(older, `Older group edit ${i}`, { notes });
	const olderGroup = await older.clientGroupID;
	await close(older);
	await onChunks(older.idbName, "readwrite", async (s) => {
		const { key, groups } = await groupsOf(s);
		groups[olderGroup].disabled = true;
		await done(s.put(groups, key));
	});
	const newer = open(user);
	await add(newer, "Newer group edit");
	const newerGroup = await newer.clientGroupID;
	expect(newerGroup).not.toBe(olderGroup);
	await close(newer);
	const records = await onChunks(older.idbName, "readonly", groupsOf);
	const olderEdits = Array.from({ length: retained }, (_, i) => {
		const edit = task(`Older group edit ${count - retained + i + 1}`);
		if (notes) edit.fields.push({ field: "notes", text: notes });
		return edit;
	});
	const newerEdit = task("Newer group edit");
	for (const olderFirst of [true, false]) {
		const first = olderFirst ? olderGroup : newerGroup;
		const second = olderFirst ? newerGroup : olderGroup;
		await onChunks(older.idbName, "readwrite", async (s) => {
			await done(
				s.put(
					{
						a: records.groups[first],
						b: records.groups[second],
					},
					records.key,
				),
			);
		});
		expect(
			await readEarlierUnsyncedEdits(older.idbName, { inMemory: true }),
		).toEqual({
			edits: olderFirst
				? [...olderEdits, newerEdit]
				: [newerEdit, ...olderEdits],
			incomplete: true,
		});
	}
}, 30_000);

it("caps the list and JSON together across three persisted schema versions", async () => {
	const user = randomUUID();
	const schemas = [original, updated, thirdSchema];
	const names = [];
	for (const [index, schema] of schemas.entries()) {
		const client = open(user, schema);
		for (let i = 0; i < 700; i++)
			await add(client, `Schema ${index}, edit ${i}`);
		await close(client);
		names.push(client.idbName);
	}
	const recovery = await readEarlierUnsyncedEdits(names[2], { inMemory: true });
	expect(recovery.incomplete).toBe(true);
	expect(recovery.edits).toHaveLength(2_000);
	expect(recovery.edits.at(-1)).toEqual(task("Schema 2, edit 699"));
	expect(JSON.parse(earlierEditRecoveryJson(recovery))).toEqual({
		version: 1,
		...recovery,
	});
}, 30_000);

it("projects only known authored fields into the viewer and the versioned export", async () => {
	const user = randomUUID();
	const earlier = open(user);
	await add(earlier, "Keep this task", {
		inviteToken: "secret-invite",
		key: "secret-key",
		encryptedPayload: "secret-ciphertext",
		notes: { text: "secret-non-text" },
		unknownField: "secret-extra",
	});
	await mutate(earlier, mutators.future.publish, { title: "secret-future" });
	await mutate(earlier, mutators.task.complete, {
		title: "secret-not-a-text-field-of-complete",
		inviteToken: "secret-complete",
	});
	await mutate(earlier, mutators.template.save, {
		name: "Template",
		content: {
			task: { title: "Keep template item", key: "secret-template-key" },
			inviteToken: "secret-template-invite",
		},
	});
	await mutate(earlier, mutators.template.instantiateContent, {
		name: "A new list",
		content: {
			kind: "list",
			tasks: [{ title: "Pack socks", unknown: "secret-template-field" }],
		},
		encryptedPayload: "secret-list-ciphertext",
	});
	await close(earlier);
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);
	const recovery = await readEarlierUnsyncedEdits(current.idbName);
	expect(recovery).toEqual({
		edits: [
			task("Keep this task"),
			{ mutator: null, fields: [] },
			{ mutator: "task.complete", fields: [] },
			{
				mutator: "template.save",
				fields: [
					{ field: "name", text: "Template" },
					{ field: "content", text: "- Keep template item" },
				],
			},
			{
				mutator: "template.instantiateContent",
				fields: [
					{ field: "name", text: "A new list" },
					{ field: "content", text: "- Pack socks" },
				],
			},
		],
		incomplete: false,
	});
	const file = earlierEditRecoveryJson(recovery);
	expect(file).not.toContain("secret-");
	expect(JSON.parse(file)).toEqual({ version: 1, ...recovery });
});

it("keeps private edits sealed for the viewer and out of the export", async () => {
	const user = randomUUID();
	const earlier = open(user);
	await add(earlier, "Standard edit");
	const row = {
		workspaceId: newPrivateId(),
		id: newPrivateId(),
		keyVersion: 1,
	};
	const actedAt = 1_700_000_000_000;
	await mutate(earlier, mutators.privateTask.update, {
		...row,
		actedAt,
		title: SEALED,
		notes: null,
	});
	await mutate(earlier, mutators.privateTask.update, {
		...row,
		actedAt,
		priority: 1,
	});
	// The row is gone. Its text is not.
	await mutate(earlier, mutators.privateTask.delete, row);
	await close(earlier);
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);
	const recovery = await readEarlierUnsyncedEdits(current.idbName);
	const textless = { mutator: "privateTask.update", fields: [] };
	expect(recovery).toEqual({
		edits: [
			task("Standard edit"),
			{ ...textless, sealed: { ...row, fields: { "task.title": SEALED } } },
			textless,
			{ mutator: "privateTask.delete", fields: [] },
		],
		incomplete: false,
	});
	const file = earlierEditRecoveryJson(recovery);
	expect(JSON.parse(file)).toEqual({
		version: 1,
		edits: [task("Standard edit")],
		incomplete: false,
	});
	expect(file).not.toMatch(/dtxt|dpriv|private/);
});

it("says the list is incomplete when a private edit cannot be read", async () => {
	const user = randomUUID();
	const earlier = open(user);
	await mutate(earlier, mutators.privateTask.update, {
		workspaceId: newPrivateId(),
		id: newPrivateId(),
		keyVersion: 1,
		actedAt: 1_700_000_000_000,
		title: "never sealed",
	});
	await close(earlier);
	const current = open(user, updated);
	await current.pendingMutations();
	await close(current);
	expect(await readEarlierUnsyncedEdits(current.idbName)).toEqual({
		edits: [{ mutator: "privateTask.update", fields: [] }],
		incomplete: true,
	});
});
