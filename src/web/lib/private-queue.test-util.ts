import {
	defineMutator,
	defineMutators,
	Zero,
	type ZeroOptions,
} from "@rocicorp/zero";
import { sealText } from "../../domain/e2e/text.ts";
import type { Occurrence } from "../../domain/occurrence.ts";
import { newPrivateId } from "../../domain/private-workspace.ts";
import { randomId } from "../../domain/random-id.ts";
import { mutators } from "../../zero/mutators.ts";
import { schema } from "../../zero/schema.gen.ts";
import type { Mutation } from "./private-edit-queue.ts";
import type { OpenKeys } from "./unlocked-keys.ts";

export const workspaceId = newPrivateId();

const registry = defineMutators(mutators, {
	fixture: {
		seed: defineMutator(async ({ tx, ctx }) => {
			await tx.mutate.workspace.insert({
				id: workspaceId,
				ownerId: ctx.id,
				kind: "shared",
				name: "fixture",
			});
			await tx.mutate.membership.insert({
				id: workspaceId,
				workspaceId,
				userId: ctx.id,
				role: "owner",
			});
		}),
	},
});

// A real offline client that owns a private workspace.
export async function offlineZero(
	userID = "a",
	options: Partial<ZeroOptions<typeof schema>> = {},
) {
	const storageKey = randomId();
	const open = () =>
		new Zero<typeof schema>({
			cacheURL: null,
			context: { id: userID },
			kvStore: "mem",
			storageKey,
			logSink: { log() {} },
			mutators: registry,
			schema,
			userID,
			...options,
		});
	const zero = open();
	await zero.mutate(registry.fixture.seed()).client;
	return { zero, reopen: open };
}

export type Sent = { name: string; args: Record<string, unknown> };

// Records what reaches the client, in order.
export function recordMutations(zero: { mutate: unknown }): Sent[] {
	const sent: Sent[] = [];
	const mutate = zero.mutate as (...args: unknown[]) => Mutation;
	Object.defineProperty(zero, "mutate", {
		configurable: true,
		value: Object.assign((...args: unknown[]) => {
			const request = args[0] as {
				mutator: { mutatorName: string };
				args: Record<string, unknown>;
			};
			sent.push({ name: request.mutator.mutatorName, args: request.args });
			return mutate(...args);
		}, mutate),
	});
	return sent;
}

// A keyring that wipes its key on lock, as the real one does.
export function unlocked(userId = "a", keyVersion = 1) {
	const wdk = new Uint8Array(32).fill(keyVersion);
	let open = true;
	let reads = 0;
	const keys: OpenKeys = {
		userId,
		activeKey: () => {
			reads++;
			return open ? { keyVersion, wdk } : undefined;
		},
		key: (_, version) => (open && version === keyVersion ? wdk : undefined),
		generation: () => (open ? 1 : undefined),
		privateKeys: { status: () => "settled", want: () => {}, retry: () => {} },
	};
	return {
		keys,
		reads: () => reads,
		lock() {
			open = false;
			wdk.fill(0);
		},
	};
}

// Seals for real, but holds or fails the texts named here.
export function gatedSeal() {
	const gates = new Map<string, PromiseWithResolvers<void>>();
	return {
		hold(text: string) {
			const gate = Promise.withResolvers<void>();
			gate.promise.catch(() => {}); // It may fail before the seal waits for it.
			gates.set(text, gate);
			return {
				release: () => gate.resolve(),
				fail: () => gate.reject(new Error("injected seal failure")),
				clear: () => gates.delete(text),
			};
		},
		seal: (async (text, ...rest) => {
			await gates.get(text)?.promise;
			return sealText(text, ...rest);
		}) as typeof sealText,
	};
}

// Long enough for anything that is not held to finish.
export const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const row = (id: string) => ({ workspaceId, id });
export const edits = {
	list: (id: string, title = "List") => ({
		name: "privateList.create" as const,
		args: { ...row(id), kind: "tasks" as const, sortKey: "a0" },
		text: { title },
	}),
	task: (id: string, listId: string, title = "Task", notes?: string) => ({
		name: "privateTask.create" as const,
		args: { ...row(id), listId, sortKey: "a0" },
		text: { title, notes },
	}),
	notes: (id: string, notes: string | null) => ({
		name: "privateTask.update" as const,
		args: row(id),
		text: { notes },
	}),
	move: (id: string, listId: string) => ({
		name: "privateTask.move" as const,
		args: { ...row(id), listId, sortKey: "a1" },
	}),
	complete: (id: string, occurrence: Occurrence = null) => ({
		name: "privateTask.complete" as const,
		args: { ...row(id), occurrence },
	}),
};
