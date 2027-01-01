import {
	defineMutator,
	defineMutators,
	getMutator,
	Zero,
} from "@rocicorp/zero";
import { expect, test } from "vitest";
import { deriveTextKey, sealText } from "../domain/e2e/text.ts";
import { privateMutationInputs } from "../domain/private-mutation-input.ts";
import { newPrivateId } from "../domain/private-workspace.ts";
import { randomId } from "../domain/random-id.ts";
import { DAILY_RRULE } from "../domain/recurrence.ts";
import { PRIVATE_MUTATORS } from "../server/private-calls.ts";
import { mutators } from "./mutators.ts";
import { schema, zql } from "./schema.gen.ts";

test("the private ingress gate and input schemas cover the registered names in both directions", () => {
	const registered = Object.entries(mutators)
		.filter(([group]) => group.startsWith("private"))
		.flatMap(([group, entries]) =>
			Object.keys(entries as object)
				.filter((name) => name !== "~")
				.map((name) => getMutator(mutators, `${group}.${name}`)?.mutatorName),
		);
	expect(registered.sort()).toEqual([...PRIVATE_MUTATORS].sort());
	expect(registered).toEqual(Object.keys(privateMutationInputs).sort());
});

const userId = "owner";
const workspaceId = newPrivateId();
const otherWorkspaceId = newPrivateId();
const foreignWorkspaceId = newPrivateId();
const registry = defineMutators(mutators, {
	fixture: {
		seed: defineMutator(async ({ tx }) => {
			for (const [id, ownerId] of [
				[workspaceId, userId],
				[otherWorkspaceId, userId],
				[foreignWorkspaceId, "another-owner"],
			]) {
				await tx.mutate.workspace.insert({
					id,
					ownerId,
					kind: "shared",
					name: "fixture",
				});
				await tx.mutate.membership.insert({
					id,
					workspaceId: id,
					userId: ownerId,
					role: "owner",
				});
			}
		}),
		removeSeat: defineMutator(({ tx }) =>
			tx.mutate.membership.delete({ id: workspaceId }),
		),
		markDone: defineMutator<{ id: string }>(({ tx, args }) =>
			tx.mutate.task.update({ ...args, done: true, completedAt: 12 }),
		),
	},
});

async function offline(run: (zero: Zero<typeof schema>) => Promise<void>) {
	const zero = new Zero<typeof schema>({
		cacheURL: null,
		context: { id: userId },
		kvStore: "mem",
		storageKey: randomId(),
		logLevel: "error",
		logSink: { log() {} },
		mutators: registry,
		schema,
		userID: userId,
	});
	try {
		expect(await zero.mutate(registry.fixture.seed()).client).toEqual(ok);
		await run(zero);
	} finally {
		await zero.close();
	}
}

const ok = { type: "success" };
const refused = { type: "error", error: { type: "app" } };
const ref = (id: string, space = workspaceId, keyVersion = 1) => ({
	id,
	workspaceId: space,
	keyVersion,
});
const list = (id: string) => zql.list.where("id", id).one();
const task = (id: string) => zql.task.where("id", id).one();

test("offline lists, habits, child moves and child-first deletes work on the replica", async () => {
	const key = await deriveTextKey(new Uint8Array(32), workspaceId, 1);
	const listId = newPrivateId();
	const destination = newPrivateId();
	const parentId = newPrivateId();
	const childId = newPrivateId();
	const parentTitle = await sealText("Parent", key, "task.title", parentId);
	const childTitle = await sealText("Child", key, "task.title", childId);

	await offline(async (zero) => {
		for (const [id, kind] of [
			[listId, "habits"],
			[destination, "tasks"],
		] as const) {
			const title = await sealText("List", key, "list.title", id);
			const create = mutators.privateList.create({
				...ref(id),
				title,
				kind,
				sortKey: "a0",
			});
			expect(await zero.mutate(create).client).toEqual(ok);
			expect(await zero.mutate(create).client).toEqual(ok);
			expect(await zero.run(list(id))).toMatchObject({
				ownerId: userId,
				title,
				kind,
				folderId: null,
				icon: null,
				completedDisplay: "sink",
			});
		}
		expect(
			await zero.mutate(
				mutators.privateList.update({
					...ref(destination),
					sortKey: "a1",
					completedDisplay: "hide",
				}),
			).client,
		).toEqual(ok);
		expect(await zero.run(list(destination))).toMatchObject({
			sortKey: "a1",
			completedDisplay: "hide",
		});
		const parent = {
			...ref(parentId),
			listId,
			title: parentTitle,
			sortKey: "a0",
			dueAt: 1000,
		};
		const child = {
			...ref(childId),
			listId,
			parentId,
			title: childTitle,
			sortKey: "a0",
		};
		for (const args of [parent, child, parent])
			expect(
				await zero.mutate(mutators.privateTask.create(args)).client,
			).toEqual(ok);
		expect(await zero.run(task(parentId))).toMatchObject({
			rrule: DAILY_RRULE,
			recurrenceAnchorAt: 1000,
			recurrenceConsumed: 0,
			done: false,
			dueAllDay: false,
			priority: 0,
			parentId: null,
			hasImportActivation: false,
			reminderTime: null,
		});
		expect(await zero.run(task(childId))).toMatchObject({
			rrule: null,
			parentId,
		});
		expect(
			await zero.mutate(
				mutators.privateTask.move({
					...ref(childId),
					listId: destination,
					sortKey: "a1",
				}),
			).client,
		).toMatchObject(refused);
		expect(
			await zero.mutate(
				mutators.privateTask.move({
					...ref(childId),
					listId,
					sortKey: "a1",
				}),
			).client,
		).toEqual(ok);
		expect(
			await zero.mutate(
				mutators.privateTask.move({
					...ref(parentId),
					listId: destination,
					sortKey: "a2",
				}),
			).client,
		).toEqual(ok);
		expect(await zero.run(task(parentId))).toMatchObject({
			listId: destination,
			title: parentTitle,
			sortKey: "a2",
		});
		expect(await zero.run(task(childId))).toMatchObject({
			listId: destination,
			parentId,
			title: childTitle,
			sortKey: "a1",
		});
		expect(
			await zero.mutate(mutators.privateTask.delete(ref(parentId))).client,
		).toEqual(ok);
		expect(await zero.run(zql.task)).toEqual([]);
		for (const args of [parent, child])
			expect(
				await zero.mutate(mutators.privateTask.create(args)).client,
			).toEqual(ok);
		expect(
			await zero.mutate(mutators.privateList.delete(ref(listId))).client,
		).toEqual(ok);
		expect(await zero.run(zql.task)).toEqual([]);
		expect(await zero.run(list(listId))).toBeUndefined();
		expect(await zero.run(list(destination))).toBeDefined();
	});
});

test("offline updates take the last supplied value per field and refuse reopening", async () => {
	const listId = newPrivateId();
	const taskId = newPrivateId();
	const [key, next] = await Promise.all(
		[1, 2].map((version) =>
			deriveTextKey(new Uint8Array(32), workspaceId, version),
		),
	);
	const title = await sealText("Task", key, "task.title", taskId);
	const edited = await sealText("Edited", next, "task.title", taskId);
	const notes = await sealText("Notes", key, "task.notes", taskId);

	await offline(async (zero) => {
		expect(
			await zero.mutate(
				mutators.privateList.create({
					...ref(listId),
					title: await sealText("List", key, "list.title", listId),
					kind: "tasks",
					sortKey: "a0",
				}),
			).client,
		).toEqual(ok);
		expect(
			await zero.mutate(
				mutators.privateTask.create({
					...ref(taskId),
					listId,
					title,
					sortKey: "a0",
					notes,
				}),
			).client,
		).toEqual(ok);
		const rule = "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE";
		for (const patch of [
			{ ...ref(taskId), priority: 3, dueAt: 1234, rrule: rule, notes: null },
			{ ...ref(taskId, workspaceId, 2), title: edited, dueAllDay: true },
			{ ...ref(taskId), priority: 2, notes },
		])
			expect(
				await zero.mutate(mutators.privateTask.update(patch)).client,
			).toEqual(ok);
		expect(await zero.run(task(taskId))).toMatchObject({
			title: edited,
			notes,
			priority: 2,
			dueAt: 1234,
			dueAllDay: true,
			rrule: rule,
			recurrenceAnchorAt: 1234,
			recurrenceConsumed: 0,
		});
		expect(
			await zero.mutate(registry.fixture.markDone({ id: taskId })).client,
		).toEqual(ok);
		for (const patch of [{ done: false as const }, { dueAt: 4321 }])
			expect(
				await zero.mutate(
					mutators.privateTask.update({ ...ref(taskId), ...patch }),
				).client,
			).toMatchObject(refused);
		expect(await zero.run(task(taskId))).toMatchObject({
			done: true,
			completedAt: 12,
			dueAt: 1234,
		});
		expect(await zero.pendingMutations()).toBe(7);
	});
});

test("optimistic refusal neither changes rows nor queues invalid inputs or foreign links", async () => {
	const listId = newPrivateId();
	const taskId = newPrivateId();
	const key = await deriveTextKey(new Uint8Array(32), workspaceId, 1);
	const title = await sealText("Task", key, "task.title", taskId);
	const canary = "submitted-private-text";
	await offline(async (zero) => {
		const input = {
			...ref(listId),
			title: await sealText("List", key, "list.title", listId),
			kind: "tasks" as const,
			sortKey: "a0",
		};
		expect(
			await zero.mutate(mutators.privateList.create(input)).client,
		).toEqual(ok);
		const child = { ...ref(taskId), listId, title, sortKey: "a0" };
		const bad = [
			mutators.privateList.create({ ...input, sortKey: "a00" }),
			mutators.privateList.create({ ...input, kind: "project" }),
			mutators.privateList.update(ref(listId, otherWorkspaceId)),
			mutators.privateList.update({
				...ref(listId, foreignWorkspaceId),
				sortKey: "a1",
			}),
			mutators.privateList.update({
				...ref(listId, otherWorkspaceId),
				sortKey: "a1",
			}),
			mutators.privateTask.create({ ...child, title: canary }),
			mutators.privateTask.create({ ...child, parentId: taskId }),
			mutators.privateTask.create({ ...child, dueAt: 8_640_000_000_000_001 }),
			mutators.privateTask.create({ ...child, priority: 4 }),
		];
		for (const request of bad) {
			const result = await zero.mutate(request).client;
			expect(result).toMatchObject(refused);
			expect(JSON.stringify(result)).not.toContain(canary);
		}
		expect(await zero.run(zql.task)).toEqual([]);
		expect(await zero.mutate(registry.fixture.removeSeat()).client).toEqual(ok);
		expect(
			await zero.mutate(mutators.privateList.delete(ref(listId))).client,
		).toMatchObject(refused);
		expect(await zero.run(list(listId))).toMatchObject({
			kind: "tasks",
			sortKey: "a0",
		});
		expect(await zero.pendingMutations()).toBe(3);
	});
});
