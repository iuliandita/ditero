const EARLIEST_ACTION_AT = Date.UTC(2026, 0, 1);

// Whether the server takes a device's clock reading as it is.
export function plausibleActionTime(at: number, now: number): boolean {
	return at >= EARLIEST_ACTION_AT && at <= now + 5 * 60_000;
}

// The occurrence of a repeating task that an action is for, or null if the task
// does not repeat. Each completion and skip adds one to `consumed`. A changed
// schedule sets it back to zero, so `start` tells the two series apart.
export type Occurrence = { consumed: number; start: number | null } | null;

type Schedule = {
	rrule?: string | null;
	dueAt?: number | null;
	recurrenceAnchorAt?: number | null;
	recurrenceConsumed?: number | null;
};

export function occurrenceOf(task: Schedule): Occurrence {
	if (task.rrule == null) return null;
	const consumed = task.recurrenceConsumed ?? 0;
	// A series starts at its due date. Without one, the anchor is a clock reading
	// that the server may replace, so the first occurrence says null instead.
	const start = consumed === 0 ? task.dueAt : task.recurrenceAnchorAt;
	// Far-off dates can come back from PostgreSQL with a fraction.
	return { consumed, start: start == null ? null : Math.round(start) };
}

export function isCurrentOccurrence(
	task: Schedule,
	seen: Occurrence,
	now: number,
): boolean {
	const current = occurrenceOf(task);
	if (!seen || !current) return seen === current;
	if (seen.consumed !== current.consumed) return false;
	if (seen.start === null || current.start === null)
		return seen.start === current.start;
	return (
		Math.abs(seen.start - current.start) < 2 ||
		// The anchor may come from a clock the server did not accept. Then only the
		// count is left to compare.
		(seen.consumed > 0 && !plausibleActionTime(seen.start, now))
	);
}
