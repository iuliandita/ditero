// Whether private edits were ever queued on this device for an account. Kept when
// saved keys are forgotten, because the edits may still wait then.
const keyOf = (userID: string) =>
	`ditero:private-edits:${encodeURIComponent(userID)}`;

/** False when the browser refuses to keep it. The edit must not be queued then. */
export function markPrivateEdits(userID: string): boolean {
	try {
		localStorage.setItem(keyOf(userID), "1");
		return true;
	} catch {
		return false;
	}
}

/** Undefined when the browser does not let it be read. */
export function privateEditsMarked(userID: string): boolean | undefined {
	try {
		return localStorage.getItem(keyOf(userID)) !== null;
	} catch {
		return undefined;
	}
}
