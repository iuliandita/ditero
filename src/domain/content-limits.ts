import { z } from "zod";

// Text limits count Unicode code points unless a field already used UTF-16.
export const CONTENT_LIMITS = {
	id: 256,
	sortKey: 256,
	title: 500,
	notes: 32_768,
	comment: 10_000,
	workspaceName: 100,
	workspaceNameInput: 200,
	labelName: 500,
	labelColor: 64,
	category: 500,
	listIcon: 128,
	savedName: 120,
	savedIcon: 64,
	panelTitle: 120,
	recurrenceRule: 4096,
	taskLabels: 50,
	templateTasks: 500,
	templateSubtasks: 100,
	templateRows: 500,
	quantity: 32,
	unit: 16,
	quantityInput: 256,
	timezone: 100,
	fallbackUserId: 200,
	viewRef: 64,
	homeViewRef: 200,
	pinnedViews: 200,
	keymapEntries: 100,
	keymapAction: 64,
	keymapBindings: 4,
	keymapSequence: 4,
	keymapKey: 24,
	workspaceSubset: 100,
	filterValues: 100,
	// Leaves room for the rest of a push under Zero's 10 MiB message ceiling.
	mutationBytes: 2 * 1024 * 1024,
} as const;

export function exceedsContentLength(value: string, maximum: number): boolean {
	if (value.length <= maximum) return false;
	let count = 0;
	for (const _ of value) {
		if (++count > maximum) return true;
	}
	return false;
}

// Preserve the storage limits that historically used String.length.
export function utf16String(maximum: number) {
	return z
		.string()
		.max(maximum)
		.superRefine((value, ctx) => {
			if (value.length > maximum)
				ctx.addIssue({
					code: "too_big",
					origin: "string",
					maximum,
					inclusive: true,
				});
		});
}
