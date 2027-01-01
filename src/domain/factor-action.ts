export const factorActions = [
	"add-passkey",
	"remove-passkey",
	"link-social",
	"link-sso",
	"unlink-provider",
] as const;

export type FactorAction = (typeof factorActions)[number];
