import { z } from "zod";

const inviteEmailSchema = z
	.string()
	.email()
	.max(320)
	// Zod's email check permits hyphens at the end of a domain label.
	.refine((email) => !email.slice(email.lastIndexOf("@") + 1).includes("-."));

export function isValidInviteEmail(email: string): boolean {
	return inviteEmailSchema.safeParse(email).success;
}
