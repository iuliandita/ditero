export const factorActions = [
	"add-passkey",
	"remove-passkey",
	"link-social",
	"link-sso",
	"unlink-provider",
	"delete-account",
	"create-access-token",
	"create-calendar-feed",
	"approve-device",
] as const;

export type FactorAction = (typeof factorActions)[number];
