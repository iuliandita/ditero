import { signOutBrowser } from "../browser-sign-out.ts";
import type {
	createAttachmentMigrationApi,
	MigrationBinding,
	MigrationJobsPage,
} from "./attachment-migration-api.ts";
import type { CiphertextStageRunner, DownloadDestination } from "./download.ts";
import type { E2eFetcher } from "./workspace-keys.ts";

export type AttachmentRuntime = {
	readonly fetcher: E2eFetcher;
	readonly pickFile: (
		filename: string,
		signal?: AbortSignal,
	) => Promise<DownloadDestination>;
	readonly withStage: CiphertextStageRunner;
	readonly archiveMigration?: {
		jobs(
			query: { limit: number; afterJobId?: string },
			signal?: AbortSignal,
		): Promise<MigrationJobsPage>;
		bind(
			binding: MigrationBinding,
		): ReturnType<typeof createAttachmentMigrationApi>;
	};
	readonly archiveInput?: {
		readDocument(
			kind: "content" | "archive",
			signal?: AbortSignal,
		): Promise<Readonly<{ text: string; name: string }> | null>;
	};
	readonly archiveExport?: {
		readContent(signal?: AbortSignal): Promise<string>;
	};
};

export type E2eRuntime = {
	readonly fetcher: E2eFetcher;
	readonly attachments?: AttachmentRuntime;
	readonly signOut: (afterConfirmed?: () => Promise<void>) => Promise<void>;
};

export const browserE2eRuntime: E2eRuntime = {
	fetcher: (input, init) => fetch(input, init),
	signOut: signOutBrowser,
};

export function supportsAttachmentArchiveExport(runtime: E2eRuntime): boolean {
	return (
		(runtime === browserE2eRuntime && !runtime.attachments) ||
		!!runtime.attachments?.archiveExport
	);
}
