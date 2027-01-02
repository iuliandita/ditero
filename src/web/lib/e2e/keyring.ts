import {
	aad,
	decryptWrapped,
	EnvelopeOpenError,
	type Wrapped,
} from "../../../domain/e2e/envelope.ts";
import { deriveKek } from "../../../domain/e2e/kdf.ts";
import { isPrivateId } from "../../../domain/private-id.ts";
import { clearDeviceKey } from "./device-store.ts";

// In-memory keyring. Everything it holds -- the unwrapped private
// key and any workspace data keys -- lives only here: locking drops it and
// nothing writes it to storage. device-store.ts persists the private key under
// a non-extractable device key. The browser's offline store holds only wraps
// and public metadata.
export type KeyringState = "unenrolled" | "locked" | "ready";

export type EnrolledIdentity = {
	userId: string;
	passphraseWrapped: Wrapped;
	passphraseSalt: Uint8Array;
	kdfVersion: number;
};

export type KeyringFailure = "wrong-secret" | "locked" | "unenrolled" | "stale";

// A wrong passphrase and a record from an older format both surface from
// WebCrypto as one OperationError. The UI has to tell them apart: one says
// "try again", the other says "this device cannot open this record at all".
export class KeyringError extends Error {
	constructor(
		readonly reason: KeyringFailure,
		message: string,
		cause?: unknown,
	) {
		super(message, { cause });
		this.name = "KeyringError";
	}
}

export type KeyringOptions = {
	clearDeviceStore?: () => Promise<void>;
	/** Called when a workspace key was added, replaced or removed. Not on lock. */
	onKeysChanged?: () => void;
	// Injected so the max-age transition is testable. Nothing in this module
	// reads Date.now() directly: a module-scope clock cannot be pinned, and an
	// unpinnable expiry is an untestable one.
	now: () => number;
	maxAgeMs: number;
	/** Browsers reject large clock rollbacks when they enforce an idle timeout. */
	clockRollbackToleranceMs?: number;
	// Argon2id at m=64 MiB is deliberately expensive, so callers under test
	// substitute it. Correctness of the real one is pinned by kdf.ts's vectors.
	derive?: (
		secret: string,
		salt: Uint8Array,
		version: number,
	) => Promise<Uint8Array>;
};

export type Keyring = {
	state: () => KeyringState;
	discover: (
		identity: EnrolledIdentity | null,
		preserveUnlock?: boolean,
	) => void;
	unlock: (secret: string) => Promise<void>;
	/**
	 * Takes an already-unwrapped private key -- the device-store restore path
	 * and the moment just after enrollment, neither of which has a passphrase to
	 * derive from. Starts the max-age clock exactly as `unlock` does: a restored
	 * key that never aged would make "lock automatically" a no-op on precisely
	 * the devices that keep a key around.
	 */
	adopt: (privateKey: Uint8Array) => void;
	lockNow: () => void;
	/**
	 * Live, because the auto-lock Select changes it while the keyring is open.
	 * Rebuilding the keyring instead would drop the unlocked key, so choosing a
	 * LONGER timeout would lock the user out -- the opposite of the request.
	 */
	setMaxAge: (ms: number) => void;
	/** Time until it locks by itself. Undefined unless it is unlocked. */
	remainingMs: () => number | undefined;
	/** Records activity from this account's tab, using the event's time. */
	recordActivity: (at: number) => void;
	clear: () => Promise<void>;
	privateKey: () => Uint8Array;
	putWdk: (workspaceId: string, version: number, wdk: Uint8Array) => void;
	wdkFor: (workspaceId: string, version: number) => Uint8Array | undefined;
	/** A new number for every unlock. Undefined while there is none. */
	generation: () => number | undefined;
	/** Drops what is not held, among the keys of this kind only. */
	retainWdks: (
		held: readonly { workspaceId: string; keyVersion: number }[],
		kind?: "ordinary" | "private",
	) => void;
};

const defaultDerive = (secret: string, salt: Uint8Array, version: number) =>
	deriveKek(secret, salt, "passphrase", version);

export function createKeyring(options: KeyringOptions): Keyring {
	const derive = options.derive ?? defaultDerive;
	const clearStore = options.clearDeviceStore ?? clearDeviceKey;

	let identity: EnrolledIdentity | null = null;
	let privateKey: Uint8Array | null = null;
	let lastActivity = 0;
	let epoch = 0;
	let maxAgeMs = options.maxAgeMs;
	const wdks = new Map<string, Uint8Array>();

	const forget = () => {
		epoch++;
		privateKey?.fill(0);
		privateKey = null;
		for (const key of wdks.values()) key.fill(0);
		// A WDK outliving its unlock would let a locked page keep decrypting.
		wdks.clear();
	};

	// Expiry is evaluated on read, not on a timer: a timer that does not fire
	// (a backgrounded tab, a suspended laptop) would leave the keyring readable
	// past its max age, which is the one case the max age exists for.
	const expired = () => {
		if (!Number.isFinite(maxAgeMs)) return false;
		const elapsed = options.now() - lastActivity;
		return (
			privateKey !== null &&
			(elapsed < -(options.clockRollbackToleranceMs ?? Infinity) ||
				elapsed >= maxAgeMs)
		);
	};

	const state = (): KeyringState => {
		if (!identity) return "unenrolled";
		if (expired()) forget();
		return privateKey ? "ready" : "locked";
	};

	return {
		state,
		discover(next, preserveUnlock) {
			const keep = preserveUnlock && next && next.userId === identity?.userId;
			identity = next;
			if (keep) epoch++;
			else forget();
		},
		async unlock(secret) {
			if (!identity) {
				throw new KeyringError("unenrolled", "keyring: no identity to unlock");
			}
			const owner = identity;
			const started = epoch;
			const kek = await derive(secret, owner.passphraseSalt, owner.kdfVersion);
			if (started !== epoch)
				throw new KeyringError("stale", "keyring: unlock was retired");
			let opened: Uint8Array;
			try {
				opened = await decryptWrapped(
					owner.passphraseWrapped,
					kek,
					aad.privateKeyPassphrase(owner.userId),
				);
			} catch (error) {
				// Stay locked. Assigning the reason by the envelope's own phase
				// discriminant keeps "your passphrase is wrong" away from "this
				// record predates a format change", which no passphrase fixes.
				const stale =
					error instanceof EnvelopeOpenError && error.reason !== "cannot-open";
				throw new KeyringError(
					stale ? "stale" : "wrong-secret",
					stale
						? "keyring: this record cannot be opened by this version"
						: "keyring: wrong passphrase",
					error,
				);
			}
			if (started !== epoch) {
				opened.fill(0);
				throw new KeyringError("stale", "keyring: unlock was retired");
			}
			privateKey = opened;
			lastActivity = options.now();
		},
		adopt(restored) {
			if (!identity) {
				throw new KeyringError("unenrolled", "keyring: no identity to adopt");
			}
			privateKey = restored.slice();
			lastActivity = options.now();
		},
		lockNow: forget,
		setMaxAge(ms) {
			maxAgeMs = ms;
		},
		remainingMs() {
			if (state() !== "ready") return undefined;
			return lastActivity + maxAgeMs - options.now();
		},
		recordActivity(at) {
			// A tab can receive a delayed event on resume. Accept it only if
			// activity was continuous across the idle deadline.
			if (
				privateKey &&
				at > lastActivity &&
				at <= options.now() &&
				at - lastActivity < maxAgeMs
			) {
				lastActivity = at;
			}
		},
		async clear() {
			identity = null;
			forget();
			await clearStore();
		},
		privateKey() {
			const current = state();
			if (current !== "ready" || !privateKey) {
				throw new KeyringError(
					current === "unenrolled" ? "unenrolled" : "locked",
					`keyring: no private key while ${current}`,
				);
			}
			return privateKey;
		},
		putWdk(workspaceId, version, wdk) {
			if (state() !== "ready") {
				throw new KeyringError("locked", "keyring: cannot cache while locked");
			}
			const id = `${workspaceId}:${version}`;
			const previous = wdks.get(id);
			if (previous?.every((byte, index) => byte === wdk[index])) return;
			previous?.fill(0);
			wdks.set(id, wdk.slice());
			options.onKeysChanged?.();
		},
		wdkFor(workspaceId, version) {
			if (state() !== "ready") return undefined;
			return wdks.get(`${workspaceId}:${version}`);
		},
		generation() {
			return state() === "ready" ? epoch : undefined;
		},
		retainWdks(held, kind = "ordinary") {
			const ids = new Set(
				held.map((row) => `${row.workspaceId}:${row.keyVersion}`),
			);
			const before = wdks.size;
			for (const [id, wdk] of wdks) {
				if (ids.has(id) || isPrivateId(id) !== (kind === "private")) continue;
				wdk.fill(0);
				wdks.delete(id);
			}
			if (wdks.size !== before) options.onKeysChanged?.();
		},
	};
}
