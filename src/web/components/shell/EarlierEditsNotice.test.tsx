import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { EarlierEditsNotice } from "./EarlierEditsNotice.tsx";

const TITLE = "Unsynced edits on this device";
const UNCHECKED = "Could not check all earlier offline data";
const DAMAGED = "not all of them can be read";
const DELETE = "Delete damaged copy";

it.each([
	["readable edits", { found: true }, [TITLE], [UNCHECKED, DAMAGED]],
	["some edits lost", { found: true, unreadable: true }, [TITLE, DAMAGED], []],
	[
		"nothing readable",
		{ found: false, unreadable: true },
		[UNCHECKED, DAMAGED],
		[TITLE],
	],
])("offers to delete a damaged copy with %s and says what is known", (_, props, shown, hidden) => {
	const html = renderToStaticMarkup(
		<ConfirmProvider>
			<EarlierEditsNotice
				incomplete={false}
				onDiscardDamaged={async () => {}}
				onDismiss={() => {}}
				{...props}
			/>
		</ConfirmProvider>,
	);
	for (const text of [...shown, DELETE]) expect(html).toContain(text);
	for (const text of hidden) expect(html).not.toContain(text);
});

it("offers no deletion without a damaged copy", () => {
	const html = renderToStaticMarkup(
		<ConfirmProvider>
			<EarlierEditsNotice found incomplete={false} onDismiss={() => {}} />
		</ConfirmProvider>,
	);
	expect(html).toContain(TITLE);
	expect(html).not.toContain(DELETE);
});
