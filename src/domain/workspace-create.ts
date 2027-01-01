import { z } from "zod";
import { CONTENT_LIMITS, utf16String } from "./content-limits.ts";

export const WORKSPACE_NAME_MAX_LENGTH = CONTENT_LIMITS.workspaceName;

function validText(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(++i);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
		} else if (code >= 0xdc00 && code <= 0xdfff) return false;
	}
	return true;
}

export const workspaceNameSchema = z
	.string()
	.max(CONTENT_LIMITS.workspaceNameInput)
	.refine(validText)
	.transform((value) => value.trim())
	.pipe(utf16String(WORKSPACE_NAME_MAX_LENGTH).min(1));

export const workspaceCreateSchema = z
	.object({
		id: z.string().uuid(),
		membershipId: z.string().uuid(),
		name: workspaceNameSchema,
	})
	.strict();

export type WorkspaceCreateInput = z.infer<typeof workspaceCreateSchema>;
