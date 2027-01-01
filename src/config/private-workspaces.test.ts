import { expect, test } from "vitest";
import { privateWorkspacePolicy } from "./private-workspaces.ts";

const env = (setting?: string, encryption?: string) => ({
	DITERO_PRIVATE_WORKSPACES: setting,
	DITERO_E2E_ENABLED: encryption,
});
const closed = { open: false, create: false };

test.each([
	["unset", env(), closed],
	["encryption only", env(undefined, "true"), { open: true, create: false }],
	["turned off again", env("false", "true"), { open: true, create: false }],
	["turned on", env("true", "true"), { open: true, create: true }],
])("%s: the setting decides creation, encryption decides access", (_, settings, released) => {
	expect(privateWorkspacePolicy(settings, true)).toEqual(released);
	expect(privateWorkspacePolicy(settings)).toEqual(closed);
});

test.each([
	["without encryption", env("true"), /requires DITERO_E2E_ENABLED=true/],
	["with a misspelled value", env("yes", "true"), /DITERO_PRIVATE_WORKSPACES:/],
])("refuses the setting %s", (_, settings, message) => {
	expect(() => privateWorkspacePolicy(settings)).toThrow(message);
});
