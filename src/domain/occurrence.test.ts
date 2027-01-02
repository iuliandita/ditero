import { expect, it } from "vitest";
import { isCurrentOccurrence, occurrenceOf } from "./occurrence.ts";

const now = Date.UTC(2027, 0, 10);
const day = 86_400_000;
const task = (
	recurrenceConsumed: number | null,
	dueAt: number | null,
	recurrenceAnchorAt: number | null,
	rrule: string | null = "FREQ=DAILY;INTERVAL=1",
) => ({ rrule, dueAt, recurrenceAnchorAt, recurrenceConsumed });
const once = task(null, now, null, null);

it.each([
	["a task that does not repeat", once, null],
	[
		"the first, by its due date",
		task(0, now, now),
		{ consumed: 0, start: now },
	],
	[
		"the first without a due date, not by the clock",
		task(0, null, now),
		{ consumed: 0, start: null },
	],
	[
		"a later one, by where the series began",
		task(3, now + day, now),
		{ consumed: 3, start: now },
	],
	[
		"a far-off one read back with a fraction",
		task(0, now + 0.9990234375, now),
		{ consumed: 0, start: now + 1 },
	],
])("names %s", (_, row, expected) => {
	expect(occurrenceOf(row)).toEqual(expected);
});

const fast = now + 2 * day;
it.each([
	["the same one", task(2, now, now), task(2, now + day, now), true],
	["one already done", task(1, now, now), task(2, now, now), false],
	["one not reached yet", task(3, now, now), task(2, now, now), false],
	[
		"a first one moved to another day",
		task(0, now, now),
		task(0, fast, fast),
		false,
	],
	[
		"a first one that got a due date",
		task(0, null, now),
		task(0, now, now),
		false,
	],
	[
		"the same count in a new series",
		task(2, now, now),
		task(2, now, now - day),
		false,
	],
	[
		"a first one without a due date, whenever the rule was set",
		task(0, null, fast),
		task(0, null, now),
		true,
	],
	[
		"the same count after a start before 2026",
		task(1, now, now),
		task(1, Date.UTC(2025, 11, 31), Date.UTC(2025, 11, 31)),
		false,
	],
	[
		"the same count after a start in the future",
		task(1, now, now),
		task(1, fast, fast),
		false,
	],
	["one that stopped repeating", task(1, now, now), once, false],
	["one that began to repeat", once, task(0, now, now), false],
	[
		"one that never repeats, due another day",
		once,
		{ ...once, dueAt: fast },
		true,
	],
])("matches %s as it should", (_, seen, stored, expected) => {
	expect(isCurrentOccurrence(stored, occurrenceOf(seen))).toBe(expected);
});
