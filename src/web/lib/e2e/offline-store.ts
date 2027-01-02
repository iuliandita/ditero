import { z } from "zod";
import { aadId, KEY_BYTES, TAG_BYTES } from "../../../domain/e2e/envelope.ts";
import { KDF_PARAMS, SALT_BYTES } from "../../../domain/e2e/kdf.ts";
import { isWellFormedCommitment } from "../../../domain/e2e/wdk-commitment.ts";
import {
	decodeBytes,
	decodeWrapped,
	encodeBytes,
	encodeWrapped,
} from "../../../domain/e2e/wire.ts";
import { isPrivateId } from "../../../domain/private-id.ts";
import type { IdentityResponse } from "./session.ts";
import {
	type OwnWorkspaceKey,
	ownWorkspaceKeySchema,
} from "./workspace-keys.ts";

const PREFIX = "ditero:e2e:offline:";
export const OFFLINE_ACCOUNT_KEY = `${PREFIX}account`;
// Keep a marker with no key material so another tab cannot refill a forgotten
// copy in the background. A fresh online unlock can opt back in.
const FORGOTTEN = "null";

const savedIdentitySchema = z.object({
	enrolled: z.literal(true),
	publicKey: z.string().max(43),
	formatVersion: z.number().int().positive(),
	passphraseWrapped: z.string().max(82),
	passphraseSalt: z.string().max(22),
});

export type SavedIdentity = z.infer<typeof savedIdentitySchema>;

const savedKeysSchema = z.object({
	version: z.literal(1),
	identity: savedIdentitySchema,
	keys: z.array(ownWorkspaceKeySchema).nullable(),
});
type SavedKeys = z.infer<typeof savedKeysSchema>;

function isCanonicalBytes(value: string, length: number): boolean {
	if (value.length !== Math.ceil((length * 4) / 3)) return false;
	const bytes = decodeBytes(value);
	return bytes.length === length && encodeBytes(bytes) === value;
}

export function readSavedIdentity(value: unknown): SavedIdentity | null {
	const parsed = savedIdentitySchema.safeParse(value);
	if (!parsed.success) return null;
	const identity = parsed.data;
	try {
		if (!Object.hasOwn(KDF_PARAMS, identity.formatVersion)) return null;
		if (!isCanonicalBytes(identity.publicKey, KEY_BYTES)) return null;
		if (!isCanonicalBytes(identity.passphraseSalt, SALT_BYTES)) return null;
		const wrap = decodeWrapped(identity.passphraseWrapped);
		return wrap.ciphertext.length === KEY_BYTES + TAG_BYTES &&
			encodeWrapped(wrap) === identity.passphraseWrapped
			? identity
			: null;
	} catch {
		return null;
	}
}

export function sameIdentity(
	a: IdentityResponse | null,
	b: IdentityResponse | null,
): boolean {
	return (
		a === b ||
		(a !== null &&
			b !== null &&
			a.enrolled === b.enrolled &&
			a.publicKey === b.publicKey &&
			a.formatVersion === b.formatVersion &&
			a.passphraseWrapped === b.passphraseWrapped &&
			a.passphraseSalt === b.passphraseSalt)
	);
}

// Whether a row can be a key for this identity at all. Opening it still has to
// prove that it is.
export function isSavedKey(row: OwnWorkspaceKey, publicKey: string): boolean {
	try {
		aadId("workspaceId", row.workspaceId);
		return (
			row.recipientPublicKey === publicKey &&
			isCanonicalBytes(row.enc, KEY_BYTES) &&
			isCanonicalBytes(row.ciphertext, KEY_BYTES + TAG_BYTES) &&
			isWellFormedCommitment(row.commitment)
		);
	} catch {
		return false;
	}
}

// Under a name of its own: an app version that only knows the ordinary keys
// cannot drop these when it saves its list.
const savedPrivateKeysSchema = z.object({
	version: z.literal(1),
	publicKey: z.string(),
	keys: z.array(z.unknown()),
});

function parseSavedPrivateKeys(raw: string | null) {
	try {
		return savedPrivateKeysSchema.safeParse(JSON.parse(raw ?? "null")).data;
	} catch {
		return undefined;
	}
}

type ReadResult =
	| { kind: "saved"; value: SavedKeys }
	| { kind: "absent" | "invalid" | "forgotten" | "unavailable" };

function parseSavedKeys(raw: string): SavedKeys | null {
	try {
		const parsed = savedKeysSchema.safeParse(JSON.parse(raw));
		if (!parsed.success) return null;
		const { identity, keys } = parsed.data;
		return readSavedIdentity(identity) &&
			(keys === null ||
				keys.every((row) => isSavedKey(row, identity.publicKey)))
			? parsed.data
			: null;
	} catch {
		return null;
	}
}

// localStorage scopes the browser to the server's origin. The account ID
// further scopes the copy inside a profile that has used multiple accounts.
export function createOfflineKeyStore(userId: string) {
	const key = `${PREFIX}keys:${encodeURIComponent(userId)}`;
	const privateKey = `${PREFIX}private-keys:${encodeURIComponent(userId)}`;
	return {
		key,
		privateKey,
		read(): ReadResult {
			let raw: string | null;
			try {
				raw = localStorage.getItem(key);
			} catch {
				return { kind: "unavailable" };
			}
			if (raw === null) return { kind: "absent" };
			if (raw === FORGOTTEN) return { kind: "forgotten" };
			const value = parseSavedKeys(raw);
			return value ? { kind: "saved", value } : { kind: "invalid" };
		},
		write(
			identity: SavedIdentity,
			keys: OwnWorkspaceKey[] | null,
			afterUnlock = false,
		): boolean {
			try {
				const previous = localStorage.getItem(key);
				if (previous === FORGOTTEN && !afterUnlock) return true;
				// A missing list carries no information about workspace access.
				const saved =
					keys === null && previous ? parseSavedKeys(previous) : null;
				const value: SavedKeys = {
					version: 1,
					identity: savedIdentitySchema.parse(identity),
					keys:
						keys
							?.map((row) => ownWorkspaceKeySchema.parse(row))
							.filter((row) => isSavedKey(row, identity.publicKey)) ??
						(saved?.identity.publicKey === identity.publicKey
							? saved.keys
							: null),
				};
				const raw = JSON.stringify(value);
				if (raw !== previous) localStorage.setItem(key, raw);
				return true;
			} catch {
				return false;
			}
		},
		clear(forget = true): boolean {
			try {
				// Remove first so a quota refusal cannot leave ciphertext behind.
				localStorage.removeItem(privateKey);
				localStorage.removeItem(key);
				if (forget) localStorage.setItem(key, FORGOTTEN);
				return true;
			} catch {
				return false;
			}
		},
		/** The saved private wraps of this identity, or null without a copy. */
		readPrivate(publicKey: string): OwnWorkspaceKey[] | null {
			try {
				// Forgotten by an app version that does not know this copy.
				if (localStorage.getItem(key) === FORGOTTEN) {
					localStorage.removeItem(privateKey);
					return null;
				}
				const saved = parseSavedPrivateKeys(localStorage.getItem(privateKey));
				if (saved?.publicKey !== publicKey) return null;
				return saved.keys.flatMap((value) => {
					const { data: row } = ownWorkspaceKeySchema.safeParse(value);
					return row &&
						isPrivateId(row.workspaceId) &&
						isSavedKey(row, publicKey)
						? [row]
						: [];
				});
			} catch {
				return null;
			}
		},
		/** Changes whenever any tab saves or removes the private wraps. */
		privateRevision(): string | null {
			try {
				return localStorage.getItem(privateKey);
			} catch {
				return null;
			}
		},
		writePrivate(publicKey: string, keys: readonly OwnWorkspaceKey[]): boolean {
			try {
				const ordinary = localStorage.getItem(key);
				if (ordinary === FORGOTTEN) return true;
				// A tab that missed an identity change still holds the old one. The
				// ordinary copy is rewritten first then, so it names the current one.
				const current =
					(ordinary && parseSavedKeys(ordinary)?.identity.publicKey) ||
					parseSavedPrivateKeys(localStorage.getItem(privateKey))?.publicKey;
				if (current && current !== publicKey) return true;
				const raw = JSON.stringify({
					version: 1,
					publicKey,
					keys: keys.map((row) => ownWorkspaceKeySchema.parse(row)),
				});
				if (raw !== localStorage.getItem(privateKey))
					localStorage.setItem(privateKey, raw);
				return true;
			} catch {
				return false;
			}
		},
		/** Call with the identity the server confirmed. */
		dropOtherPrivate(publicKey: string): boolean {
			try {
				const saved = parseSavedPrivateKeys(localStorage.getItem(privateKey));
				if (saved && saved.publicKey !== publicKey)
					localStorage.removeItem(privateKey);
				return true;
			} catch {
				return false;
			}
		},
	};
}

const offlineAccountSchema = z.object({
	userId: z.string().min(1),
	autoLockMinutes: z.number().nullable(),
	inactive: z.literal(true).optional(),
});

export function readOfflineAccount(includeInactive = false) {
	try {
		const raw = localStorage.getItem(OFFLINE_ACCOUNT_KEY);
		if (!raw) return null;
		const result = offlineAccountSchema.safeParse(JSON.parse(raw));
		return result.success && (includeInactive || !result.data.inactive)
			? result.data
			: null;
	} catch {
		return null;
	}
}

export function recordOfflineAccount(
	userId: string,
	autoLockMinutes: number | null,
): boolean {
	try {
		const active = readOfflineAccount(true);
		// A tab left open from the previous account cannot take over the
		// reconnect screen after a switch.
		if (active && (active.userId !== userId || active.inactive)) return true;
		localStorage.setItem(
			OFFLINE_ACCOUNT_KEY,
			JSON.stringify({ userId, autoLockMinutes }),
		);
		return true;
	} catch {
		return false;
	}
}

// Keep the last owner for account-switch cleanup, but remove their eligibility
// for offline unlock until the browser verifies a live session again.
export function setOfflineSession(userId: string, active: boolean): void {
	try {
		const account = readOfflineAccount(true);
		if (account?.userId !== userId || active === !account.inactive) return;
		localStorage.setItem(
			OFFLINE_ACCOUNT_KEY,
			JSON.stringify({ ...account, inactive: active ? undefined : true }),
		);
	} catch {
		// Online sign-in is independent of browser storage availability.
	}
}

export function clearOfflineAccount(userId: string): boolean {
	try {
		if (readOfflineAccount(true)?.userId === userId)
			localStorage.removeItem(OFFLINE_ACCOUNT_KEY);
	} catch {
		return false;
	}
	return true;
}
