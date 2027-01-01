import { defineMutator, defineMutators, Zero } from "@rocicorp/zero";
import { expect, test } from "vitest";
import { mutatorErrorCode } from "../domain/mutator-error.ts";
import { PRIVATE_ID_PREFIX } from "../domain/private-id.ts";
import { mutators } from "./mutators.ts";
import { queries } from "./queries.ts";
import { schema, zql } from "./schema.gen.ts";

const userId = "private-guard-test-actor";
const reserved = `${PRIVATE_ID_PREFIX}task`;
const legacy = `legacy-${reserved}`;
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
	},
});

function start(storageKey: string) {
	return new Zero<typeof schema>({
		cacheURL: null,
		context: { id: userId },
		kvStore: "mem",
		logLevel: "error",
		logSink: { log() {} },
		mutators: registry,
		schema,
		storageKey,
		userID: userId,
	});
}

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
