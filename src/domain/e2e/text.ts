import { CONTENT_LIMITS, exceedsContentLength } from "../content-limits.ts";
import { byteNarrower } from "./bytes.ts";
import {
	aadId,
	aadKeyVersion,
	EnvelopeOpenError,
	joinAad,
	KEY_BYTES,
	NONCE_BYTES,
	TAG_BYTES,
} from "./envelope.ts";
import { decodeBytes, encodeBytes } from "./wire.ts";

// Text of a private workspace, as stored in the ordinary text columns:
//
//   dtxt1.<workspace key version>.<base64url(nonce | ciphertext | tag)>
//
// Every version ever written must stay readable, as in ENVELOPE_OPENERS.
export const SEALED_TEXT_PREFIX = "dtxt1.";

type LengthRule = { max: number; unit: "code points" | "UTF-16 units" };

// Field names are part of the authenticated context. Renaming one makes the
// text stored under it unreadable. The limits apply to writing only, so they
// can change without making stored text unreadable.
const FIELDS = {
	"workspace.name": { max: CONTENT_LIMITS.workspaceName, unit: "UTF-16 units" },
	"list.title": { max: CONTENT_LIMITS.title, unit: "code points" },
	"task.title": { max: CONTENT_LIMITS.title, unit: "code points" },
	"task.notes": { max: CONTENT_LIMITS.notes, unit: "code points" },
	"task.category": { max: CONTENT_LIMITS.category, unit: "code points" },
	"task.quantity": { max: CONTENT_LIMITS.quantity, unit: "UTF-16 units" },
	"task.unit": { max: CONTENT_LIMITS.unit, unit: "UTF-16 units" },
} as const satisfies Record<string, LengthRule>;

export type SealedTextField = keyof typeof FIELDS;

export type TextKey = {
	readonly workspaceId: string;
	readonly keyVersion: number;
	readonly key: CryptoKey;
};

export class SealedTextTooLongError extends Error {
	constructor(readonly field: SealedTextField) {
		super(`text: ${field} is longer than ${FIELDS[field].max}`);
		this.name = "SealedTextTooLongError";
	}
}

const bytes = byteNarrower("text");

// The workspace key also wraps file keys, so text gets a key of its own. One
// key serves every text of a key version: random 96-bit nonces stay safe well
// past the number of edits a workspace can make (2^32).
export async function deriveTextKey(
	wdk: Uint8Array,
	workspaceId: string,
	keyVersion: number,
): Promise<TextKey> {
	// HKDF accepts any input length, so a short key would derive without error.
	if (wdk.length !== KEY_BYTES) {
		throw new Error(`text: workspace key must be ${KEY_BYTES} bytes`);
	}
	const info = joinAad([
		"ditero:text-key:v1",
		aadId("workspaceId", workspaceId),
		aadKeyVersion(keyVersion),
	]);
	const base = await crypto.subtle.importKey("raw", bytes(wdk), "HKDF", false, [
		"deriveKey",
	]);
	const key = await crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new Uint8Array(0),
			info: bytes(info),
		},
		base,
		{ name: "AES-GCM", length: KEY_BYTES * 8 },
		false,
		["encrypt", "decrypt"],
	);
	return { workspaceId, keyVersion, key };
}

// List and parent IDs are left out on purpose: a task can move within its
// workspace without being sealed again.
function context(textKey: TextKey, field: SealedTextField, rowId: string) {
	return bytes(
		joinAad([
			"ditero:text:v1",
			aadId("workspaceId", textKey.workspaceId),
			aadKeyVersion(textKey.keyVersion),
			field,
			aadId("rowId", rowId),
		]),
	);
}

const LENGTH_BYTES = 4;
const SMALL_BUCKET = 64;
const LARGE_BUCKET = 1024;

// The server sees the size of every text, so sizes are rounded up.
function paddedLength(textBytes: number): number {
	const length = LENGTH_BYTES + textBytes;
	const bucket = length <= LARGE_BUCKET ? SMALL_BUCKET : LARGE_BUCKET;
	return Math.ceil(length / bucket) * bucket;
}

function pad(text: Uint8Array): Uint8Array {
	const padded = new Uint8Array(paddedLength(text.length));
	new DataView(padded.buffer).setUint32(0, text.length, false);
	padded.set(text, LENGTH_BYTES);
	return padded;
}

function unpad(padded: Uint8Array): Uint8Array {
	const length = new DataView(
		padded.buffer,
		padded.byteOffset,
		padded.byteLength,
	).getUint32(0, false);
	const end = LENGTH_BYTES + length;
	if (
		paddedLength(length) !== padded.length ||
		padded.subarray(end).some((byte) => byte !== 0)
	) {
		throw new EnvelopeOpenError("malformed", "text: bad padding");
	}
	return padded.subarray(LENGTH_BYTES, end);
}

const MAX_KEY_VERSION_DIGITS = String(Number.MAX_SAFE_INTEGER).length;

// The longest string sealText can return. A code point takes at most four
// UTF-8 bytes, a UTF-16 unit at most three.
export function maxSealedTextLength(field: SealedTextField): number {
	const sealedBytes =
		NONCE_BYTES + paddedLength(FIELDS[field].max * 4) + TAG_BYTES;
	return (
		SEALED_TEXT_PREFIX.length +
		MAX_KEY_VERSION_DIGITS +
		1 +
		Math.ceil((sealedBytes * 4) / 3)
	);
}

// Part of the dtxt1 format, so it must not follow CONTENT_LIMITS: lowering a
// limit would make stored text unreadable. Fits 32,768 four-byte characters.
const MAX_READABLE_LENGTH = 180_000;

const SEALED_TEXT = /^dtxt1\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]+)$/;

// Checks everything that can be checked without the key. The server uses it to
// refuse readable text, and clients to find which key version they need. A
// writer's length is a separate check, see maxSealedTextLength.
export function parseSealedText(value: string): {
	keyVersion: number;
	sealed: Uint8Array;
} {
	// A newer format must not look like damage, whatever its size.
	if (
		/^dtxt[1-9][0-9]{0,8}\./.test(value) &&
		!value.startsWith(SEALED_TEXT_PREFIX)
	) {
		throw new EnvelopeOpenError(
			"unsupported-version",
			"text: unsupported sealed text version",
		);
	}
	if (value.length > MAX_READABLE_LENGTH) {
		throw new EnvelopeOpenError("malformed", "text: sealed text too long");
	}
	const match = SEALED_TEXT.exec(value);
	const keyVersion = Number(match?.[1]);
	if (!match?.[2] || !Number.isSafeInteger(keyVersion)) {
		throw new EnvelopeOpenError("malformed", "text: not sealed text");
	}
	const sealed = decodeBytes(match[2]);
	const padded = sealed.length - NONCE_BYTES - TAG_BYTES;
	if (padded < SMALL_BUCKET || paddedLength(padded - LENGTH_BYTES) !== padded) {
		throw new EnvelopeOpenError("malformed", "text: bad sealed text length");
	}
	return { keyVersion, sealed };
}

export function assertTextFits(text: string, field: SealedTextField): void {
	const { max, unit } = FIELDS[field];
	if (
		unit === "code points" ? exceedsContentLength(text, max) : text.length > max
	) {
		throw new SealedTextTooLongError(field);
	}
}

export async function sealText(
	text: string,
	textKey: TextKey,
	field: SealedTextField,
	rowId: string,
): Promise<string> {
	assertTextFits(text, field);
	const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: "AES-GCM",
				iv: nonce,
				additionalData: context(textKey, field, rowId),
				tagLength: TAG_BYTES * 8,
			},
			textKey.key,
			bytes(pad(new TextEncoder().encode(text))),
		),
	);
	const sealed = new Uint8Array(NONCE_BYTES + ciphertext.length);
	sealed.set(nonce);
	sealed.set(ciphertext, NONCE_BYTES);
	return `${SEALED_TEXT_PREFIX}${textKey.keyVersion}.${encodeBytes(sealed)}`;
}

export async function openText(
	value: string,
	textKey: TextKey,
	field: SealedTextField,
	rowId: string,
): Promise<string> {
	const { keyVersion, sealed } = parseSealedText(value);
	// Picking the key is the caller's job. Reporting a wrong pick as damaged
	// text would tell someone their note is lost when it is not.
	if (keyVersion !== textKey.keyVersion) {
		throw new Error(
			`text: sealed with key version ${keyVersion}, got ${textKey.keyVersion}`,
		);
	}
	const params = {
		name: "AES-GCM",
		iv: bytes(sealed.subarray(0, NONCE_BYTES)),
		additionalData: context(textKey, field, rowId),
		tagLength: TAG_BYTES * 8,
	};
	let padded: Uint8Array;
	try {
		padded = new Uint8Array(
			await crypto.subtle.decrypt(
				params,
				textKey.key,
				bytes(sealed.subarray(NONCE_BYTES)),
			),
		);
	} catch (cause) {
		throw new EnvelopeOpenError("cannot-open", "text: cannot open", cause);
	}
	const text = unpad(padded);
	try {
		// ignoreBOM keeps a leading U+FEFF, which the decoder would otherwise drop.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			text,
		);
	} catch (cause) {
		throw new EnvelopeOpenError("malformed", "text: not UTF-8", cause);
	}
}
