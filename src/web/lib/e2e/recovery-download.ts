import { downloadLocalTextFile } from "../local-file-download.ts";
import type { E2eRuntime } from "./runtime.ts";

const DOWNLOAD_NAME = "ditero-recovery-code.txt";

export function downloadRecoveryCode(
	display: string,
	runtime: E2eRuntime,
	signal: AbortSignal,
): Promise<void> {
	return downloadLocalTextFile(
		{ filename: DOWNLOAD_NAME, text: display, type: "text/plain" },
		signal,
		runtime.attachments?.pickFile,
	);
}
