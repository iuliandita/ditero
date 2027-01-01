import { afterEach, describe, expect, test, vi } from "vitest";
import { ContentLimitError, MutatorError } from "../../domain/mutator-error.ts";
import { m } from "../../paraglide/messages.js";
import {
	getLocale,
	type Locale,
	overwriteGetLocale,
} from "../../paraglide/runtime.js";
import { mutationErrorMessage } from "./mutator-messages.ts";

describe("mutationErrorMessage", () => {
	test("a classified rejection renders its own translated message", () => {
		const out = mutationErrorMessage(
			new Error("label name already exists [code:label_name_taken]"),
			m.mutation_failed,
		);
		expect(out).toBe(m.mutator_error_label_name_taken());
		expect(out).not.toContain("label name already exists");
	});

	test("an unclassified rejection never leaks its raw message", () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const raw = new Error("parent in different list");
		expect(mutationErrorMessage(raw, m.mutation_failed)).toBe(
			m.mutation_failed(),
		);
		expect(spy).toHaveBeenCalledWith(raw);
		spy.mockRestore();
	});
});

test("guardian rejection names the managed accounts in a translated action", () => {
	const error = new MutatorError(
		"guardian_has_managed_members",
		"remove managed accounts first",
		["Maya", "Alex"],
	);
	expect(mutationErrorMessage(error.message, m.mutation_failed)).toBe(
		"Remove these managed accounts from this workspace first: Maya and Alex. Then remove their guardian or leave.",
	);
});

const originalGetLocale = getLocale;
afterEach(() => overwriteGetLocale(originalGetLocale));

test.each<[Locale, string]>([
	["en", "Use at most 50 characters."],
	["de", "Verwende höchstens 50 Zeichen."],
	["es", "Usa como máximo 50 caracteres."],
	["fr", "Utilise au maximum 50 caractères."],
	["ro", "Folosește cel mult 50 de caractere."],
	["ar", `الحد الأقصى ${new Intl.NumberFormat("ar").format(50)} حرفًا.`],
])("renders a wire size error in %s", (locale, expected) => {
	overwriteGetLocale(() => locale);
	const error = new ContentLimitError("characters", 50);
	expect(mutationErrorMessage(error.message, m.mutation_failed)).toBe(expected);
});
