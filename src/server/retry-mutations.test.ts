import { handleMutateRequest } from "@rocicorp/zero/server";
import { expect, it } from "vitest";
import { isTransientDatabaseError, retryMutations } from "./retry-mutations.ts";

const deadlock = () =>
	new Error("Failed query", {
		cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
	});

// Fails the first `failures` transactions, then runs them. `connect` fails them
// before the mutator starts.
function push(failures: number, error: () => Error, connect = false) {
	const recorded: unknown[] = [];
	const seen = { transactions: 0, mutator: 0 };
	const provider = {
		async transaction(
			callback: (tx: unknown, hooks: unknown) => Promise<unknown>,
		) {
			const fails = ++seen.transactions <= failures;
			if (fails && connect) throw error();
			const results: unknown[] = [];
			const result = await callback(
				{ fails },
				{
					updateClientMutationID: async () => ({ lastMutationID: 1 }),
					writeMutationResult: async (value: unknown) => results.push(value),
					deleteMutationResults: async () => {},
				},
			);
			recorded.push(...results);
			return result;
		},
	};
	const response = handleMutateRequest({
		dbProvider: retryMutations(provider as never, [0, 0, 0]),
		handler: (transact) =>
			transact(async (tx) => {
				seen.mutator++;
				if ((tx as unknown as { fails: boolean }).fails) throw error();
			}),
		body: {
			clientGroupID: "group",
			mutations: [
				{
					type: "custom",
					id: 1,
					clientID: "client",
					name: "task.rename",
					args: [{}],
					timestamp: 0,
				},
			],
			pushVersion: 1,
			timestamp: 0,
			requestID: "request",
		},
		query: { schema: "zero_0", appID: "zero" },
		userID: "user",
		logLevel: "error",
		logSink: { log: () => {} },
	});
	return { response, recorded, seen };
}

it.each([
	false,
	true,
])("reruns an edit after a temporary error (while connecting: %s)", async (connect) => {
	const { response, recorded, seen } = push(3, deadlock, connect);
	expect(await response).toMatchObject({ mutations: [{ result: {} }] });
	expect(recorded).toEqual([]);
	expect(seen).toEqual({ transactions: 4, mutator: connect ? 1 : 4 });
});

it.each([
	false,
	true,
])("leaves the edit queued when the error persists (while connecting: %s)", async (connect) => {
	// The database recovers just before Zero would record the refusal.
	const { response, recorded } = push(4, deadlock, connect);
	expect(await response).toMatchObject({
		kind: "PushFailed",
		reason: "database",
		mutationIDs: [{ clientID: "client", id: 1 }],
	});
	expect(recorded).toEqual([]);
});

it("still records a real refusal at once", async () => {
	const { response, recorded, seen } = push(1, () => new Error("forbidden"));
	expect(await response).toMatchObject({
		mutations: [{ result: { error: "app" } }],
	});
	expect(recorded).toHaveLength(1);
	expect(seen.mutator).toBe(1);
});

it.each([
	[Object.assign(new Error("x"), { code: "40001" }), true],
	[Object.assign(new Error("x"), { code: "08006" }), true],
	[Object.assign(new Error("x"), { code: "57P01" }), true],
	[Object.assign(new Error("x"), { code: "55P03" }), true],
	[Object.assign(new Error("x"), { code: "ECONNREFUSED" }), true],
	[new Error("Connection terminated unexpectedly"), true],
	[Object.assign(new Error("x"), { code: "23505" }), false],
	[Object.assign(new Error("x"), { code: "57014" }), false],
	[Object.assign(new Error("x"), { code: "08P01" }), false],
	[new Error("list not found"), false],
	["Connection terminated", false],
])("classifies %s as temporary: %s", (error, expected) => {
	expect(isTransientDatabaseError(error)).toBe(expected);
});
