import { defineMutator, defineMutators, Zero } from "@rocicorp/zero";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, test, vi } from "vitest";
import * as tables from "../../src/db/schema.ts";
import { COMPLETION_HISTORY_PAGE_SIZE } from "../../src/domain/completion-history.ts";
import { privateId } from "../../src/domain/private-workspace.ts";
import { randomId } from "../../src/domain/random-id.ts";
import { DAILY_RRULE } from "../../src/domain/recurrence.ts";
import { scanTick } from "../../src/server/notifications/scheduler.ts";
import { mutators } from "../../src/zero/mutators.ts";
import { queries } from "../../src/zero/queries.ts";
import { schema, zql } from "../../src/zero/schema.gen.ts";
import { withZeroUserContext } from "../../src/zero/task-activation.ts";
import {
	actor,
	admin,
	denied,
	edit,
	invalid,
	missingTask,
	outcome,
	push,
	request,
	runtime,
	space,
	storedTask,
} from "./private-workspace-write-fixture.ts";

const DAY = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function setup() {
	const owner = await actor();
	const w = await space(owner.userId, [1, 2]);
	const tasks = await w.list("tasks");
	const habits = await w.list("habits");
	const addTask = (listId = tasks.id, priority = 3, dueAt?: number) =>
		w.task(listId).then((row) => ({ ...row, priority, dueAt }));
	expect(
		await push(
			owner.token,
			edit("privateList.create", tasks),
			edit("privateList.create", habits),
		),
	).toEqual([{}, {}]);
	return { ...owner, tasks, habits, w, addTask };
}

// Most tasks here do not repeat.
const once = { occurrence: null };

async function points(userId: string) {
	const {
		rows: [karma],
	} = await admin.query("select points from karma where user_id = $1", [
		userId,
	]);
	return karma?.points ?? 0;
}

async function awards(userId: string) {
	return (
		await admin.query(
			"select id, task_id, date, delta, reason from karma_event where user_id = $1 order by date, delta, id",
			[userId],
		)
	).rows;
}

async function history(taskId: string) {
	return (
		await admin.query(
			"select * from task_completion_event where task_id = $1 order by recorded_at, id",
			[taskId],
		)
	).rows;
}

test("complete, reopen and delete use the original private award under concurrent pushes", async () => {
	const { userId, token, w, addTask } = await setup();
	const task = await addTask();
	const ref = w.timedRef(task.id, 1);
	expect(await push(token, edit("privateTask.create", task))).toEqual([{}]);
	const complete = edit("privateTask.complete", { ...ref, ...once });
	expect(
		await Promise.all([push(token, complete), push(token, complete)]),
	).toEqual([[{}], [{}]]);
	expect(await points(userId)).toBe(9);
	expect(await history(task.id)).toMatchObject([
		{ action: "complete", before_done: false, after_done: true },
	]);
	const [first] = await awards(userId);
	expect(privateId(first.id)).toBe(true);
	expect(first).toMatchObject({
		task_id: task.id,
		delta: 9,
		reason: "task_complete",
	});

	expect(
		await push(token, edit("privateTask.update", { ...ref, priority: 1 })),
	).toEqual([{}]);
	const reopen = edit("privateTask.update", {
		...ref,
		actedAt: ref.actedAt + 1,
		done: false,
	});
	expect(await Promise.all([push(token, reopen), push(token, reopen)])).toEqual(
		[[{}], [{}]],
	);
	expect(await points(userId)).toBe(0);
	expect(await awards(userId)).toEqual([]);
	expect(await storedTask(task.id)).toMatchObject({
		done: false,
		completed_at: null,
	});
	expect(await history(task.id)).toMatchObject([
		{ action: "complete" },
		{ action: "reopen", before_done: true, after_done: false },
	]);

	expect(
		await push(token, complete, edit("privateTask.delete", w.ref(task.id, 1))),
	).toEqual([{}, {}]);
	expect(await storedTask(task.id)).toBeUndefined();
	expect(await points(userId)).toBe(6);
	const ledger = await awards(userId);
	expect(ledger).toMatchObject([
		{ task_id: null, delta: 6, reason: "task_complete" },
	]);
	expect(privateId(ledger[0].id)).toBe(true);
	expect(await history(task.id)).toEqual([]);
	const db = zeroNodePg(schema, runtime);
	const ctx = { id: userId };
	expect(
		await db.run(queries.privateKarmaEvents.mine.fn({ ctx, args: undefined })),
	).toMatchObject([{ id: ledger[0].id, delta: 6, reason: "task_complete" }]);
	expect(
		await db.run(queries.karmaEvents.mine.fn({ ctx, args: undefined })),
	).toEqual([]);
	const other = await actor();
	expect(
		await db.run(
			queries.privateKarmaEvents.mine.fn({
				ctx: { id: other.userId },
				args: undefined,
			}),
		),
	).toEqual([]);
});

test("replayed completion and skip keep fixed and relative month ends and the caller's day", async () => {
	const { userId, token, w, addTask, tasks, habits } = await setup();
	const actedAt = Date.parse("2026-01-31T00:01:00Z");
	const fixed = await addTask(tasks.id, 3, actedAt);
	const relative = await addTask(tasks.id, 3, actedAt);
	const one = await addTask();
	const habit = await addTask(habits.id);
	const habitActedAt = Date.now() - 3 * DAY;
	const previousDay = utcDay(habitActedAt - DAY);
	const habitDay = utcDay(habitActedAt);
	const rows = [
		...[fixed, relative, one].map((row) => ({ ...row, actedAt })),
		{ ...habit, actedAt: habitActedAt },
	];
	const ref = (id: string) => ({ ...w.ref(id), actedAt });
	const rrule = "FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31";
	const registry = defineMutators(mutators, {
		fixture: {
			seed: defineMutator(async ({ tx }) => {
				await tx.mutate.workspace.insert({
					id: w.workspaceId,
					ownerId: userId,
					kind: "shared",
					name: "fixture",
				});
				await tx.mutate.membership.insert({
					id: w.workspaceId,
					workspaceId: w.workspaceId,
					userId,
					role: "owner",
				});
				await tx.mutate.userPref.insert({
					id: userId,
					timezone: "America/Los_Angeles",
					theme: null,
					locale: null,
				});
			}),
		},
	});
	await admin.query(
		"insert into user_pref (id, timezone) values ($1, 'America/Los_Angeles')",
		[userId],
	);
	const zero = new Zero<typeof schema>({
		cacheURL: null,
		context: { id: userId },
		kvStore: "mem",
		logLevel: "error",
		logSink: { log() {} },
		storageKey: randomId(),
		mutators: registry,
		schema,
		userID: userId,
	});

	const prepare = [
		mutators.privateTask.update({ ...ref(fixed.id), rrule }),
		mutators.privateTask.update({
			...ref(relative.id),
			rrule,
			recurrenceRelative: true,
		}),
	];
	const rolling = {
		workspaceId: w.workspaceId,
		keyVersion: 1,
		habitId: habit.id,
		actedAt: habitActedAt,
	};
	const first = { consumed: 0, start: actedAt };
	const second = { consumed: 1, start: actedAt };
	const changes = [
		mutators.privateTask.complete({ ...ref(fixed.id), occurrence: first }),
		mutators.privateTask.skipOccurrence({
			...ref(fixed.id),
			actedAt: actedAt + 1,
			occurrence: second,
		}),
		mutators.privateTask.complete({ ...ref(relative.id), occurrence: first }),
		mutators.privateTask.complete({
			...ref(relative.id),
			actedAt: actedAt + 60_000,
			occurrence: second,
		}),
		mutators.privateTask.complete({ ...ref(one.id), ...once }),
		mutators.privateTask.update({ ...ref(one.id), priority: 0 }),
		mutators.privateTask.update({ ...ref(one.id), done: false }),
		mutators.privateHabit.log({
			...rolling,
			date: previousDay,
			status: "done",
		}),
		mutators.privateHabit.unlog({ ...rolling, date: previousDay }),
		mutators.privateHabit.log({
			...rolling,
			date: habitDay,
			status: "done",
		}),
	];
	try {
		const results = [
			registry.fixture.seed(),
			mutators.privateList.create({ ...tasks, kind: "tasks" }),
			mutators.privateList.create({ ...habits, kind: "habits" }),
			...rows.map((row) => mutators.privateTask.create(row)),
			...prepare,
			...changes,
		];
		for (const request of results)
			expect(await zero.mutate(request).client).toEqual({ type: "success" });
		const readPoints = async () => (await zero.run(zql.karma.one()))?.points;
		const readDues = async () =>
			Promise.all(
				[fixed, relative].map(
					async ({ id }) =>
						(await zero.run(zql.task.where("id", id).one()))?.dueAt,
				),
			);
		const optimisticLedger = (
			await zero.run(
				zql.karmaEvent.orderBy("date", "asc").orderBy("delta", "asc"),
			)
		).map(({ date, delta, reason }) => ({ date, delta, reason }));
		expect(await readPoints()).toBe(34);
		expect(await readDues()).toEqual([
			Date.parse("2026-05-31T00:01:00Z"),
			Date.parse("2026-02-28T00:02:00Z"),
		]);
		const serverEdits = [
			...rows.map((row) => edit("privateTask.create", row)),
			...[...prepare, ...changes].map(({ mutator, args }) =>
				edit(mutator.mutatorName, args),
			),
		];
		const batch = request(token, serverEdits);
		expect(await outcome(batch, serverEdits.length)).toEqual(
			serverEdits.map(() => ({})),
		);
		const duplicate = await batch.replay();
		expect(duplicate.status).toBe(200);
		expect(await duplicate.json()).toMatchObject({ kind: "MutateResponse" });

		expect(await points(userId)).toBe(await readPoints());
		expect(
			await Promise.all(
				[fixed, relative].map(async ({ id }) =>
					(await storedTask(id)).due_at.getTime(),
				),
			),
		).toEqual(await readDues());
		expect(
			(await awards(userId)).map(({ date, delta, reason }) => ({
				date,
				delta,
				reason,
			})),
		).toEqual(optimisticLedger);
		expect(
			optimisticLedger.filter(({ reason }) => reason === "task_complete"),
		).toEqual([
			{ date: "2026-01-30", delta: 9, reason: "task_complete" },
			{ date: "2026-01-30", delta: 9, reason: "task_complete" },
			{ date: "2026-01-30", delta: 9, reason: "task_complete" },
		]);
		expect(await history(fixed.id)).toMatchObject([
			{ action: "complete" },
			{ action: "skip" },
		]);
		expect(await history(habit.id)).toMatchObject([
			{ action: "habit_set", habit_date: previousDay },
			{ action: "habit_unlog", habit_date: previousDay },
			{ action: "habit_set", habit_date: habitDay },
		]);
		await scanTick(drizzle(runtime, { schema: tables }), { now: new Date() });
		for (const table of [
			"notification_outbox",
			"reminder_state",
			"focus_session",
			"task_notification_activation",
			"task_notification_recipient",
		])
			expect(
				(await admin.query(`select count(*)::int as count from ${table}`)).rows,
			).toEqual([{ count: 0 }]);
	} finally {
		await zero.close();
	}
});

test.each([
	["fast", () => Date.now() + 2 * DAY],
	["before the floor", () => 0],
])("a device clock %s uses receipt time for repeats and habit anchors", async (_case, deviceTime) => {
	const { token, w, addTask, habits } = await setup();
	const task = await addTask();
	const habit = await addTask(habits.id);
	const startedAt = Date.now();
	const actedAt = deviceTime();
	const ref = { ...w.ref(task.id), actedAt };
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.create", { ...habit, actedAt }),
			edit("privateTask.update", {
				...ref,
				rrule: DAILY_RRULE,
				recurrenceRelative: true,
			}),
			edit("privateTask.complete", {
				...ref,
				occurrence: { consumed: 0, start: null },
			}),
		),
	).toEqual([{}, {}, {}, {}]);
	const [event] = await history(task.id);
	expect(event).toMatchObject({ action: "complete", after_done: false });
	expect(event.recorded_at.getTime()).toBeGreaterThanOrEqual(startedAt);
	expect(event.recorded_at.getTime()).toBeLessThanOrEqual(Date.now());
	const row = await storedTask(task.id);
	expect(row.due_at.getTime()).toBe(event.recorded_at.getTime() + DAY);
	const habitRow = await storedTask(habit.id);
	expect(habitRow.recurrence_anchor_at).toEqual(habitRow.created_at);
});

test.each([
	["privateTask.complete", "privateTask.skipOccurrence"],
	["privateTask.skipOccurrence", "privateTask.complete"],
])("a late edit after %s keeps the latest relative due date", async (newer, older) => {
	const { userId, token, w, addTask } = await setup();
	const latestAt = Date.now() - 60_000;
	const earlierAt = latestAt - 3 * DAY;
	const task = await addTask(undefined, 3, earlierAt);
	const ref = w.ref(task.id);
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.update", {
				...ref,
				actedAt: earlierAt,
				rrule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=MO",
				recurrenceRelative: true,
			}),
		),
	).toEqual([{}, {}]);
	const expectedDue = new Date(latestAt + 7 * DAY);
	for (const [operation, actedAt, consumed] of [
		[newer, latestAt, 1],
		[older, earlierAt, 2],
		[older, earlierAt - DAY, 3],
	] as const) {
		// Each push uses a different Zero client and client group.
		const occurrence = { consumed: consumed - 1, start: earlierAt };
		expect(
			await push(token, edit(operation, { ...ref, actedAt, occurrence })),
		).toEqual([{}]);
		expect(await storedTask(task.id)).toMatchObject({
			due_at: expectedDue,
			recurrence_consumed: consumed,
		});
	}
	const action = newer === "privateTask.complete" ? "complete" : "skip";
	expect(
		(await history(task.id)).map(({ recorded_at }) => recorded_at.getTime()),
	).toEqual([earlierAt - DAY, earlierAt, latestAt]);
	const db = zeroNodePg(schema, runtime);
	expect(
		await db.transaction((tx) =>
			withZeroUserContext(tx, userId, () =>
				tx.run(
					queries.privateTaskCompletionEvents.latest.fn({
						ctx: { id: userId },
						args: { taskId: task.id, habitDate: null },
					}),
				),
			),
		),
	).toMatchObject([
		{ action, recordedAt: latestAt, afterDueAt: expectedDue.getTime() },
	]);
});

describe.each([
	["privateTask.complete", "complete", 9],
	["privateTask.skipOccurrence", "skip", 0],
])("%s is for the occurrence the user saw", (name, action, karma) => {
	// Five days late, so a fixed rule has more than one occurrence to catch up.
	const dueAt = Date.now() - 5 * DAY;

	async function repeating(schedule: object) {
		const base = await setup();
		const task = await base.addTask();
		const act = (occurrence: object, actedAt = Date.now()) =>
			edit(name, { ...base.w.ref(task.id), actedAt, occurrence });
		const change = (patch: object, actedAt = Date.now()) =>
			edit("privateTask.update", { ...base.w.ref(task.id), actedAt, ...patch });
		expect(
			await push(
				base.token,
				edit("privateTask.create", task),
				change({ rrule: DAILY_RRULE, ...schedule }),
			),
		).toEqual([{}, {}]);
		const state = async () => {
			const { recurrence_consumed, due_at } = await storedTask(task.id);
			return {
				consumed: recurrence_consumed,
				dueAt: due_at?.getTime() ?? null,
				points: await points(base.userId),
				actions: (await history(task.id)).map((row) => row.action),
			};
		};
		return { ...base, taskId: task.id, act, change, state };
	}

	test.each([
		["fixed", false],
		["relative", true],
	])("two devices use up one %s occurrence once", async (_, recurrenceRelative) => {
		const { token, act, state } = await repeating({
			dueAt,
			recurrenceRelative,
		});
		const first = act({ consumed: 0, start: dueAt });
		const second = act({ consumed: 1, start: dueAt });
		expect(await Promise.all([push(token, first), push(token, first)])).toEqual(
			[[{}], [{}]],
		);
		const once = await state();
		expect(once).toMatchObject({
			consumed: 1,
			points: karma,
			actions: [action],
		});
		if (!recurrenceRelative) expect(once.dueAt).toBe(dueAt + DAY);

		// A third device was offline and did the first two.
		expect(await push(token, first, second)).toEqual([{}, {}]);
		const twice = await state();
		expect(twice).toMatchObject({
			consumed: 2,
			points: 2 * karma,
			actions: [action, action],
		});
		if (!recurrenceRelative) expect(twice.dueAt).toBe(dueAt + 2 * DAY);
	});

	test.each([
		["fixed", "fast", false, () => Date.now() + 2 * DAY],
		["relative", "fast", true, () => Date.now() + 2 * DAY],
		["fixed", "reset", false, () => 1000],
		["relative", "reset", true, () => 1000],
	])("two offline taps on a %s rule count under a %s clock", async (_, _clock, recurrenceRelative, deviceTime) => {
		const { token, act, change, state, taskId } = await repeating({ dueAt });
		const at = deviceTime();
		expect(
			await push(
				token,
				// Without a due date the series starts at the time of this edit.
				change({ dueAt: null, recurrenceRelative }, at),
				act({ consumed: 0, start: null }, at),
				// By now the user may have set the clock right.
				act({ consumed: 1, start: at }),
			),
		).toEqual([{}, {}, {}]);
		expect(await state()).toMatchObject({
			consumed: 2,
			points: 2 * karma,
			actions: [action, action],
		});
		expect((await storedTask(taskId)).recurrence_anchor_at).toEqual(
			new Date(at),
		);
	});

	test("a tap from a series that began before 2026 is not for a new one", async () => {
		const old = Date.UTC(2025, 11, 31);
		const { token, act, change, state } = await repeating({ dueAt: old });
		const stale = act({ consumed: 1, start: old });
		expect(
			await push(
				token,
				act({ consumed: 0, start: old }),
				change({ dueAt }),
				act({ consumed: 0, start: dueAt }),
			),
		).toEqual([{}, {}, {}]);
		const before = await state();
		expect(before).toMatchObject({ consumed: 1 });
		expect(await push(token, stale)).toEqual([{}]);
		expect(await state()).toEqual(before);
	});

	test.each([
		["another date", { dueAt: dueAt + DAY }],
		["no date", { dueAt: null }],
		["no repeat", { rrule: null }],
	])("a tap from before the change to %s does nothing", async (_, patch) => {
		const { token, act, change, state } = await repeating({ dueAt });
		const old = [0, 1].map((consumed) => act({ consumed, start: dueAt }));
		expect(await push(token, change(patch))).toEqual([{}]);
		const before = await state();
		expect(await push(token, ...old)).toEqual([{}, {}]);
		expect(await state()).toEqual(before);
		if ("rrule" in patch) return;

		// The new series reaches the same count as the old tap.
		const start = patch.dueAt;
		expect(await push(token, act({ consumed: 0, start }))).toEqual([{}]);
		const after = await state();
		expect(after).toMatchObject({ consumed: 1, points: karma });
		expect(await push(token, ...old)).toEqual([{}, {}]);
		expect(await state()).toEqual(after);
	});
});

test("reusing a private task ID in the same millisecond preserves every award", async () => {
	const { userId, token, w, addTask } = await setup();
	const task = await addTask();
	const actedAt = Date.now();
	vi.spyOn(Date, "now").mockReturnValue(actedAt);
	const complete = edit("privateTask.complete", {
		...w.ref(task.id),
		actedAt,
		...once,
	});
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			complete,
			edit("privateTask.delete", w.ref(task.id)),
			edit("privateTask.create", task),
			complete,
			edit("privateTask.delete", w.ref(task.id)),
			edit("privateTask.create", task),
			complete,
		),
	).toEqual([{}, {}, {}, {}, {}, {}, {}, {}]);
	expect(await storedTask(task.id)).toMatchObject({
		completed_at: new Date(actedAt + 2),
	});
	const ledger = await awards(userId);
	expect(ledger).toHaveLength(3);
	expect(new Set(ledger.map(({ id }) => id)).size).toBe(3);
	expect(await points(userId)).toBe(27);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...w.ref(task.id), actedAt, done: false }),
		),
	).toEqual([{}]);
	expect(await points(userId)).toBe(18);
	expect(await awards(userId)).toEqual(
		ledger.filter(({ task_id }) => task_id === null),
	);
});

const cannotReopen = {
	error: "app",
	message: "private task cannot be reopened",
};

test("a finished one-off task needs an explicit reopen when given a repeat rule", async () => {
	const { userId, token, w, addTask } = await setup();
	const task = await addTask();
	const ref = w.timedRef(task.id);
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.complete", { ...ref, ...once }),
		),
	).toEqual([{}, {}]);
	const series = {
		...ref,
		rrule: DAILY_RRULE,
		dueAt: ref.actedAt + DAY,
		recurrenceRelative: true,
	};
	expect(await push(token, edit("privateTask.update", series))).toEqual([
		cannotReopen,
	]);
	expect(
		await push(
			token,
			edit("privateTask.update", {
				...ref,
				dueAt: series.dueAt,
				dueAllDay: true,
				recurrenceRelative: true,
			}),
		),
	).toEqual([{}]);
	expect(await storedTask(task.id)).toMatchObject({
		rrule: null,
		done: true,
		due_at: new Date(series.dueAt),
		due_all_day: true,
		recurrence_relative: true,
	});
	expect(await points(userId)).toBe(9);
	expect(
		await push(token, edit("privateTask.update", { ...series, done: false })),
	).toEqual([{}]);
	expect(await storedTask(task.id)).toMatchObject({
		rrule: DAILY_RRULE,
		done: false,
		completed_at: null,
	});
	expect(await points(userId)).toBe(0);
});

test.each([
	"dueAt",
	"rrule",
	"recurrenceRelative",
] as const)("a finished repeat refuses a bare reopen and reopens when %s changes", async (field) => {
	const { token, w, addTask } = await setup();
	const task = await addTask();
	const ref = w.timedRef(task.id);
	const dueAt = ref.actedAt + DAY;
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.update", { ...ref, rrule: DAILY_RRULE, dueAt }),
		),
	).toEqual([{}, {}]);
	await admin.query(
		"update task set done = true, completed_at = now() where id = $1",
		[task.id],
	);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...ref, done: false }),
			edit("privateTask.update", { ...ref, done: false, dueAllDay: true }),
		),
	).toEqual([cannotReopen, cannotReopen]);
	expect(await storedTask(task.id)).toMatchObject({
		done: true,
		due_all_day: false,
	});
	const changed = {
		dueAt: dueAt + DAY,
		rrule: "FREQ=DAILY;INTERVAL=2",
		recurrenceRelative: true,
	};
	expect(
		await push(
			token,
			edit("privateTask.update", { ...ref, [field]: changed[field] }),
		),
	).toEqual([{}]);
	expect(await storedTask(task.id)).toMatchObject({
		done: false,
		completed_at: null,
	});
});

test("repeating a private habit create retains its stored anchor", async () => {
	const { token, addTask, habits } = await setup();
	const row = await addTask(habits.id);
	const actedAt = Date.now() - 2 * DAY;
	expect(
		await push(token, edit("privateTask.create", { ...row, actedAt })),
	).toEqual([{}]);
	expect(await push(token, edit("privateTask.create", row))).toEqual([{}]);
	expect(await storedTask(row.id)).toMatchObject({
		recurrence_anchor_at: new Date(actedAt),
		recurrence_consumed: 0,
	});
});

test("private relative recurrence refuses consumption beyond the database integer range", async () => {
	const { userId, token, w, addTask } = await setup();
	const task = await addTask();
	const ref = w.timedRef(task.id);
	const dueAt = ref.actedAt + DAY;
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.update", {
				...ref,
				rrule: DAILY_RRULE,
				recurrenceRelative: true,
				dueAt,
			}),
		),
	).toEqual([{}, {}]);
	await admin.query(
		"update task set recurrence_consumed = 2147483647 where id = $1",
		[task.id],
	);
	const occurrence = { consumed: 2_147_483_647, start: dueAt };
	expect(
		await push(token, edit("privateTask.complete", { ...ref, occurrence })),
	).toEqual([{ error: "app", message: "private task has no next occurrence" }]);
	expect(await storedTask(task.id)).toMatchObject({
		due_at: new Date(dueAt),
		recurrence_consumed: 2_147_483_647,
	});
	expect(await history(task.id)).toEqual([]);
	expect(await points(userId)).toBe(0);
});

test("old offline habit logs are accepted without bypassing the server award window", async () => {
	const { userId, token, w, addTask, habits } = await setup();
	const habit = await addTask(habits.id);
	const actedAt = Date.now() - 31 * DAY;
	const occurrence = {
		workspaceId: w.workspaceId,
		keyVersion: 2,
		habitId: habit.id,
		actedAt,
		date: utcDay(actedAt),
	};
	expect(
		await push(
			token,
			edit("privateTask.create", { ...habit, actedAt }),
			edit("privateHabit.log", { ...occurrence, status: "done" }),
		),
	).toEqual([{}, {}]);
	const row = await storedTask(habit.id);
	expect(row.recurrence_anchor_at.getTime()).toBe(actedAt);
	expect(
		(
			await admin.query(
				"select status, karma_delta from habit_log where habit_id = $1",
				[habit.id],
			)
		).rows,
	).toEqual([{ status: "done", karma_delta: 0 }]);
	expect(await push(token, edit("privateHabit.unlog", occurrence))).toEqual([
		{},
	]);
	expect(await history(habit.id)).toMatchObject([
		{ action: "habit_set", habit_date: occurrence.date },
		{ action: "habit_unlog", habit_date: occurrence.date },
	]);
	expect(await points(userId)).toBe(0);
	expect(await awards(userId)).toEqual([]);
});

test("habit changes award once and compensate stored points through concurrent transitions", async () => {
	const { userId, token, w, addTask, habits } = await setup();
	const habit = await addTask(habits.id);
	expect(await push(token, edit("privateTask.create", habit))).toEqual([{}]);
	const date = new Date().toISOString().slice(0, 10);
	const occurrence = {
		workspaceId: w.workspaceId,
		keyVersion: 2,
		habitId: habit.id,
		actedAt: Date.now(),
		date,
	};
	const done = edit("privateHabit.log", { ...occurrence, status: "done" });
	const skipped = edit("privateHabit.log", {
		...occurrence,
		status: "skipped",
	});
	const unlog = edit("privateHabit.unlog", occurrence);
	expect(await Promise.all([push(token, done), push(token, done)])).toEqual([
		[{}],
		[{}],
	]);
	const {
		rows: [log],
	} = await admin.query("select * from habit_log where habit_id = $1", [
		habit.id,
	]);
	expect(privateId(log.id)).toBe(true);
	expect(log).toMatchObject({
		karma_delta: 7,
		completed_by: userId,
		date,
		status: "done",
	});
	expect(await points(userId)).toBe(7);
	expect(
		await push(
			token,
			edit("privateTask.update", { ...w.timedRef(habit.id), priority: 0 }),
		),
	).toEqual([{}]);
	expect(await Promise.all([push(token, skipped), push(token, unlog)])).toEqual(
		[[{}], [{}]],
	);
	expect(await points(userId)).toBe(0);
	expect(await push(token, done)).toEqual([{}]);
	expect(await points(userId)).toBe(3);
	expect(await Promise.all([push(token, unlog), push(token, unlog)])).toEqual([
		[{}],
		[{}],
	]);
	expect(await points(userId)).toBe(0);
	expect(
		(await awards(userId)).map(({ id, task_id, delta, reason }) => {
			expect(privateId(id)).toBe(true);
			expect(task_id).toBeNull();
			return [delta, reason];
		}),
	).toEqual([
		[-7, "habit_undo"],
		[-3, "habit_undo"],
		[3, "habit_done"],
		[7, "habit_done"],
	]);
});

test("private completion history paginates tied records under owner authority", async () => {
	const { userId, token, w, addTask } = await setup();
	const task = await addTask();
	const other = await actor();
	const ref = w.timedRef(task.id);
	expect(await push(token, edit("privateTask.create", task))).toEqual([{}]);
	const changes = Array.from({ length: 51 }, () => [
		edit("privateTask.complete", { ...ref, ...once }),
		edit("privateTask.update", { ...ref, done: false }),
	]).flat();
	expect(await push(token, ...changes)).toEqual(changes.map(() => ({})));
	const db = zeroNodePg(schema, runtime);
	const page = (
		id: string,
		cursor: { recordedAt: number; id: string } | null,
		scope = "private",
	) =>
		db.transaction((tx) =>
			withZeroUserContext(tx, id, () => {
				const history =
					scope === "private"
						? queries.privateTaskCompletionEvents
						: queries.taskCompletionEvents;
				return tx.run(
					history.page.fn({ ctx: { id }, args: { taskId: task.id, cursor } }),
				);
			}),
		);

	const first = await page(userId, null);
	expect(first).toHaveLength(COMPLETION_HISTORY_PAGE_SIZE);
	const edge = first.at(-1);
	if (!edge) throw new Error("Missing history page boundary");
	const second = await page(userId, {
		recordedAt: edge.recordedAt,
		id: edge.id,
	});
	expect(second).toHaveLength(2);
	const all = [...first, ...second];
	expect(new Set(all.map(({ id }) => id)).size).toBe(102);
	expect(all.every(({ recordedAt }) => recordedAt === ref.actedAt)).toBe(true);
	expect(all.map(({ id }) => id)).toEqual(
		all
			.map(({ id }) => id)
			.sort()
			.reverse(),
	);
	expect(
		await db.transaction((tx) =>
			withZeroUserContext(tx, userId, () =>
				tx.run(
					queries.privateTaskCompletionEvents.latest.fn({
						ctx: { id: userId },
						args: { taskId: task.id, habitDate: null },
					}),
				),
			),
		),
	).toEqual(first.slice(0, 1));
	expect(await page(other.userId, null)).toEqual([]);
	expect(await page(userId, null, "standard")).toEqual([]);
});

test("strict completion arguments and private gates reject malformed, foreign, and native calls", async () => {
	const { userId, token, w, addTask, habits } = await setup();
	const task = await addTask();
	const habit = await addTask(habits.id);
	const foreign = await space(userId);
	const other = await actor();
	const canary = "submitted-private-value";
	const first = { consumed: 0, start: null };
	const date = new Date().toISOString().slice(0, 10);
	const occurrence = {
		workspaceId: w.workspaceId,
		keyVersion: 2,
		habitId: habit.id,
		actedAt: Date.now(),
		date,
	};
	expect(
		await push(
			token,
			edit("privateTask.create", task),
			edit("privateTask.create", habit),
		),
	).toEqual([{}, {}]);
	const results = await push(
		token,
		edit("privateTask.complete", { ...w.ref(task.id), ...once }),
		edit("privateTask.complete", { ...w.ref(task.id), ...once, actedAt: 0.5 }),
		edit("privateTask.delete", w.timedRef(task.id)),
		edit("privateTask.complete", {
			...w.timedRef(task.id),
			...once,
			completedAt: Date.now(),
		}),
		edit("privateTask.complete", {
			...w.timedRef(task.id),
			...once,
			notes: canary,
		}),
		edit("privateTask.skipOccurrence", {
			...w.timedRef(canary),
			occurrence: first,
		}),
		edit("privateTask.complete", w.timedRef(task.id)),
		edit("privateTask.skipOccurrence", w.timedRef(task.id)),
		edit("privateTask.skipOccurrence", { ...w.timedRef(task.id), ...once }),
		...[
			{ consumed: 0 },
			{ consumed: -1, start: null },
			{ consumed: 0.5, start: null },
			{ consumed: 0, start: canary },
			{ ...first, more: canary },
		].map((occurrence) =>
			edit("privateTask.complete", { ...w.timedRef(task.id), occurrence }),
		),
		edit("privateHabit.log", {
			...occurrence,
			date: "0000-01-01",
			status: "done",
		}),
		edit("privateHabit.log", {
			...occurrence,
			date: "2026-02-29",
			status: "done",
		}),
		edit("privateHabit.unlog", { ...occurrence, habitId: canary }),
		edit("privateTask.complete", { ...foreign.timedRef(task.id), ...once }),
	);
	expect(results).toEqual([...Array(17).fill(invalid), missingTask]);
	expect(JSON.stringify(results)).not.toContain(canary);
	expect(
		await push(
			other.token,
			edit("privateTask.complete", { ...w.timedRef(task.id), ...once }),
		),
	).toEqual([denied]);
	const native = await actor("native");
	expect(
		await push(
			native.token,
			edit("privateTask.complete", { ...w.timedRef(task.id), ...once }),
			edit("userPref.set", { timezone: "America/Los_Angeles" }),
			edit("privateTask.skipOccurrence", {
				...w.timedRef(task.id),
				occurrence: first,
			}),
			edit("privateHabit.log", { ...occurrence, status: "done" }),
			edit("privateHabit.unlog", occurrence),
		),
	).toEqual([denied, {}, denied, denied, denied]);
	expect(
		(
			await admin.query("select timezone from user_pref where id = $1", [
				native.userId,
			])
		).rows,
	).toEqual([{ timezone: "America/Los_Angeles" }]);
	expect(await history(task.id)).toEqual([]);
	expect(await history(habit.id)).toEqual([]);
	expect(await awards(userId)).toEqual([]);
	expect(
		(await admin.query("select count(*)::int as count from refused_edit")).rows,
	).toEqual([{ count: 0 }]);
});
