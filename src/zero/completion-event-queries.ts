import type { Query } from "@rocicorp/zero";
import { z } from "zod";
import { COMPLETION_HISTORY_PAGE_SIZE } from "../domain/completion-history.ts";
import type { Schema } from "./schema.gen.ts";

type CompletionEvents = Query<"taskCompletionEvent", Schema>;

export const completionRecordedAt = z
	.number()
	.int()
	.min(-210_866_803_200_000)
	.max(8_640_000_000_000_000);

function ordered(events: CompletionEvents) {
	return events.orderBy("recordedAt", "desc").orderBy("id", "desc");
}

export function latestCompletionEvent(
	events: CompletionEvents,
	habitDate: string | null,
) {
	const latest =
		habitDate === null
			? events.where("habitDate", "IS", null)
			: events.where("habitDate", habitDate);
	return ordered(latest).limit(1).related("actor");
}

export function pageCompletionEvents(
	events: CompletionEvents,
	cursor: { recordedAt: number; id: string } | null,
) {
	const page = cursor
		? events.where(({ or, and, cmp }) =>
				or(
					cmp("recordedAt", "<", cursor.recordedAt),
					and(
						cmp("recordedAt", "=", cursor.recordedAt),
						cmp("id", "<", cursor.id),
					),
				),
			)
		: events;
	return ordered(page).limit(COMPLETION_HISTORY_PAGE_SIZE).related("actor");
}
