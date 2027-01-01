import {
	defineMutator,
	defineMutators,
	type QueryRequest,
	type ReadonlyJSONValue,
	Zero,
} from "@rocicorp/zero";
import { expect, test } from "vitest";
import { mutatorErrorCode } from "../domain/mutator-error.ts";
import { PRIVATE_ID_PREFIX } from "../domain/private-id.ts";
import { mutators } from "./mutators.ts";
import { type AuthCtx, queries } from "./queries.ts";
import { type Schema, schema, zql } from "./schema.gen.ts";

const userId = "private-guard-test-actor";
const otherUser = "private-guard-test-other";
const reserved = `${PRIVATE_ID_PREFIX}task`;
const legacy = `legacy-${reserved}`;
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`;
const privateId = (n: number) => `${PRIVATE_ID_PREFIX}${uuid(n)}`;
const space = privateId(1);
const list = privateId(2);
const task = privateId(3);
const log = privateId(4);
const award = privateId(5);
const badSeat = privateId(6);
const mixedList = privateId(7);
const mixedTask = privateId(8);
const mixedLog = privateId(9);
const otherAward = privateId(10);
const ordinaryParent = privateId(11);
const stamp = Date.parse("2026-10-01T10:00:00.123Z");
const day = "2026-10-01";
const registry = defineMutators(mutators, {
	fixture: {
		seed: defineMutator(async ({ tx }) => {
			await tx.mutate.workspace.insert({
				id: "space",
				name: "Standard",
				ownerId: userId,
				kind: "shared",
			});
			await tx.mutate.membership.insert({
				id: "seat",
				userId,
				role: "owner",
				workspaceId: "space",
			});
			await tx.mutate.list.insert({
				id: "list",
				workspaceId: "space",
				ownerId: userId,
				title: "Standard",
				sortKey: "a0",
			});
			for (const id of [legacy, reserved])
				await tx.mutate.task.insert({
					id,
					listId: "list",
					title: "Original",
					sortKey: "a0",
				});
		}),
		seedPrivate: defineMutator(async ({ tx }) => {
			await tx.mutate.user.insert({ id: userId, name: "Owner" });
			await tx.mutate.workspace.insert({
				id: space,
				name: "Sealed workspace",
				ownerId: userId,
				kind: "shared",
			});
			await tx.mutate.membership.insert({
				id: space,
				workspaceId: space,
				userId,
				role: "owner",
			});
			for (const [id, workspaceId] of [
				[list, space],
				[mixedList, "space"],
				["ordinary-list", space],
			])
				await tx.mutate.list.insert({
					id,
					workspaceId,
					ownerId: userId,
					title: "List",
					sortKey: "a0",
				});
			for (const [id, listId, parentId] of [
				[task, list, null],
				[mixedTask, mixedList, null],
				[ordinaryParent, list, legacy],
				["ordinary-task", list, null],
			] as const)
				await tx.mutate.task.insert({
					id,
					listId,
					parentId,
					title: "Task",
					sortKey: "a0",
				});
			for (const [id, habitId, date] of [
				[log, task, day],
				[mixedLog, legacy, day],
				["ordinary-log", task, "2026-10-02"],
				["standard-log", legacy, "2026-10-02"],
			])
				await tx.mutate.habitLog.insert({
					id,
					habitId,
					date,
					completedBy: userId,
					status: "done",
				});
			for (const [id, recipient] of [
				[award, userId],
				[otherAward, otherUser],
				["standard-award", userId],
			])
				await tx.mutate.karmaEvent.insert({
					id,
					userId: recipient,
					date: day,
					reason: "task_complete",
					delta: 1,
				});
			for (const [event, taskId, recordedAt] of [
				[1, task, stamp - 1],
				[2, task, stamp],
				[3, task, stamp],
				[5, legacy, stamp],
			] as const)
				await tx.mutate.taskCompletionEvent.insert({
					id: uuid(event),
					taskId,
					recordedAt,
					actorUserId: userId,
					origin: "member_mutation",
					action: "complete",
					beforeDueAllDay: false,
					beforeDone: false,
					afterDone: true,
				});
			await tx.mutate.taskCompletionEvent.insert({
				id: uuid(4),
				taskId: task,
				recordedAt: stamp + 1,
				actorUserId: userId,
				origin: "member_mutation",
				action: "habit_set",
				habitDate: day,
				afterHabitStatus: "done",
			});
		}),
		setPrivateSeat: defineMutator<
			"missing" | "wrong-role" | "wrong-id" | "wrong-workspace" | "owner",
			typeof schema
		>(async ({ tx, args }) => {
			await tx.mutate.membership.delete({ id: space });
			await tx.mutate.membership.delete({ id: badSeat });
			if (args !== "missing")
				await tx.mutate.membership.insert({
					id: args === "wrong-id" ? badSeat : space,
					workspaceId: args === "wrong-workspace" ? "space" : space,
					userId,
					role: args === "wrong-role" ? "admin" : "owner",
				});
		}),
	},
});

function start(storageKey: string, id = userId) {
	return new Zero<typeof schema>({
		cacheURL: null,
		context: { id },
		kvStore: "mem",
		logLevel: "error",
		logSink: { log() {} },
		mutators: registry,
		schema,
		storageKey,
		userID: id,
	});
}

const privateLatest = queries.privateTaskCompletionEvents.latest;
const privatePage = queries.privateTaskCompletionEvents.page;
function readCase<
	Table extends keyof Schema["tables"],
	Input extends ReadonlyJSONValue | undefined,
	Output extends ReadonlyJSONValue | undefined,
	Row extends { id: string },
>(
	request: QueryRequest<Table, Input, Output, Schema, Row, AuthCtx>,
	expected: string[],
) {
	return {
		name: request.query.queryName,
		expected,
		run: (zero: Zero<Schema>) => zero.run(request),
		runWithArgs: (zero: Zero<Schema>, args: unknown) =>
			zero.run({ ...request, args: args as Input }),
		materialize: (zero: Zero<Schema>) => zero.materialize(request),
	};
}

const workspaceRequests = [
	readCase(queries.privateWorkspaces.mine(), [space]),
	readCase(queries.privateMemberships.mine(), [space]),
	readCase(queries.privateLists.mine(), [list]),
	readCase(queries.privateTasks.mine(), [task]),
	readCase(queries.privateHabitLogs.mine(), [log]),
	readCase(privateLatest({ taskId: task, habitDate: null }), [uuid(3)]),
	readCase(privatePage({ taskId: task, cursor: null }), [
		uuid(4),
		uuid(3),
		uuid(2),
		uuid(1),
	]),
];

const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);

test("private subscriptions filter the local replica and follow canonical owner seat changes", async () => {
	const owner = start("private-owner");
	const unrelated = start("private-unrelated", otherUser);
	try {
		for (const zero of [owner, unrelated])
			for (const seed of [
				registry.fixture.seed(),
				registry.fixture.seedPrivate(),
			])
				expect(await zero.mutate(seed).client).toEqual({ type: "success" });
		const views = workspaceRequests.map((testCase) => ({
			...testCase,
			view: testCase.materialize(owner),
		}));
		try {
			for (const { view, name, run, expected } of views) {
				expect.soft(ids(view.data), name).toEqual(expected);
				expect.soft(ids(await run(unrelated)), name).toEqual([]);
			}
			expect(await owner.run(queries.privateHabitLogs.mine())).toMatchObject([
				{ completer: { id: userId } },
			]);
			expect(
				await owner.run(privateLatest({ taskId: task, habitDate: day })),
			).toMatchObject([{ id: uuid(4), actor: { id: userId } }]);
			expect(
				ids(
					await owner.run(
						privatePage({
							taskId: task,
							cursor: { id: uuid(3), recordedAt: stamp },
						}),
					),
				),
			).toEqual([uuid(2), uuid(1)]);
			for (const { run, expected, name } of [
				readCase(queries.workspaces.mine(), ["space"]),
				readCase(queries.memberships.mine(), ["seat"]),
				readCase(queries.lists.mine(), ["list"]),
				readCase(queries.tasks.mine(), [legacy]),
				readCase(queries.habitLogs.mine(), ["standard-log"]),
				readCase(queries.karmaEvents.mine(), ["standard-award"]),
				readCase(
					queries.taskCompletionEvents.latest({
						taskId: legacy,
						habitDate: null,
					}),
					[uuid(5)],
				),
				readCase(
					queries.taskCompletionEvents.page({ taskId: legacy, cursor: null }),
					[uuid(5)],
				),
				readCase(
					queries.taskCompletionEvents.latest({
						taskId: task,
						habitDate: null,
					}),
					[],
				),
				readCase(
					queries.taskCompletionEvents.page({ taskId: task, cursor: null }),
					[],
				),
			])
				expect.soft(ids(await run(owner)), name).toEqual(expected);

			const karma = queries.privateKarmaEvents.mine();
			expect(ids(await owner.run(karma))).toEqual([award]);
			expect(ids(await unrelated.run(karma))).toEqual([otherAward]);
			for (const { name, runWithArgs } of [
				...workspaceRequests,
				readCase(karma, [award]),
			])
				expect(() => runWithArgs(owner, {}), name).toThrow("Validation failed");
			for (const state of [
				"missing",
				"wrong-role",
				"wrong-id",
				"wrong-workspace",
				"owner",
			] as const) {
				expect(
					await owner.mutate(registry.fixture.setPrivateSeat(state)).client,
				).toEqual({ type: "success" });
				for (const { view, name, expected } of views)
					expect
						.soft(ids(view.data), `${name}: ${state}`)
						.toEqual(state === "owner" ? expected : []);
				expect(ids(await owner.run(karma))).toEqual([award]);
			}
		} finally {
			for (const { view } of views) view.destroy();
		}
	} finally {
		await Promise.all([owner.close(), unrelated.close()]);
	}
});

test("a standard query filters reserved rows already present in the local replica", async () => {
	const zero = start("query");
	try {
		expect(await zero.mutate(registry.fixture.seed()).client).toEqual({
			type: "success",
		});
		expect((await zero.run(zql.task)).map(({ id }) => id).sort()).toEqual(
			[legacy, reserved].sort(),
		);
		expect((await zero.run(queries.tasks.mine())).map(({ id }) => id)).toEqual([
			legacy,
		]);
	} finally {
		await zero.close();
	}
});

test("optimistic edits with reserved IDs are refused before changing the replica or queue", async () => {
	const zero = start("mutation");
	try {
		expect(await zero.mutate(registry.fixture.seed()).client).toEqual({
			type: "success",
		});
		for (const mutation of [
			registry.task.update({ id: reserved, title: "Refused title" }),
			registry.userPref.set({ pinnedViews: [reserved] }),
		]) {
			const result = await zero.mutate(mutation).client;
			expect(result).toMatchObject({ type: "error", error: { type: "app" } });
			if (result.type !== "error")
				throw new Error("expected optimistic refusal");
			expect(mutatorErrorCode(result.error.message)).toBe("denied");
		}
		expect(await zero.pendingMutations()).toBe(1);
		expect((await zero.run(zql.task.where("id", reserved).one()))?.title).toBe(
			"Original",
		);
		expect(
			await zero.mutate(registry.task.update({ id: legacy, title: reserved }))
				.client,
		).toEqual({ type: "success" });
		expect(await zero.pendingMutations()).toBe(2);
		expect((await zero.run(zql.task.where("id", legacy).one()))?.title).toBe(
			reserved,
		);
	} finally {
		await zero.close();
	}
});
