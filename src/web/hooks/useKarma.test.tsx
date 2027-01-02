import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { newPrivateId } from "../../domain/private-workspace.ts";
import type { Karma, KarmaEvent } from "../../zero/schema.gen.ts";
import { PrivateKarmaEventsProvider, useKarma } from "./useKarma.ts";

const useQuery = vi.hoisted(() => vi.fn());
vi.mock("@rocicorp/zero/react", () => ({ useQuery }));

const aggregate: Karma = {
	userId: "owner",
	points: 15,
	level: 1,
	updatedAt: 12,
};
const standardEvent: KarmaEvent = {
	id: "standard",
	userId: "owner",
	reason: "task_complete",
	date: "2026-01-03",
	delta: 6,
	createdAt: 10,
};
const privateEvent: KarmaEvent = {
	...standardEvent,
	id: newPrivateId(),
	delta: 9,
	createdAt: 12,
};

it.each([
	[undefined, false],
	["karma.mine", true],
	["karmaEvents.mine", true],
	["privateKarmaEvents.mine", true],
])("merges each ledger once and reports loading for %s", (pending, loading) => {
	const rows = {
		"karma.mine": [aggregate],
		"karmaEvents.mine": [standardEvent],
		"privateKarmaEvents.mine": [privateEvent],
	};
	useQuery.mockImplementation(({ query }) => {
		const name = query.queryName as keyof typeof rows;
		expect(rows).toHaveProperty(name);
		return [rows[name], { type: pending === name ? "unknown" : "complete" }];
	});
	const read = vi.fn();
	function Probe() {
		read(useKarma());
		return null;
	}
	renderToStaticMarkup(
		<PrivateKarmaEventsProvider>
			<Probe />
		</PrivateKarmaEventsProvider>,
	);
	expect(read).toHaveBeenCalledExactlyOnceWith({
		karma: aggregate,
		events: [standardEvent, privateEvent],
		loading,
	});
});
