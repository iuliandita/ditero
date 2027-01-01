import { useQuery } from "@rocicorp/zero/react";
import {
	createContext,
	createElement,
	type PropsWithChildren,
	useContext,
} from "react";
import { queries } from "../../zero/queries.ts";
import type { Karma, KarmaEvent } from "../../zero/schema.gen.ts";

const PrivateLedger = createContext<{
	events?: readonly KarmaEvent[];
	loading: boolean;
}>({ loading: false });

// Keep the ledger in the replica while the account is open, including when
// the Karma panel is closed and a task is reopened elsewhere.
export function PrivateKarmaEventsProvider({ children }: PropsWithChildren) {
	useQuery(queries.karma.mine());
	const [events, details] = useQuery(queries.privateKarmaEvents.mine());
	return createElement(
		PrivateLedger.Provider,
		{ value: { events, loading: details.type !== "complete" } },
		children,
	);
}

// One aggregate and two disjoint parts of the caller's ledger.
export function useKarma(): {
	karma: Karma | undefined;
	events: KarmaEvent[];
	loading: boolean;
} {
	const [karmaRows, karmaDetails] = useQuery(queries.karma.mine());
	const [events, eventsDetails] = useQuery(queries.karmaEvents.mine());
	const privateLedger = useContext(PrivateLedger);
	return {
		karma: karmaRows[0],
		events: privateLedger.events
			? [...events, ...privateLedger.events]
			: events,
		loading:
			karmaDetails.type !== "complete" ||
			eventsDetails.type !== "complete" ||
			privateLedger.loading,
	};
}
