import { getMutator } from "@rocicorp/zero";
import {
	isPrivateMutator,
	isPrivateTextMutator,
	parsePrivateEdit,
} from "../../domain/private-mutation-input.ts";
import {
	authoredText,
	isKeptMutator,
	type PrivateRecovery,
	privateRefusal,
} from "../../domain/refused-edit.ts";
import { mutators } from "../../zero/mutators.ts";

type EarlierEdit = {
	mutator: string | null;
	fields: ReturnType<typeof authoredText>;
	// Text of a private edit, as it was sealed.
	sealed?: PrivateRecovery;
};

type PendingEdit = EarlierEdit & { clientID: string; mutationID: number };
const DATABASE_COMMITS = 1_000;
const DATABASE_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

export type EarlierEditRecovery = {
	edits: EarlierEdit[];
	incomplete: boolean;
};

const isPrivate = ({ mutator }: EarlierEdit) =>
	mutator !== null && isPrivateMutator(mutator);

// A file holds plain text and outlives the unlock, so nothing private goes in.
export function exportableEdits(recovery: EarlierEditRecovery) {
	return recovery.edits.filter((edit) => !isPrivate(edit));
}

export function earlierEditRecoveryJson(recovery: EarlierEditRecovery): string {
	return JSON.stringify(
		{ version: 1, ...recovery, edits: exportableEdits(recovery) },
		null,
		2,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function validId(id: unknown): id is number {
	return typeof id === "number" && Number.isSafeInteger(id) && id >= 0;
}

function counters(value: unknown): Map<string, number | null> {
	if (!isRecord(value)) throw new Error("Missing mutation counters");
	const ids = new Map<string, number | null>();
	for (const [client, id] of Object.entries(value))
		ids.set(client, client && validId(id) ? id : null);
	return ids;
}

function byteBudget(bytes: number) {
	return (value: unknown) => {
		let left = bytes;
		const charge = (size: number) => {
			left -= size;
			if (left < 0) throw new Error("Recovery byte limit");
		};
		const chargeString = (text: string) => {
			if (text.length > left) throw new Error("Recovery byte limit");
			charge(encoder.encode(text).byteLength);
		};
		function measure(value: unknown, depth: number): void {
			if (depth > 48) throw new Error("Invalid chunk depth");
			if (typeof value === "string") chargeString(value);
			else if (typeof value === "number" && Number.isFinite(value)) charge(32);
			else if (value === null || typeof value === "boolean") charge(5);
			else if (Array.isArray(value)) {
				charge(value.length + 2);
				for (const item of value) measure(item, depth + 1);
			} else if (isRecord(value)) {
				charge(2);
				for (const key in value) {
					if (!Object.hasOwn(value, key)) continue;
					chargeString(key);
					if (value[key] !== undefined) measure(value[key], depth + 1);
				}
			} else throw new Error("Invalid chunk data");
		}
		try {
			measure(value, 0);
		} catch {
			return false;
		}
		bytes = left;
		return true;
	};
}

type Read = (key: string) => Promise<unknown>;

async function chunk(read: Read, hash: unknown) {
	if (typeof hash !== "string" || !hash) throw new Error("Invalid chunk hash");
	const value = await read(`c/${hash}/d`);
	if (!isRecord(value)) throw new Error("Missing or invalid chunk");
	return value;
}

function groupCounters(group: Record<string, unknown>) {
	const remaining = counters(group.mutationIDs);
	const acked = counters(group.lastServerAckdMutationIDs);
	for (const [client, id] of acked)
		if (id === null || id > (remaining.get(client) ?? 0))
			remaining.set(client, null);
	return { remaining, acked };
}

async function readGroup(
	read: Read,
	{
		head,
		remaining,
		acked,
	}: ReturnType<typeof groupCounters> & { head: unknown },
	groups: number,
	edits: PendingEdit[],
): Promise<boolean> {
	let incomplete = false;
	let commits = Math.floor(DATABASE_COMMITS / groups);
	if (commits === 0) return true;
	const metadataFits = byteBudget(Math.floor(DATABASE_BYTES / groups));
	const argsFit = byteBudget(Math.floor(DATABASE_BYTES / groups));
	const seen = new Set<unknown>();
	let hash = head;
	for (;;) {
		if (seen.has(hash)) throw new Error("Cyclic commit chain");
		seen.add(hash);
		const { meta } = await chunk(read, hash);
		if (!isRecord(meta)) throw new Error("Invalid commit metadata");
		const { mutatorArgsJSON, ...metadata } = meta;
		if (!metadataFits(metadata)) throw new Error("Recovery metadata limit");
		if (metadata.type === 5) {
			const base = counters(metadata.lastMutationIDs);
			for (const [client, id] of base)
				if (
					id === null ||
					id > (acked.get(client) ?? 0) ||
					id !== (remaining.get(client) ?? 0)
				)
					incomplete = true;
			for (const [client, id] of remaining)
				if (id !== (base.get(client) ?? 0)) incomplete = true;
			// A snapshot can confirm more edits than the group recorded.
			let kept = 0;
			for (const edit of edits)
				if (edit.mutationID > (base.get(edit.clientID) ?? 0))
					edits[kept++] = edit;
			edits.length = kept;
			return incomplete;
		}
		if (commits-- <= 0) return true;
		const { clientID, mutationID, mutatorName } = metadata;
		if (metadata.type !== 4 || typeof clientID !== "string" || !clientID)
			throw new Error("Invalid mutation commit");
		hash = metadata.basisHash;
		if (
			!validId(mutationID) ||
			mutationID === 0 ||
			mutationID !== remaining.get(clientID)
		) {
			remaining.set(clientID, null);
			incomplete = true;
			continue;
		}
		remaining.set(clientID, mutationID - 1);
		if (
			typeof mutatorName !== "string" ||
			!mutatorName ||
			mutatorArgsJSON === undefined
		) {
			incomplete = true;
			continue;
		}
		if (mutationID <= (acked.get(clientID) ?? 0)) continue;
		if (!argsFit(mutatorArgsJSON)) {
			incomplete = true;
			continue;
		}
		const registered = getMutator(mutators, mutatorName);
		const mutator =
			typeof registered === "function" && registered.mutatorName === mutatorName
				? mutatorName
				: null;
		const isSealed = mutator !== null && isPrivateTextMutator(mutator);
		if (isSealed && !parsePrivateEdit(mutator, mutatorArgsJSON))
			incomplete = true;
		const sealed = isSealed ? privateRefusal(mutator, mutatorArgsJSON) : null;
		edits.push({
			clientID,
			mutationID,
			mutator,
			...(sealed && { sealed }),
			fields:
				mutator && isKeptMutator(mutator)
					? authoredText(mutator, mutatorArgsJSON)
					: [],
		});
	}
}

export async function readRecoveryGroups(
	read: Read,
	head: unknown,
	disabledOnly: boolean,
): Promise<EarlierEditRecovery> {
	const groups = await chunk(read, head);
	if (!byteBudget(DATABASE_BYTES)(groups))
		throw new Error("Recovery group limit");
	const result: EarlierEditRecovery = { edits: [], incomplete: false };
	const pending = [];
	for (const id of Object.keys(groups).sort()) {
		try {
			const group = groups[id];
			if (!isRecord(group) || typeof group.disabled !== "boolean")
				throw new Error("Invalid client group");
			if (disabledOnly && !group.disabled) continue;
			const { remaining, acked } = groupCounters(group);
			result.incomplete ||= [...remaining.values()].includes(null);
			if (
				[...remaining].some(
					([client, id]) => id !== null && id > (acked.get(client) ?? 0),
				)
			)
				pending.push({ head: group.headHash, remaining, acked });
		} catch {
			result.incomplete = true;
		}
	}
	for (const group of pending) {
		const edits: PendingEdit[] = [];
		try {
			const incomplete = await readGroup(read, group, pending.length, edits);
			result.incomplete ||= incomplete;
		} catch {
			result.incomplete = true;
		}
		for (const { clientID, mutationID, ...edit } of edits.reverse())
			result.edits.push(edit);
	}
	return result;
}
