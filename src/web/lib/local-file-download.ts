import type { AttachmentFileWriter } from "./e2e/download.ts";
import type { AttachmentRuntime } from "./e2e/runtime.ts";

export async function downloadLocalTextFile(
	{ filename, text, type }: { filename: string; text: string; type: string },
	signal: AbortSignal,
	pickFile?: AttachmentRuntime["pickFile"],
): Promise<void> {
	signal.throwIfAborted();
	if (pickFile) {
		const destination = await pickFile(filename, signal);
		let writer: AttachmentFileWriter | undefined;
		try {
			signal.throwIfAborted();
			writer = await destination.createWritable();
			const bytes = new TextEncoder().encode(text);
			for (let offset = 0; offset < bytes.length; offset += 32768) {
				signal.throwIfAborted();
				await writer.write(bytes.subarray(offset, offset + 32768));
			}
			signal.throwIfAborted();
			await writer.close();
		} catch (error) {
			await writer?.abort().catch(() => undefined);
			await destination.cancel?.().catch(() => undefined);
			throw error;
		}
		return;
	}
	const url = URL.createObjectURL(new Blob([text], { type }));
	try {
		const anchor = document.createElement("a");
		anchor.href = url;
		anchor.download = filename;
		anchor.click();
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}
