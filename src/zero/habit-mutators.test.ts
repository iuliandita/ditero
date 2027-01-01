import type { Transaction } from "@rocicorp/zero";
import { describe, expect, test, vi } from "vitest";
import { mutators } from "./mutators.ts";
import type { Schema } from "./schema.gen.ts";

function transaction(existing: unknown = undefined, role = "member") {
	const habit = {
		id: "habit",
		priority: 0,
		list: { workspaceId: "space", kind: "habits" },
	};
	const insert = vi.fn();
	const update = vi.fn();
	const remove = vi.fn();
	const award = vi.fn();
	// Only the transaction adapter is stubbed; the real mutator, validation,
	// optimistic authorization, and Karma calculation run here.
	const tx = {
		location: "client",
		run: vi
			.fn()
			.mockResolvedValueOnce(habit)
			.mockResolvedValueOnce([{ role }])
			.mockResolvedValueOnce(habit)
			.mockResolvedValueOnce(existing)
			.mockResolvedValue(undefined),
		mutate: {
			habitLog: { insert, update, delete: remove },
			karma: { insert: award },
			karmaEvent: { insert: vi.fn() },
		},
	} as unknown as Transaction<Schema>;
	return { tx, insert, update, remove, award };
}

const args = {
	habitId: "habit",
	date: new Date().toISOString().slice(0, 10),
	status: "done" as const,
};

describe("optimistic habit attribution", () => {
	test("attributes a new completion to context, ignoring a supplied actor", async () => {
		const { tx, insert, award } = transaction();
		const spoofed = { ...args, completedBy: "mallory" };
		await mutators.habit.log.fn({ tx, ctx: { id: "alice" }, args: spoofed });
		expect(insert).toHaveBeenCalledWith(
			expect.objectContaining({
				completedBy: "alice",
				status: "done",
				karmaDelta: 3,
			}),
		);
		expect(award).toHaveBeenCalledOnce();
	});

	test("a repeated tick preserves the first actor, time, and award", async () => {
		const { tx, insert, update, award } = transaction({
			id: "log",
			status: "done",
			completedBy: "bob",
			completedAt: 123,
			karmaDelta: 3,
		});
		await mutators.habit.log.fn({ tx, ctx: { id: "alice" }, args });
		expect(insert).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(award).not.toHaveBeenCalled();
	});

	test("an old occurrence is logged without an optimistic award", async () => {
		const { tx, insert, award } = transaction();
		await mutators.habit.log.fn({
			tx,
			ctx: { id: "alice" },
			args: { ...args, date: "2020-01-01" },
		});
		expect(insert).toHaveBeenCalledWith(
			expect.objectContaining({ status: "done", karmaDelta: 0 }),
		);
		expect(award).not.toHaveBeenCalled();
		expect(tx.mutate.karmaEvent.insert).not.toHaveBeenCalled();
	});

	test("skipping clears completion attribution", async () => {
		const { tx, update } = transaction({
			id: "log",
			status: "done",
			completedBy: "alice",
			karmaDelta: 3,
		});
		await mutators.habit.log.fn({
			tx,
			ctx: { id: "alice" },
			args: { ...args, status: "skipped" },
		});
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({
				completedBy: null,
				completedAt: null,
				karmaDelta: 0,
			}),
		);
	});

	test.each([
		"unlog",
		"skipped",
	] as const)("optimistic %s leaves another member's score alone", async (operation) => {
		const { tx, update, remove } = transaction({
			id: "log",
			status: "done",
			date: args.date,
			completedBy: "bob",
			karmaDelta: 3,
		});
		const viewerKarma = { userId: "alice", points: 15 };
		const updateKarma = vi.fn();
		vi.mocked(tx.run).mockResolvedValue(viewerKarma);
		tx.mutate.karma.update = updateKarma;
		const ctx = { id: "alice" };
		if (operation === "unlog") {
			await mutators.habit.unlog.fn({
				tx,
				ctx,
				args: { habitId: args.habitId, date: args.date },
			});
			expect(remove).toHaveBeenCalledWith({ id: "log" });
		} else {
			await mutators.habit.log.fn({
				tx,
				ctx,
				args: { ...args, status: "skipped" },
			});
			expect(update).toHaveBeenCalledWith(
				expect.objectContaining({ id: "log", status: "skipped" }),
			);
		}
		expect(updateKarma).not.toHaveBeenCalled();
		expect(tx.mutate.karmaEvent.insert).not.toHaveBeenCalled();
	});

	test("a viewer cannot write attribution", async () => {
		const { tx, insert } = transaction(undefined, "viewer");
		await expect(
			mutators.habit.log.fn({ tx, ctx: { id: "alice" }, args }),
		).rejects.toThrow(/access denied/);
		expect(insert).not.toHaveBeenCalled();
	});
});
