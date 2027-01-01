import { defineMutator, defineMutators, Zero } from "@rocicorp/zero";
import { zeroNodePg } from "@rocicorp/zero/server/adapters/pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, test, vi } from "vitest";
import * as tables from "../../src/db/schema.ts";
import { COMPLETION_HISTORY_PAGE_SIZE } from "../../src/domain/completion-history.ts";
import { privateId } from "../../src/domain/private-workspace.ts";
import { randomId } from "../../src/domain/random-id.ts";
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
	const ref = w.ref(task.id, 1);
	expect(await push(token, edit("privateTask.create", task))).toEqual([{}]);
	const complete = edit("privateTask.complete", ref);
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
	const reopen = edit("privateTask.update", { ...ref, done: false });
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

	expect(await push(token, complete, edit("privateTask.delete", ref))).toEqual([
		{},
		{},
	]);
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
	const queuedAt = Date.parse("2026-01-31T00:01:00Z");
	const fixed = await addTask(tasks.id, 3, queuedAt);
	const relative = await addTask(tasks.id, 3, queuedAt);
	const one = await addTask();
	const habit = await addTask(habits.id);
	const rows = [fixed, relative, one, habit];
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
		mutators.privateTask.update({ ...w.ref(fixed.id), rrule }),
		mutators.privateTask.update({
			...w.ref(relative.id),
			rrule,
			recurrenceRelative: true,
		}),
	];
	const rolling = {
		workspaceId: w.workspaceId,
		keyVersion: 1,
		habitId: habit.id,
	};
	const changes = [
		mutators.privateTask.complete(w.ref(fixed.id)),
		mutators.privateTask.skipOccurrence(w.ref(fixed.id)),
		mutators.privateTask.complete(w.ref(relative.id)),
		mutators.privateTask.complete(w.ref(one.id)),
		mutators.privateTask.update({ ...w.ref(one.id), priority: 0 }),
		mutators.privateTask.update({ ...w.ref(one.id), done: false }),
		mutators.privateHabit.log({
			...rolling,
			date: "2026-01-29",
			status: "done",
		}),
		mutators.privateHabit.unlog({ ...rolling, date: "2026-01-29" }),
		mutators.privateHabit.log({
			...rolling,
			date: "2026-01-30",
			status: "done",
		}),
	];
	try {
		const clock = vi.spyOn(Date, "now").mockReturnValue(queuedAt);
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
		} finally {
			clock.mockRestore();
		}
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
		expect(await readPoints()).toBe(25);
		expect(await readDues()).toEqual([
			Date.parse("2026-05-31T00:01:00Z"),
			Date.parse("2026-02-28T00:01:00Z"),
		]);
		const serverEdits = [
			...rows.map((row) => edit("privateTask.create", row)),
			...[...prepare, ...changes].map(({ mutator, args }) =>
				edit(mutator.mutatorName, args),
			),
		].map((call) => ({ ...call, timestamp: queuedAt }));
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
		]);
		expect(await history(fixed.id)).toMatchObject([
			{ action: "complete" },
			{ action: "skip" },
		]);
		expect(await history(habit.id)).toMatchObject([
			{ action: "habit_set", habit_date: "2026-01-29" },
			{ action: "habit_unlog", habit_date: "2026-01-29" },
			{ action: "habit_set", habit_date: "2026-01-30" },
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

test("habit changes award once and compensate stored points through concurrent transitions", async () => {
	const { userId, token, w, addTask, habits } = await setup();
	const habit = await addTask(habits.id);
	expect(await push(token, edit("privateTask.create", habit))).toEqual([{}]);
	const date = new Date().toISOString().slice(0, 10);
	const occurrence = {
		workspaceId: w.workspaceId,
		keyVersion: 2,
		habitId: habit.id,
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
			edit("privateTask.update", { ...w.ref(habit.id), priority: 0 }),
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
	const ref = w.ref(task.id);
	expect(await push(token, edit("privateTask.create", task))).toEqual([{}]);
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	try {
		const changes = Array.from({ length: 51 }, () => [
			edit("privateTask.complete", ref),
			edit("privateTask.update", { ...ref, done: false }),
		]).flat();
		expect(await push(token, ...changes)).toEqual(changes.map(() => ({})));
	} finally {
		clock.mockRestore();
	}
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
	expect(new Set([...first, ...second].map(({ id }) => id)).size).toBe(102);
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
	const date = new Date().toISOString().slice(0, 10);
	const occurrence = {
		workspaceId: w.workspaceId,
		keyVersion: 2,
		habitId: habit.id,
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
		edit("privateTask.complete", {
			...w.ref(task.id),
			completedAt: Date.now(),
		}),
		edit("privateTask.complete", { ...w.ref(task.id), notes: canary }),
		edit("privateTask.skipOccurrence", w.ref(canary)),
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
		edit("privateTask.complete", foreign.ref(task.id)),
	);
	expect(results).toEqual([...Array(6).fill(invalid), missingTask]);
	expect(JSON.stringify(results)).not.toContain(canary);
	expect(
		await push(other.token, edit("privateTask.complete", w.ref(task.id))),
	).toEqual([denied]);
	const native = await actor("native");
	expect(
		await push(
			native.token,
			edit("privateTask.complete", w.ref(task.id)),
			edit("userPref.set", { timezone: "America/Los_Angeles" }),
			edit("privateTask.skipOccurrence", w.ref(task.id)),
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
