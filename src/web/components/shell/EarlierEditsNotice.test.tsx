import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { EarlierEditsScan } from "../../lib/earlier-edits.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { EarlierEditsNotice } from "./EarlierEditsNotice.tsx";

const TITLE = "Unsynced edits on this device";
const UNCHECKED = "Could not check all earlier offline data";
const EARLIER = "ask whoever runs your server";
const UNREADABLE = "not all of them can be read";
const READABLE = "make them again";
const UNOPENED = "Restart the app so it can try again";
const DELETE = "Delete damaged copy";
const texts = [TITLE, UNCHECKED, EARLIER, UNREADABLE, READABLE, UNOPENED];

it.each<[string, Partial<EarlierEditsScan>, string[]]>([
	["an earlier database", { found: ["a"] }, [TITLE, EARLIER]],
	[
		"a damaged copy with readable edits",
		{ found: ["a"], damaged: { names: ["a"], unreadable: [] } },
		[TITLE, READABLE],
	],
	[
		"a damaged copy with some edits lost",
		{ found: ["a"], damaged: { names: ["a"], unreadable: ["a"] } },
		[TITLE, UNREADABLE],
	],
	[
		"a damaged copy with nothing readable",
		{ damaged: { names: ["a"], unreadable: ["a"] } },
		[UNCHECKED, UNREADABLE],
	],
	[
		"a damaged copy next to an earlier database",
		{ found: ["a", "b"], damaged: { names: ["a"], unreadable: [] } },
		[TITLE, EARLIER, READABLE],
	],
	[
		"a database that did not open",
		{ found: ["a"], unopened: "a" },
		[TITLE, UNOPENED],
	],
])("says what is known about %s", (_, scan, shown) => {
	const html = renderToStaticMarkup(
		<ConfirmProvider>
			<EarlierEditsNotice
				scan={{ found: [], incomplete: false, ...scan }}
				onDiscardDamaged={scan.damaged && (async () => {})}
				onDismiss={() => {}}
			/>
		</ConfirmProvider>,
	);
	expect(texts.filter((text) => html.includes(text))).toEqual(
		texts.filter((text) => shown.includes(text)),
	);
	expect(html.includes(DELETE)).toBe(scan.damaged !== undefined);
});
