import {
	defineMutator,
	defineMutators,
	getMutator,
	Zero,
} from "@rocicorp/zero";
import { expect, test, vi } from "vitest";
import { ReplicacheImpl } from "../../node_modules/@rocicorp/zero/out/replicache/src/replicache-impl.js";
import { deriveTextKey, sealText } from "../domain/e2e/text.ts";
import { privateMutationInputs } from "../domain/private-mutation-input.ts";
import { newPrivateId, privateId } from "../domain/private-workspace.ts";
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
		zone: defineMutator(({ tx }) =>
			tx.mutate.userPref.insert({
				id: userId,
				timezone: "America/Los_Angeles",
				theme: null,
				locale: null,
			}),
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
const refused = {
	type: "error",
	error: { type: "app", details: { refused: true } },
};
const ref = (id: string, space = workspaceId, keyVersion = 1) => ({
	id,
	workspaceId: space,
	keyVersion,
});
const timedRef = (id: string, space = workspaceId, keyVersion = 1) => ({
	...ref(id, space, keyVersion),
	actedAt: Date.now(),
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
			...timedRef(parentId),
			listId,
			title: parentTitle,
			sortKey: "a0",
			dueAt: 1000,
		};
		const child = {
			...timedRef(childId),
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

test("offline updates take the last supplied value per field", async () => {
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
					...timedRef(taskId),
					listId,
					title,
					sortKey: "a0",
					notes,
				}),
			).client,
		).toEqual(ok);
		const rule = "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE";
		for (const patch of [
			{
				...timedRef(taskId),
				priority: 3,
				dueAt: 1234,
				rrule: rule,
				notes: null,
			},
			{ ...timedRef(taskId, workspaceId, 2), title: edited, dueAllDay: true },
			{ ...timedRef(taskId), priority: 2, notes },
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
		expect(await zero.pendingMutations()).toBe(6);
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
		const child = { ...timedRef(taskId), listId, title, sortKey: "a0" };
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

test("offline rebase preserves the queued month end and date-scoped Karma", async () => {
	const actedAt = Date.parse("2026-01-31T00:01:00Z");
	const reconciledAt = Date.parse("2026-03-05T05:00:00Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(actedAt);
	let rep: ReplicacheImpl | undefined;
	const originalPending = ReplicacheImpl.prototype.experimentalPendingMutations;
	const observe = vi
		.spyOn(ReplicacheImpl.prototype, "experimentalPendingMutations")
		.mockImplementation(function (this: ReplicacheImpl) {
			rep = this;
			return originalPending.call(this);
		});
	try {
		await offline(async (zero) => {
			const key = await deriveTextKey(new Uint8Array(32), workspaceId, 1);
			expect(await zero.mutate(registry.fixture.zone()).client).toEqual(ok);
			const addList = async (kind: "tasks" | "habits") => {
				const id = newPrivateId();
				expect(
					await zero.mutate(
						mutators.privateList.create({
							...ref(id),
							kind,
							sortKey: "a0",
							title: await sealText(kind, key, "list.title", id),
						}),
					).client,
				).toEqual(ok);
				return id;
			};
			const addTask = async (listId: string) => {
				const id = newPrivateId();
				expect(
					await zero.mutate(
						mutators.privateTask.create({
							...timedRef(id),
							listId,
							priority: 3,
							sortKey: "a0",
							title: await sealText("Task", key, "task.title", id),
						}),
					).client,
				).toEqual(ok);
				return id;
			};
			const tasks = await addList("tasks");
			const one = await addTask(tasks);
			const recurring = await addTask(tasks);
			const skipped = await addTask(tasks);
			const habitId = await addTask(await addList("habits"));
			const points = async () => (await zero.run(zql.karma.one()))?.points;
			for (const id of [recurring, skipped])
				expect(
					await zero.mutate(
						mutators.privateTask.update({
							...timedRef(id),
							rrule: "FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31",
							dueAt: actedAt,
							recurrenceRelative: true,
						}),
					).client,
				).toEqual(ok);
			const first = { consumed: 0, start: actedAt };
			for (let i = 0; i < 2; i++)
				expect(
					await zero.mutate(
						mutators.privateTask.complete({
							...timedRef(one),
							occurrence: null,
						}),
					).client,
				).toEqual(ok);
			expect(await points()).toBe(9);
			expect(
				await zero.mutate(
					mutators.privateTask.update({ ...timedRef(one), priority: 0 }),
				).client,
			).toEqual(ok);
			expect(
				await zero.mutate(
					mutators.privateTask.update({ ...timedRef(one), done: false }),
				).client,
			).toEqual(ok);
			expect(await points()).toBe(0);
			expect(
				await zero.mutate(
					mutators.privateTask.complete({
						...timedRef(recurring),
						occurrence: first,
					}),
				).client,
			).toEqual(ok);
			expect(
				await zero.mutate(
					mutators.privateTask.skipOccurrence({
						...timedRef(skipped),
						occurrence: first,
					}),
				).client,
			).toEqual(ok);
			const occurrence = {
				workspaceId,
				keyVersion: 1,
				habitId,
				actedAt,
				date: "2026-01-30",
			};
			expect(
				await zero.mutate(
					mutators.privateHabit.log({ ...occurrence, status: "done" }),
				).client,
			).toEqual(ok);
			expect(await points()).toBe(16);
			expect(
				await zero.mutate(
					mutators.privateTask.update({ ...timedRef(habitId), priority: 0 }),
				).client,
			).toEqual(ok);
			expect(
				await zero.mutate(mutators.privateHabit.unlog(occurrence)).client,
			).toEqual(ok);
			expect(
				await zero.mutate(
					mutators.privateHabit.log({
						...occurrence,
						date: "2026-01-31",
						status: "done",
					}),
				).client,
			).toEqual(ok);

			const assertState = async () => {
				const dueAt = Date.parse("2026-02-28T00:01:00Z");
				for (const id of [recurring, skipped])
					expect(await zero.run(task(id))).toMatchObject({
						dueAt,
						recurrenceConsumed: 1,
						done: false,
					});
				expect(await zero.run(task(one))).toMatchObject({
					done: false,
					completedAt: null,
				});
				expect(await points()).toBe(12);
				const events = await zero.run(
					zql.karmaEvent.orderBy("date", "asc").orderBy("delta", "asc"),
				);
				expect(events.map(({ date, delta }) => [date, delta])).toEqual([
					["2026-01-30", -7],
					["2026-01-30", 7],
					["2026-01-30", 9],
					["2026-01-31", 3],
				]);
				expect(events.every(({ id }) => privateId(id))).toBe(true);
				const logs = await zero.run(zql.habitLog);
				expect(logs).toMatchObject([{ date: "2026-01-31", karmaDelta: 3 }]);
				expect(privateId(logs[0].id)).toBe(true);
			};
			await assertState();
			const pending = await zero.pendingMutations();
			if (!rep) throw new Error("Missing replica for rebase");
			clock.mockReturnValue(reconciledAt);
			await rep.poke({
				baseCookie: null,
				pullResponse: { cookie: "1", lastMutationIDChanges: {}, patch: [] },
			});
			expect(await zero.pendingMutations()).toBe(pending);
			await assertState();
			expect(
				await zero.mutate(mutators.privateTask.delete(ref(habitId))).client,
			).toEqual(ok);
			expect(await zero.run(zql.habitLog)).toEqual([]);
			expect(await points()).toBe(12);
		});
	} finally {
		observe.mockRestore();
		clock.mockRestore();
	}
});
