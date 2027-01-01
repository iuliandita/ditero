import { beforeAll, expect, test } from "vitest";
import { CONTENT_LIMITS } from "./content-limits.ts";
import {
	deriveTextKey,
	parseSealedText,
	SealedTextTooLongError,
	sealText,
	type TextKey,
} from "./e2e/text.ts";
import { encodeBytes } from "./e2e/wire.ts";
import { isPrivateId, PRIVATE_ID_PREFIX } from "./private-id.ts";
import { newPrivateId, privateField, privateId } from "./private-workspace.ts";

const version = 2_147_483_647;
const workspace = newPrivateId();
const row = newPrivateId();
let key: TextKey;

beforeAll(async () => {
	key = await deriveTextKey(new Uint8Array(32), workspace, version);
});

test("only lowercase RFC 9562 v4 IDs are valid in the reserved namespace", () => {
	const id = `${PRIVATE_ID_PREFIX}abcdef12-3456-4789-abcd-ef1234567890`;
	expect(privateId(id)).toBe(true);
	expect(privateId(newPrivateId())).toBe(true);
	for (const invalid of [
		id.slice(PRIVATE_ID_PREFIX.length),
		`${id}\n`,
		`${id}0`,
		id.replace("abcdef", "ABCDEF"),
		id.replace("-4789-", "-7789-"),
		id.replace("-abcd-", "-7bcd-"),
		`${PRIVATE_ID_PREFIX}reserved`,
	]) {
		expect(privateId(invalid), invalid).toBe(false);
	}
	expect(privateId(null)).toBe(false);
	expect(isPrivateId(`${PRIVATE_ID_PREFIX}reserved`)).toBe(true);
});

test.each([
	["workspace.name", "\u0800", CONTENT_LIMITS.workspaceName, 448, 64],
	["list.title", "\u{10000}", CONTENT_LIMITS.title, 2048, 1024],
	["task.title", "\u{10000}", CONTENT_LIMITS.title, 2048, 1024],
	["task.notes", "\u{10000}", CONTENT_LIMITS.notes, 132096, 1024],
	["task.category", "\u{10000}", CONTENT_LIMITS.category, 2048, 1024],
	["task.quantity", "\u0800", CONTENT_LIMITS.quantity, 192, 64],
	["task.unit", "\u0800", CONTENT_LIMITS.unit, 128, 64],
] as const)("validates %s at the text and envelope limits", async (field, character, maximum, maxPadding, step) => {
	const text = character.repeat(maximum);
	const rowId = field === "workspace.name" ? workspace : row;
	const sealed = await sealText(text, key, field, rowId);
	expect(privateField(field, sealed, version)).toBe(true);
	await expect(sealText(`${text}a`, key, field, rowId)).rejects.toBeInstanceOf(
		SealedTextTooLongError,
	);

	// Use version 1 for the shortest envelope in the next valid bucket.
	const envelope = (size: number) =>
		`dtxt1.1.${encodeBytes(new Uint8Array(size + 28))}`;
	const atLimit = envelope(maxPadding);
	const overLimit = envelope(maxPadding + step);
	expect(parseSealedText(overLimit).keyVersion).toBe(1);
	expect(privateField(field, atLimit, 1)).toBe(true);
	expect(privateField(field, overLimit, 1)).toBe(false);
});

test("refuses a different or out-of-range key version", async () => {
	const sealed = await sealText("title", key, "task.title", row);
	expect(privateField("task.title", sealed, 1)).toBe(false);
	const tooHigh = version + 1;
	expect(
		privateField(
			"task.title",
			sealed.replace(String(version), String(tooHigh)),
			tooHigh,
		),
	).toBe(false);
	expect(
		privateField("task.title", sealed.replace(String(version), "0"), 0),
	).toBe(false);
});

test("refuses malformed shapes and alternate encodings of the same bytes", async () => {
	const sealed = await sealText("title", key, "task.title", row);
	const alphabet =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const tail = alphabet.indexOf(sealed.slice(-1));
	expect(tail % 4).toBe(0);
	const alternate = sealed.slice(0, -1) + alphabet.charAt(tail + 1);
	expect(parseSealedText(alternate)).toEqual(parseSealedText(sealed));
	expect(privateField("task.title", alternate, version)).toBe(false);
	for (const invalid of [
		sealed.replace("dtxt1", "dtxt2"),
		`${sealed}=`,
		`${sealed}\n`,
		`dtxt1.${version}.${encodeBytes(new Uint8Array(93))}`,
		"plain title",
		null,
	]) {
		expect(privateField("task.title", invalid, version), String(invalid)).toBe(
			false,
		);
	}
});
