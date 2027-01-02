import {
	defineMutator,
	defineMutators,
	type Transaction,
	Zero,
} from "@rocicorp/zero";
import { ZeroProvider } from "@rocicorp/zero/react";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
	deriveTextKey,
	type SealedTextField,
	sealText,
	type TextKey,
} from "../../src/domain/e2e/text.ts";
import { newPrivateId } from "../../src/domain/private-workspace.ts";
import {
	PrivateList,
	PrivateNav,
	PrivateRowsProvider,
} from "../../src/web/components/private/PrivateRowsProvider.tsx";
import { createKeyring } from "../../src/web/lib/e2e/keyring.ts";
import { createPrivateText } from "../../src/web/lib/e2e/private-text.ts";
import {
	provideUnlockedKeys,
	unlockedKeys,
} from "../../src/web/lib/unlocked-keys.ts";
import { mutators } from "../../src/zero/mutators.ts";
import { schema } from "../../src/zero/schema.gen.ts";

// Private workspaces are closed, so no server sends these rows. A real client
// without a server holds them, sealed, and the app's own parts read them.
const userId = `private-rows-${crypto.randomUUID()}`;
const workspaceId = newPrivateId();
const listId = newPrivateId();
const longListId = newPrivateId();
const wdk = () => new Uint8Array(32).fill(7);

type Tx = Transaction<typeof schema>;
type Seed = { name?: string; tasks?: { id: string; title: string }[] };
const registry = defineMutators(mutators, {
	fixture: {
		seed: defineMutator<Seed>(async ({ tx: anyTx, args }) => {
			const tx = anyTx as Tx;
			if (args.name) {
				await tx.mutate.workspace.insert({
					id: workspaceId,
					ownerId: userId,
					kind: "shared",
					name: args.name,
				});
				await tx.mutate.membership.insert({
					id: workspaceId,
					workspaceId,
					userId,
					role: "owner",
				});
			}
			for (const [i, { id, title }] of (args.tasks ?? []).entries())
				await tx.mutate.task.insert({
					id,
					title,
					listId: longListId,
					sortKey: `a${String(i).padStart(6, "0")}`,
				});
		}),
	},
});

const zero = new Zero<typeof schema>({
	cacheURL: null,
	context: { id: userId, privateWorkspaces: true },
	mutators: registry,
	schema,
	userID: userId,
});

let writes = 0;
const mutate = zero.mutate;
Object.defineProperty(zero, "mutate", {
	value: Object.assign((...args: Parameters<typeof mutate>) => {
		writes++;
		return mutate(...args);
	}, mutate),
});
export const writeCount = () => writes;

const keyring = createKeyring({
	now: Date.now,
	maxAgeMs: Number.POSITIVE_INFINITY,
	clearDeviceStore: async () => {},
});
keyring.discover({
	userId,
	passphraseWrapped: {
		nonce: new Uint8Array(12),
		ciphertext: new Uint8Array(),
	},
	passphraseSalt: new Uint8Array(16),
	kdfVersion: 1,
} as Parameters<typeof keyring.discover>[0]);

let withdraw: (() => void) | undefined;
export function unlock(withKey = true) {
	keyring.adopt(new Uint8Array(32).fill(1));
	if (withKey) keyring.putWdk(workspaceId, 1, wdk());
	withdraw = provideUnlockedKeys({
		userId,
		activeKey: () => undefined,
		key: keyring.wdkFor,
		generation: keyring.generation,
		privateKeys: { status: () => "settled", want: () => {}, retry: () => {} },
	});
}
export function lock() {
	keyring.lockNow();
	withdraw?.();
}

let key: Promise<TextKey> | undefined;
async function seal(text: string, field: SealedTextField, rowId: string) {
	key ??= deriveTextKey(wdk(), workspaceId, 1);
	return sealText(text, await key, field, rowId);
}
const row = (id: string) => ({ workspaceId, id, keyVersion: 1 });
const acted = (id: string) => ({ ...row(id), actedAt: Date.now() });

async function done(result: { client: Promise<unknown> }) {
	const settled = (await result.client) as { type?: string } | undefined;
	if (settled?.type === "error") throw new Error(JSON.stringify(settled));
}

export async function addTask(title: string, notes?: string) {
	const id = newPrivateId();
	await done(
		zero.mutate(
			registry.privateTask.create({
				...acted(id),
				listId,
				sortKey: "a0",
				title: await seal(title, "task.title", id),
				...(notes && { notes: await seal(notes, "task.notes", id) }),
			}),
		),
	);
	return id;
}
// The value of one row under the ID of another, as a server could send it.
export async function copyTitle(from: string, to: string) {
	await done(
		zero.mutate(
			registry.privateTask.update({
				...acted(to),
				title: await seal("Swapped", "task.title", from),
			}),
		),
	);
}
export async function rename(id: string, title: string) {
	await done(
		zero.mutate(
			registry.privateTask.update({
				...acted(id),
				title: await seal(title, "task.title", id),
			}),
		),
	);
}
export const remove = (id: string) =>
	done(zero.mutate(registry.privateTask.delete(row(id))));

function Shell() {
	const [open, setOpen] = useState<string | null>(null);
	return (
		<div className="flex gap-4 p-4">
			<nav className="w-64">
				<PrivateNav openListId={open} onOpenList={setOpen} />
			</nav>
			<main className="min-w-0 flex-1">
				{open && <PrivateList listId={open} />}
			</main>
		</div>
	);
}

export async function mount() {
	await done(
		zero.mutate(
			registry.fixture.seed({
				name: await seal("Canary home", "workspace.name", workspaceId),
			}),
		),
	);
	for (const [id, title, sortKey] of [
		[listId, "Canary groceries", "a0"],
		[longListId, "Canary archive", "a1"],
	] as const)
		await done(
			zero.mutate(
				registry.privateList.create({
					...row(id),
					title: await seal(title, "list.title", id),
					kind: "tasks",
					sortKey,
				}),
			),
		);
	const host = document.createElement("div");
	document.body.append(host);
	createRoot(host).render(
		<ZeroProvider zero={zero}>
			<PrivateRowsProvider>
				<Shell />
			</PrivateRowsProvider>
		</ZeroProvider>,
	);
}

const heap = () =>
	(performance as { memory?: { usedJSHeapSize: number } }).memory
		?.usedJSHeapSize ?? 0;

// Everything in one list, and what opening all of it costs.
export async function fill(count: number) {
	const tasks = await Promise.all(
		Array.from({ length: count }, async (_, i) => {
			const id = newPrivateId();
			return { id, title: await seal(`Canary row ${i}`, "task.title", id) };
		}),
	);
	await done(zero.mutate(registry.fixture.seed({ tasks })));

	const text = createPrivateText({ userId, keys: unlockedKeys });
	// Storing the rows must be over, so that it is not measured with this.
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	const before = heap();
	const started = performance.now();
	// Times the page could not react, as the browser sees them.
	const blocked: number[] = [];
	const observer = new PerformanceObserver((list) => {
		for (const { duration, startTime } of list.getEntries())
			if (startTime >= started) blocked.push(duration);
	});
	observer.observe({ type: "longtask" });
	let told = 0;
	for (const { id, title } of tasks)
		text.watch(
			{ workspaceId, rowId: id, field: "task.title", value: title },
			() => told++,
			false,
		);
	while (text.size().entries < count)
		await new Promise((resolve) => setTimeout(resolve));
	const ms = Math.round(performance.now() - started);
	const heapMB = Math.round((heap() - before) / 1e5) / 10;
	// The last batch of changes is told after the last open.
	while (told < count) await new Promise((resolve) => setTimeout(resolve, 10));
	observer.disconnect();
	const result = {
		count,
		ms,
		longestBlockMs: Math.round(Math.max(0, ...blocked)),
		heapMB,
		characters: text.size().characters,
		told,
	};
	text.clear();
	return result;
}

// Every record of every database, and the other places a page can keep text.
export async function stored() {
	const parts = [
		document.title,
		location.href,
		JSON.stringify(history.state),
		JSON.stringify({ ...localStorage }),
		JSON.stringify({ ...sessionStorage }),
	];
	const request = <T,>(from: IDBRequest<T>) =>
		new Promise<T>((resolve, reject) => {
			from.onsuccess = () => resolve(from.result);
			from.onerror = () => reject(from.error);
		});
	for (const { name } of await indexedDB.databases()) {
		if (!name) continue;
		const db = await request(indexedDB.open(name));
		for (const store of db.objectStoreNames)
			parts.push(
				JSON.stringify(
					await request(db.transaction(store).objectStore(store).getAll()),
				),
			);
		db.close();
	}
	return parts.join("\n");
}
