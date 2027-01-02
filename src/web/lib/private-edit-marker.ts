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

export function privateEditsMarked(userID: string): boolean {
	try {
		return localStorage.getItem(keyOf(userID)) !== null;
	} catch {
		// Nothing could be marked here either.
		return false;
	}
}
