import { handleMutateRequest } from "@rocicorp/zero/server";
import { afterEach, expect, it, vi } from "vitest";
import { ContentLimitError, MutatorError } from "../domain/mutator-error.ts";
import { refusalReason, refusalRecorder } from "./refused-edits.ts";
import { retryMutations } from "./retry-mutations.ts";

afterEach(() => vi.restoreAllMocks());

const TEXT = "the words that must survive";
const sqlError = (code: string) =>
	Object.assign(new Error(`failing row contains (${TEXT})`), { code });

// A database that keeps a transaction's queries only when it commits.
function push({
	mutate,
	insert = () => {},
	name = "task.update",
}: {
	mutate: () => void;
	insert?: () => void;
	name?: string;
}) {
	const results: unknown[] = [];
	const inserts: unknown[][] = [];
	const provider = {
		async transaction(
			callback: (tx: unknown, hooks: unknown) => Promise<unknown>,
		) {
			const mine = { results: [] as unknown[], inserts: [] as unknown[][] };
			const dbTransaction = {
				async query(text: string, values: unknown[] = []) {
					if (text.includes("for no key update")) return [{ id: "user" }];
					if (!text.startsWith("insert into refused_edit")) return [];
					insert();
					mine.inserts.push(values);
					return [];
				},
			};
			const value = await callback(
				{ dbTransaction },
				{
					updateClientMutationID: async () => ({ lastMutationID: 1 }),
					writeMutationResult: async (result: unknown) =>
						mine.results.push(result),
					deleteMutationResults: async () => {},
				},
			);
			results.push(...mine.results);
			inserts.push(...mine.inserts);
			return value;
		},
	};
	const refusals = refusalRecorder(
		provider as never,
		"user",
		(candidate) =>
			["task.update", "task.move", "membership.setRole"].includes(candidate),
		() => false,
	);
	const response = handleMutateRequest({
		dbProvider: retryMutations(refusals.provider, [0, 0, 0]),
		handler: (transact, mutation) => {
			refusals.note(mutation);
			return transact(async () => mutate());
		},
		body: {
			clientGroupID: "group",
			mutations: [
				{
					type: "custom",
					id: 1,
					clientID: "client",
					name,
					args: [{ id: "t", title: TEXT }],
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
	return { response, results, inserts };
}

const deny = () => {
	throw new Error("access denied");
};

it("keeps a refused edit together with the refusal", async () => {
	const { response, results, inserts } = push({ mutate: deny });
	expect(await response).toMatchObject({
		mutations: [{ result: { error: "app" } }],
	});
	expect(results).toHaveLength(1);
	expect(inserts).toHaveLength(1);
	expect(inserts[0]).toContain(JSON.stringify({ title: TEXT }));
	expect(inserts[0]).toContain("denied");
	expect(inserts[0]).not.toContain("access denied");
});

it("keeps nothing for an edit that a retry got accepted", async () => {
	let runs = 0;
	const { response, results, inserts } = push({
		mutate: () => {
			if (++runs < 3) throw sqlError("40P01");
		},
	});
	expect(await response).toMatchObject({ mutations: [{ result: {} }] });
	expect({ runs, results, inserts }).toEqual({
		runs: 3,
		results: [],
		inserts: [],
	});
});

it("keeps nothing for an edit that stays queued", async () => {
	const { response, results, inserts } = push({
		mutate: () => {
			throw sqlError("40P01");
		},
	});
	await response.catch(() => {});
	expect({ results, inserts }).toEqual({ results: [], inserts: [] });
});

it("keeps an edit whose first attempt to be stored met a temporary error", async () => {
	let runs = 0;
	const { response, results, inserts } = push({
		mutate: deny,
		insert: () => {
			if (++runs === 1) throw sqlError("40P01");
		},
	});
	await response;
	expect(results).toHaveLength(1);
	expect(inserts).toHaveLength(1);
});

it.each([
	"42501",
	"40P01",
])("moves the queue on when storing fails for good with %s", async (code) => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const { response, results, inserts } = push({
		mutate: deny,
		insert: () => {
			throw sqlError(code);
		},
	});
	expect(await response).toMatchObject({
		mutations: [{ result: { error: "app" } }],
	});
	expect(results).toHaveLength(1);
	expect(inserts).toEqual([]);
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"refused edits: could not keep an edit",
		{ mutator: "task.update", code },
	);
});

it.each([
	["a known edit that carries no authored text", "task.move", 0],
	["an edit this version does not know", "task.annotate", 1],
])("handles %s", async (_case, name, kept) => {
	const { response, inserts } = push({ mutate: deny, name });
	await response;
	expect(inserts).toHaveLength(kept);
});

it.each([
	[new MutatorError("denied", "no").message, "denied"],
	["access denied: not a member", "denied"],
	["task not found", "not_found"],
	[
		new MutatorError("comment_parent_missing", "comment not found").message,
		"not_found",
	],
	["Mutator not found: task.annotate", "unsupported"],
	[new ContentLimitError("characters", 500).message, "content_limit"],
	[new MutatorError("label_name_taken", "taken").message, "label_name_taken"],
	[`failing row contains (${TEXT}) not found`, "other"],
	["", "other"],
])("reduces %j to a code", (message, reason) => {
	expect(refusalReason(message)).toBe(reason);
});

it("keeps a role change only when it was refused for its confirmation", async () => {
	const name = "membership.setRole";
	const unconfirmed = push({
		name,
		mutate: () => {
			throw new MutatorError("role_confirmation_required", "must be confirmed");
		},
	});
	await unconfirmed.response;
	expect(unconfirmed.inserts).toHaveLength(1);
	expect(unconfirmed.inserts[0]).toContain("role_confirmation_required");
	expect(JSON.stringify(unconfirmed.inserts[0])).not.toContain(TEXT);

	const denied = push({ name, mutate: deny });
	await denied.response;
	expect(denied.inserts).toEqual([]);
});
