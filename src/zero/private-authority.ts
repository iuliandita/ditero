import type { Transaction } from "@rocicorp/zero";
import { MutatorError } from "../domain/mutator-error.ts";
import { privateId } from "../domain/private-workspace.ts";
import { type List, type Schema, type Task, zql } from "./schema.gen.ts";
import { lockZeroPreferenceUser } from "./task-activation.ts";

type Tx = Transaction<Schema>;
type PrivateScope = { workspaceId: string; keyVersion: number };
type TaskLink = Pick<Task, "id" | "listId" | "parentId">;
type ListTarget = {
	table: "list";
	action: "create" | "update" | "delete";
	id: string;
};
type TaskTarget =
	| {
			table: "task";
			action: "create";
			id: string;
			listId: string;
			parentId?: string | null;
	  }
	| { table: "task"; action: "move"; id: string; listId: string }
	| { table: "task"; action: "update" | "delete"; id: string };
type ListGraph = { list: List | undefined; tasks: readonly TaskLink[] };
type TaskGraph = ListGraph & { list: List; task: Task | undefined };

const WRITE_ERRORS = {
	input: "invalid private mutation arguments",
	conflict: "private creation conflicts with existing state",
	reopen: "private task cannot be reopened",
	list: "list not found",
	task: "task not found",
	repeat: "private task has no next occurrence",
	habit: "private habits are logged by day",
};

export class PrivateWriteError extends Error {
	constructor(reason: keyof typeof WRITE_ERRORS) {
		super(WRITE_ERRORS[reason]);
	}
}

function denied(): never {
	throw new MutatorError("denied", "access denied");
}

export async function lockPrivateWrite(
	tx: Tx,
	actorId: string,
	{ workspaceId, keyVersion }: PrivateScope,
): Promise<void> {
	if (tx.location !== "server") return;
	await lockZeroPreferenceUser(tx, actorId);
	const db = tx.dbTransaction;
	const workspace = await db.query(
		"select id from workspace where id = $1 and owner_id = $2 and kind = 'shared' for share",
		[workspaceId, actorId],
	);
	if (Array.from(workspace).length !== 1) denied();
	const seats = Array.from(
		await db.query(
			`select id, user_id, role from membership where workspace_id = $1
		 order by id collate "C" for share`,
			[workspaceId],
		),
	);
	if (
		seats.length !== 1 ||
		seats[0].id !== workspaceId ||
		seats[0].user_id !== actorId ||
		seats[0].role !== "owner"
	)
		denied();

	// Offline edits may still name a retained version.
	const keys = await db.query(
		"select id from workspace_key where workspace_id = $1 and version = $2 for share",
		[workspaceId, keyVersion],
	);
	if (Array.from(keys).length !== 1) denied();
	const grants = await db.query(
		`select id from membership_key
		 where membership_id = $1 and workspace_id = $1 and user_id = $2
		   and key_version = $3 for share`,
		[workspaceId, actorId, keyVersion],
	);
	if (Array.from(grants).length !== 1) denied();
}

type PrivateListOptions = {
	mayCreate?: boolean;
	/** A task is reported missing when this list is outside the workspace. */
	sourceOfTask?: string;
};

async function privateLists(
	tx: Tx,
	actorId: string,
	workspaceId: string,
	listIds: string[],
	{ mayCreate = false, sourceOfTask }: PrivateListOptions = {},
) {
	let lockedCount: number | undefined;
	// Hold the lists against deletion and foreign-key checks before locking tasks.
	if (tx.location === "server") {
		const locked = await tx.dbTransaction.query(
			`select id from list where id = any($1::text[]) and workspace_id = $2
			   and owner_id = $3 order by id collate "C" for update`,
			[listIds, workspaceId, actorId],
		);
		lockedCount = Array.from(locked).length;
	}
	const lists = await tx.run(zql.list.where("id", "IN", listIds));
	// A row in another workspace reads the same as one that does not exist.
	if (!mayCreate)
		for (const listId of listIds)
			if (
				!lists.some(
					(list) => list.id === listId && list.workspaceId === workspaceId,
				)
			)
				throw new PrivateWriteError(listId === sourceOfTask ? "task" : "list");
	if (
		(lockedCount !== undefined && lockedCount !== lists.length) ||
		lists.some(
			(list) =>
				!privateId(list.id) ||
				list.workspaceId !== workspaceId ||
				list.ownerId !== actorId ||
				list.folderId != null ||
				list.icon != null,
		)
	)
		denied();
	return lists;
}

async function privateTaskLinks(
	tx: Tx,
	listId: string,
	family?: { id: string; parentId: string | null },
): Promise<readonly TaskLink[]> {
	if (tx.location === "server") {
		return Array.from(
			await tx.dbTransaction.query(
				`select id, list_id as "listId", parent_id as "parentId" from task
			 where list_id = $1
			 ${family ? "and (id = $2 or id = $3 or parent_id = $2)" : ""}
			 order by id collate "C" for update`,
				family ? [listId, family.id, family.parentId] : [listId],
			),
		) as TaskLink[];
	}
	const tasks = zql.task.where("listId", listId);
	return tx.run(
		family
			? tasks.where(({ or, cmp }) =>
					or(
						cmp("id", family.id),
						cmp("id", family.parentId ?? family.id),
						cmp("parentId", family.id),
					),
				)
			: tasks,
	);
}

function assertParents(links: readonly TaskLink[]): void {
	const byId = new Map(links.map((link) => [link.id, link]));
	for (const { id, parentId, listId } of links) {
		if (!privateId(id)) denied();
		if (parentId == null) continue;
		const parent = byId.get(parentId);
		if (!parent || parent.parentId != null || parent.listId !== listId)
			denied();
	}
}

async function assertNoCrossListChildren(
	tx: Tx,
	listId: string,
	parentIds: string[],
): Promise<void> {
	if (parentIds.length === 0) return;
	if (tx.location === "server") {
		const outside = await tx.dbTransaction.query(
			"select 1 from task where parent_id = any($1::text[]) and list_id <> $2 limit 1",
			[parentIds, listId],
		);
		if (Array.from(outside).length) denied();
		return;
	}
	const outside = await tx.run(
		zql.task
			.where("parentId", "IN", parentIds)
			.where("listId", "!=", listId)
			.one(),
	);
	if (outside) denied();
}

async function assertNoGrandchildren(
	tx: Tx,
	children: readonly TaskLink[],
): Promise<void> {
	if (!children.length) return;
	const childIds = children.map(({ id }) => id);
	if (tx.location === "server") {
		const grandchildren = await tx.dbTransaction.query(
			"select 1 from task where parent_id = any($1::text[]) limit 1",
			[childIds],
		);
		if (Array.from(grandchildren).length) denied();
		return;
	}
	if (await tx.run(zql.task.where("parentId", "IN", childIds).one())) denied();
}

// Use the same raw replica graph for optimism and rebases. The server verifies
// the same links after obtaining its row locks, without loading keys on clients.
export async function assertPrivateGraph(
	tx: Tx,
	actorId: string,
	workspaceId: string,
	target: ListTarget,
): Promise<ListGraph>;
export async function assertPrivateGraph(
	tx: Tx,
	actorId: string,
	workspaceId: string,
	target: TaskTarget,
): Promise<TaskGraph>;
export async function assertPrivateGraph(
	tx: Tx,
	actorId: string,
	workspaceId: string,
	target: ListTarget | TaskTarget,
): Promise<ListGraph | TaskGraph> {
	if (tx.location !== "server") {
		const workspace = await tx.run(
			zql.workspace.where("id", workspaceId).one(),
		);
		const seats = await tx.run(
			zql.membership.where("workspaceId", workspaceId),
		);
		if (
			!privateId(workspaceId) ||
			workspace?.ownerId !== actorId ||
			workspace.kind !== "shared" ||
			seats.length !== 1 ||
			seats[0].id !== workspaceId ||
			seats[0].userId !== actorId ||
			seats[0].role !== "owner"
		)
			denied();
	}

	if (target.table === "list") {
		const [list] = await privateLists(tx, actorId, workspaceId, [target.id], {
			mayCreate: target.action === "create",
		});
		const tasks =
			target.action === "delete" ? await privateTaskLinks(tx, target.id) : [];
		assertParents(tasks);
		await assertNoCrossListChildren(
			tx,
			target.id,
			tasks.map(({ id }) => id),
		);
		return { list, tasks };
	}

	const taskById = zql.task.where("id", target.id).one();
	const observed = await tx.run(taskById);
	const creating = target.action === "create";
	if (creating && observed && observed.listId !== target.listId) denied();
	const sourceId = observed?.listId ?? (creating ? target.listId : undefined);
	if (sourceId === undefined) throw new PrivateWriteError("task");
	const destinationId = target.action === "move" ? target.listId : sourceId;
	const lists = await privateLists(
		tx,
		actorId,
		workspaceId,
		[...new Set([sourceId, destinationId])],
		creating ? {} : { sourceOfTask: sourceId },
	);
	const list = lists.find(({ id }) => id === destinationId);
	if (!list) denied();
	if (creating && target.parentId === target.id) denied();

	const parentId = creating
		? (target.parentId ?? null)
		: (observed?.parentId ?? null);
	if (parentId != null && !privateId(parentId)) denied();
	const links = await privateTaskLinks(tx, sourceId, {
		id: target.id,
		parentId,
	});
	const current = links.find(({ id }) => id === target.id);
	if (
		Boolean(current) !== Boolean(observed) ||
		(current && (current.parentId ?? null) !== parentId)
	)
		denied();

	const parent = links.find(({ id }) => id === parentId);
	if (parentId != null && (!parent || parent.parentId != null)) denied();
	const tasks = links.filter(({ parentId }) => parentId === target.id);
	if (!current && tasks.length) denied();
	assertParents(links);
	await assertNoCrossListChildren(tx, sourceId, [target.id]);
	await assertNoGrandchildren(tx, tasks);
	if (sourceId !== destinationId && parentId != null) denied();

	const task = current ? await tx.run(taskById) : undefined;
	if (current && !task) denied();
	return { list, task, tasks };
}
