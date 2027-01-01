import {
	maxSealedTextLength,
	parseSealedText,
	SEALED_TEXT_PREFIX,
	type SealedTextField,
} from "./e2e/text.ts";
import { encodeBytes } from "./e2e/wire.ts";
import { PRIVATE_ID_PREFIX } from "./private-id.ts";
import { randomId } from "./random-id.ts";

export const PRIVATE_WORKSPACE_CREATE_MAX_BYTES = 4096;

export const PRIVATE_ROW_ID = new RegExp(
	`^${PRIVATE_ID_PREFIX}[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
);

export function privateId(value: unknown): value is string {
	return typeof value === "string" && PRIVATE_ROW_ID.test(value);
}

export function newPrivateId(): string {
	return `${PRIVATE_ID_PREFIX}${randomId()}`;
}

export function privateField(
	field: SealedTextField,
	value: unknown,
	keyVersion: number,
): value is string {
	if (typeof value !== "string" || value.length > maxSealedTextLength(field))
		return false;
	try {
		// A padding step adds more characters than a shorter key version saves.
		const parsed = parseSealedText(value);
		return (
			parsed.keyVersion === keyVersion &&
			parsed.keyVersion <= 2_147_483_647 &&
			value ===
				`${SEALED_TEXT_PREFIX}${parsed.keyVersion}.${encodeBytes(parsed.sealed)}`
		);
	} catch {
		return false;
	}
}
