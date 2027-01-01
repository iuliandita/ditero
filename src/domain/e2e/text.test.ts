import { describe, expect, it } from "vitest";
import { CONTENT_LIMITS } from "../content-limits.ts";
import {
	deriveTextKey,
	maxSealedTextLength,
	openText,
	parseSealedText,
	type SealedTextField,
	SealedTextTooLongError,
	sealText,
	type TextKey,
} from "./text.ts";
import vector from "./vectors/sealed-text.json" with { type: "json" };
import { encodeBytes } from "./wire.ts";

const WS = vector.workspaceId;
const ROW = vector.rowId;
const WDK = Uint8Array.from(Buffer.from(vector.workspaceKey, "hex"));
const key = (version = 1, ws = WS) => deriveTextKey(WDK, ws, version);

async function reasonOf(run: () => unknown): Promise<string> {
	try {
		await run();
		return "no-error";
	} catch (error) {
		return (error as { reason?: string }).reason ?? String(error);
	}
}

// Seals bytes the real encoder would never produce.
async function sealRaw(padded: Uint8Array, textKey: TextKey): Promise<string> {
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const aad = new TextEncoder().encode(
		`ditero:text:v1|${WS}|${textKey.keyVersion}|task.title|${ROW}`,
	);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: nonce, additionalData: aad },
		textKey.key,
		Uint8Array.from(padded),
	);
	return `dtxt1.${textKey.keyVersion}.${encodeBytes(
		Uint8Array.from([...nonce, ...new Uint8Array(ciphertext)]),
	)}`;
}

function paddedFixture(length: number, body: number[], size = 64) {
	const out = new Uint8Array(size);
	new DataView(out.buffer).setUint32(0, length);
	out.set(body, 4);
	return out;
}

describe("sealed text", () => {
	it.each(
		vector.cases,
	)("opens the independently computed $field vector", async (entry) => {
		expect(
			await openText(
				entry.sealed,
				await key(entry.keyVersion),
				entry.field as SealedTextField,
				ROW,
			),
		).toBe(entry.text);
	});

	it.each([
		["empty", ""],
		["leading byte order mark", "\uFEFFmilk"],
		["right-to-left and emoji", "حليب 🛒 e\u0301"],
		["NUL and newlines", "a\0b\r\n"],
		["text that looks sealed", "dtxt1.1.AAAA"],
		["bucket edges", "x".repeat(60)],
		["past a bucket edge", "x".repeat(61)],
		["small bucket limit", "x".repeat(1020)],
		["past the small bucket limit", "x".repeat(1021)],
		["longest note", "\u{1F6D2}".repeat(CONTENT_LIMITS.notes)],
	])("round-trips %s", async (_name, text) => {
		const textKey = await key();
		const sealed = await sealText(text, textKey, "task.notes", ROW);
		expect(sealed.length).toBeLessThanOrEqual(
			maxSealedTextLength("task.notes"),
		);
		expect(await openText(sealed, textKey, "task.notes", ROW)).toBe(text);
	});

	it("stores a lone surrogate as U+FFFD, as any UTF-8 column would", async () => {
		const textKey = await key();
		const sealed = await sealText("a\uD83D", textKey, "task.title", ROW);
		expect(await openText(sealed, textKey, "task.title", ROW)).toBe("a\uFFFD");
	});

	it("never repeats a nonce for the same text", async () => {
		const textKey = await key();
		const sealed = await Promise.all(
			Array.from({ length: 50 }, () =>
				sealText("milk", textKey, "task.title", ROW),
			),
		);
		const nonces = sealed.map((value) =>
			Buffer.from(parseSealedText(value).sealed.slice(0, 12)).toString("hex"),
		);
		expect(new Set(nonces).size).toBe(50);
	});

	// The exact sizes are part of the format: another padding step would make
	// stored text unreadable.
	it.each([
		[0, 64],
		[60, 64],
		[61, 128],
		[1020, 1024],
		[1021, 2048],
		[2044, 2048],
		[2045, 3072],
	])("pads %i bytes of text to %i", async (size, padded) => {
		const { sealed } = parseSealedText(
			await sealText("x".repeat(size), await key(), "task.notes", ROW),
		);
		expect(sealed.length).toBe(12 + padded + 16);
	});

	it("reads text longer than today's write limit", async () => {
		const textKey = await key();
		const text = "x".repeat(CONTENT_LIMITS.title + 1);
		const body = [...new TextEncoder().encode(text)];
		const sealed = await sealRaw(
			paddedFixture(body.length, body, 512),
			textKey,
		);
		expect(await openText(sealed, textKey, "task.title", ROW)).toBe(text);
	});

	it.each<[SealedTextField, string, string]>([
		["task.title", "x".repeat(500), "x".repeat(501)],
		["task.title", "🛒".repeat(500), "🛒".repeat(501)],
		["task.unit", "🛒".repeat(8), "🛒".repeat(9)],
		["workspace.name", "🛒".repeat(50), "🛒".repeat(51)],
	])("applies the %s limit before sealing", async (field, fits, tooLong) => {
		const textKey = await key();
		expect(
			await openText(
				await sealText(fits, textKey, field, ROW),
				textKey,
				field,
				ROW,
			),
		).toBe(fits);
		await expect(sealText(tooLong, textKey, field, ROW)).rejects.toThrow(
			SealedTextTooLongError,
		);
	});

	it("refuses text moved to another row, field, workspace or key version", async () => {
		const textKey = await key();
		const sealed = await sealText("milk", textKey, "task.title", ROW);
		const relabeled = sealed.replace("dtxt1.1.", "dtxt1.2.");
		expect(
			await Promise.all(
				[
					() => openText(sealed, textKey, "task.title", `${ROW}x`),
					() => openText(sealed, textKey, "task.category", ROW),
					async () =>
						openText(sealed, await key(1, `${WS}x`), "task.title", ROW),
					async () => openText(relabeled, await key(2), "task.title", ROW),
					// Same raw key under both, so only the context can refuse it.
					() =>
						openText(
							relabeled,
							{ ...textKey, keyVersion: 2 },
							"task.title",
							ROW,
						),
					() =>
						openText(
							sealed,
							{ ...textKey, workspaceId: `${WS}x` },
							"task.title",
							ROW,
						),
				].map(reasonOf),
			),
		).toEqual(Array(6).fill("cannot-open"));
	});

	it("reports a wrong key version as the caller's mistake, not as damage", async () => {
		const sealed = await sealText("milk", await key(), "task.title", ROW);
		await expect(
			openText(sealed, await key(2), "task.title", ROW),
		).rejects.toThrow("sealed with key version 1, got 2");
	});

	it("refuses every changed byte", async () => {
		const textKey = await key();
		const { sealed } = parseSealedText(
			await sealText("milk", textKey, "task.title", ROW),
		);
		const reasons = await Promise.all(
			Array.from(sealed, (_, index) => {
				const changed = Uint8Array.from(sealed);
				changed[index] = (changed[index] ?? 0) ^ 1;
				return reasonOf(() =>
					openText(
						`dtxt1.1.${encodeBytes(changed)}`,
						textKey,
						"task.title",
						ROW,
					),
				);
			}),
		);
		expect(new Set(reasons)).toEqual(new Set(["cannot-open"]));
	});

	it.each([
		["a length past the end", paddedFixture(61, [])],
		["a huge length", paddedFixture(0xffffffff, [])],
		["a length from a smaller bucket", paddedFixture(4, [1, 2, 3, 4], 128)],
		["text after the end", paddedFixture(1, [97, 98])],
		["invalid UTF-8", paddedFixture(1, [0xff])],
	])("refuses authenticated content with %s", async (_name, padded) => {
		const textKey = await key();
		const sealed = await sealRaw(padded, textKey);
		expect(
			await reasonOf(() => openText(sealed, textKey, "task.title", ROW)),
		).toBe("malformed");
	});

	const body = (size: number) => encodeBytes(new Uint8Array(size));
	it.each([
		["plain text", "milk", "malformed"],
		["an empty string", "", "malformed"],
		["no key version", `dtxt1..${body(92)}`, "malformed"],
		["key version zero", `dtxt1.0.${body(92)}`, "malformed"],
		["a padded key version", `dtxt1.01.${body(92)}`, "malformed"],
		[
			"an unsafe key version",
			`dtxt1.9007199254740993.${body(92)}`,
			"malformed",
		],
		["other base64", `dtxt1.1.${body(92)}=`, "malformed"],
		["a trailing newline", `dtxt1.1.${body(92)}\n`, "malformed"],
		["text after the record", `dtxt1.1.${body(92)}.milk`, "malformed"],
		["a cut record", `dtxt1.1.${body(91)}`, "malformed"],
		["a tag and nonce only", `dtxt1.1.${body(28)}`, "malformed"],
		[
			"more than any field holds",
			`dtxt1.1.${body(1024 * 200 + 28)}`,
			"malformed",
		],
		["a newer format", "dtxt2.anything", "unsupported-version"],
		[
			"a long newer format",
			`dtxt2.${"x".repeat(200_000)}`,
			"unsupported-version",
		],
	])("refuses %s without a key", async (_name, value, reason) => {
		expect(await reasonOf(() => parseSealedText(value))).toBe(reason);
	});

	it("keeps the key inside the browser's crypto", async () => {
		const textKey = await key();
		expect(textKey.key.extractable).toBe(false);
		await expect(deriveTextKey(WDK.slice(1), WS, 1)).rejects.toThrow(
			"must be 32 bytes",
		);
	});
});
