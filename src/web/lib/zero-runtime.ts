import type { PublicConfig } from "../../server/public-config.ts";
import { fetchWithConnectionCheck } from "./connection-required.ts";
import type { AttachmentRuntime } from "./e2e/runtime.ts";
import { fetchPublicConfig } from "./public-config.ts";
import {
	browserPrivateRefusedEdits,
	browserRefusedEdits,
	type PrivateRefusedEdit,
	type RefusedEditSource,
} from "./refused-edits.ts";
import { fetchZeroToken } from "./zero-auth.ts";

type ZeroRuntimeOperations = {
	bootstrap(): Promise<void>;
	fetchConfig(): Promise<PublicConfig>;
	// Absent on native hosts, which have no operation for these routes yet. A
	// refused edit is then only announced.
	refusedEdits?(userID: string): RefusedEditSource;
	// The same for private workspaces. Only used where they are enabled.
	privateRefusedEdits?(userID: string): RefusedEditSource<PrivateRefusedEdit>;
};

export type BrowserZeroRuntime = ZeroRuntimeOperations & {
	kind: "browser";
	getAuth(userID: string): Promise<string>;
	storageScope?: undefined;
};

// getAuth is an opaque native handle, never a JWT. storageScope must come from
// a verified native instance/account adapter and never from caller input.
export type NativeZeroRuntime = ZeroRuntimeOperations & {
	kind: "native";
	getAuth(userID?: string): Promise<string>;
	storageScope: string;
	pickLocalFile?: AttachmentRuntime["pickFile"];
};

export type ZeroRuntime = BrowserZeroRuntime | NativeZeroRuntime;

async function repairAccountBootstrap(): Promise<void> {
	const res = await fetchWithConnectionCheck("/api/bootstrap", {
		method: "POST",
		credentials: "include",
	});
	if (!res.ok) throw new Error(`account bootstrap failed: ${res.status}`);
}

export const browserZeroRuntime: BrowserZeroRuntime = {
	kind: "browser",
	bootstrap: repairAccountBootstrap,
	fetchConfig: fetchPublicConfig,
	getAuth: fetchZeroToken,
	refusedEdits: browserRefusedEdits,
	privateRefusedEdits: browserPrivateRefusedEdits,
};

// Browser storage stays keyed by the canonical userID alone.
export function zeroStorageScope(runtime: ZeroRuntime): string | undefined {
	if (runtime.kind === "browser") return undefined;
	if (typeof runtime.storageScope !== "string" || !runtime.storageScope.trim())
		throw new Error("native Zero runtime has no storage scope");
	return runtime.storageScope;
}
