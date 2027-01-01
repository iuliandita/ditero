import { autoLockMaxAgeMs } from "../../../domain/e2e/auto-lock.ts";
import { decodeBytes, decodeWrapped } from "../../../domain/e2e/wire.ts";
import {
	clearDeviceKey,
	type DeviceStore,
	DeviceStoreError,
	loadWrappedPrivateKey,
	storeWrappedPrivateKey,
} from "./device-store.ts";
import {
	type EnrolledIdentity,
	type Keyring,
	KeyringError,
	type KeyringState,
} from "./keyring.ts";

/** The wire shape of GET /api/e2e/identity. */
export type IdentityResponse = {
	enrolled: boolean;
	publicKey: string | null;
	formatVersion: number | null;
	passphraseWrapped: string | null;
	passphraseSalt: string | null;
};

/**
 * Null for a user with no identity, and null for a row missing any part of the
 * unlock input. A partial row cannot be unlocked by anything, so surfacing it
 * as `locked` would offer a passphrase prompt that can only ever fail.
 */
export function toEnrolledIdentity(
	userId: string,
	response: IdentityResponse | null,
): EnrolledIdentity | null {
	if (!response?.enrolled) return null;
	const { passphraseWrapped, passphraseSalt, formatVersion } = response;
	if (!passphraseWrapped || !passphraseSalt || formatVersion === null) {
		return null;
	}
	return {
		userId,
		passphraseWrapped: decodeWrapped(passphraseWrapped),
		passphraseSalt: decodeBytes(passphraseSalt),
		kdfVersion: formatVersion,
	};
}

export type Session = {
	state: () => KeyringState;
	/** Applies a fetched identity and tries the device store. */
	adoptIdentity: (
		userId: string,
		response: IdentityResponse | null,
		restoreDevice?: boolean,
	) => Promise<void>;
	rewrap: (userId: string, response: IdentityResponse) => void;
	unlock: (secret: string, remember: boolean) => Promise<void>;
	/** Post-enrollment: the private key is already in hand. */
	enrolled: (
		userId: string,
		response: IdentityResponse,
		privateKey: Uint8Array,
		remember: boolean,
	) => Promise<void>;
	lockNow: () => void;
	forgetDevice: () => Promise<void>;
	setAutoLockMinutes: (minutes: number | null) => void;
	signOut: () => Promise<void>;
};

export function createSession(
	keyring: Keyring,
	deviceId: () => string,
	store: Pick<
		DeviceStore,
		"storeWrappedPrivateKey" | "loadWrappedPrivateKey" | "clearDeviceKey"
	> = {
		storeWrappedPrivateKey,
		loadWrappedPrivateKey,
		clearDeviceKey,
	},
	browserDevice?: {
		verify: (
			privateKey: Uint8Array,
			response: IdentityResponse,
		) => Promise<boolean>;
		canRemember: () => boolean;
		onStorageError: () => void;
	},
): Session {
	let currentUserId: string | null = null;
	let epoch = 0;
	const current = (started: number) => {
		if (started !== epoch)
			throw new KeyringError("stale", "session: operation was retired");
	};
	// Serialize browser writes so an unlock that is still remembering the
	// device cannot leave a new record after forget or sign-out.
	let deviceWrite = Promise.resolve();
	const writeDevice = async (write: () => Promise<void>): Promise<void> => {
		if (!browserDevice) return write();
		const pending = deviceWrite.then(write);
		deviceWrite = pending.catch(() => browserDevice.onStorageError());
		await pending;
	};

	const remember = async (privateKey: Uint8Array, keep: boolean) => {
		if (!currentUserId) return;
		// Turning the checkbox OFF must actively clear an existing record, not
		// merely skip writing one: a device that was remembered yesterday would
		// otherwise stay remembered forever, and the control would silently only
		// work in one direction.
		const userId = currentUserId;
		const started = epoch;
		const snapshot = privateKey.slice();
		try {
			await writeDevice(async () => {
				if (started !== epoch) return;
				if (keep)
					await store.storeWrappedPrivateKey(
						userId,
						deviceId(),
						snapshot,
						browserDevice
							? () => started === epoch && browserDevice.canRemember()
							: undefined,
					);
				else await store.clearDeviceKey();
			});
		} catch (error) {
			// A browser can deny IndexedDB or the local device ID. Unlocking
			// with a passphrase is still useful for this session.
			if (!browserDevice) throw error;
		} finally {
			snapshot.fill(0);
		}
	};

	return {
		state: keyring.state,

		async adoptIdentity(userId, response, restoreDevice = true) {
			const started = ++epoch;
			currentUserId = userId;
			const identity = toEnrolledIdentity(userId, response);
			keyring.discover(identity);
			if (!identity || !response || !restoreDevice) return;
			try {
				if (browserDevice) {
					await deviceWrite;
					current(started);
				}
				const restored = await store.loadWrappedPrivateKey(userId, deviceId());
				try {
					const matches =
						!browserDevice || (await browserDevice.verify(restored, response));
					current(started);
					if (!matches) return;
					keyring.adopt(restored);
				} finally {
					restored.fill(0);
				}
			} catch (error) {
				current(started);
				// A browser may have a record it cannot open. Keep it until the
				// user decides whether to remember or forget the device.
				if (browserDevice) {
					if (!(error instanceof DeviceStoreError))
						browserDevice.onStorageError();
					return;
				}
				if (!(error instanceof DeviceStoreError)) throw error;
				await store.clearDeviceKey();
			}
		},

		rewrap(userId, response) {
			epoch++;
			keyring.discover(toEnrolledIdentity(userId, response), true);
		},

		async unlock(secret, keep) {
			const started = epoch;
			await keyring.unlock(secret);
			current(started);
			await remember(keyring.privateKey(), keep);
			if (browserDevice) current(started);
		},

		async enrolled(userId, response, privateKey, keep) {
			epoch++;
			currentUserId = userId;
			const identity = toEnrolledIdentity(userId, response);
			if (!identity) {
				throw new KeyringError(
					"unenrolled",
					"session: enrollment did not yield an unlockable identity",
				);
			}
			keyring.discover(identity);
			keyring.adopt(privateKey);
			await remember(privateKey, keep);
		},

		lockNow() {
			epoch++;
			keyring.lockNow();
		},
		async forgetDevice() {
			epoch++;
			keyring.lockNow();
			await writeDevice(store.clearDeviceKey);
		},

		setAutoLockMinutes(minutes) {
			keyring.setMaxAge(autoLockMaxAgeMs(minutes));
		},

		async signOut() {
			epoch++;
			currentUserId = null;
			if (browserDevice) {
				keyring.discover(null);
				await writeDevice(store.clearDeviceKey);
				return;
			}
			await keyring.clear();
		},
	};
}
