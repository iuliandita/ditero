import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { EarlierEditsScan } from "../../lib/earlier-edits.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { EarlierEditsNotice } from "./EarlierEditsNotice.tsx";

const TITLE = "Unsynced edits on this device";
const UNCHECKED = "Could not check all earlier offline data";
const EARLIER = "This version can&#x27;t send them, but it keeps them.";
const UNREADABLE = "not all of them can be read";
const READABLE = "make them again";
const UNOPENED = "Restart the app so it can try again";
const DELETE = "Delete damaged copy";
const LIST = "Local data is damaged";
const REPAIR = "Clear Ditero&#x27;s site or app data to repair it";
const KEEP = "Keep Ditero&#x27;s data";
const texts = [
	...[TITLE, UNCHECKED, EARLIER, UNREADABLE, READABLE, UNOPENED],
	...[LIST, REPAIR, KEEP],
];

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
		"a database that could not be checked",
		{ incomplete: true },
		[UNCHECKED, KEEP],
	],
	[
		"a damaged list of databases",
		{ incomplete: true, listDamaged: true },
		[LIST, REPAIR],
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
				recovery={{
					userId: "a",
					load: async () => ({ edits: [], incomplete: false }),
					canDownload: true,
					isCurrent: () => true,
				}}
				onDiscardDamaged={scan.damaged && (async () => {})}
				onDismiss={() => {}}
			/>
		</ConfirmProvider>,
	);
	expect(texts.filter((text) => html.includes(text))).toEqual(
		texts.filter((text) => shown.includes(text)),
	);
	expect(html.includes(DELETE)).toBe(scan.damaged !== undefined);
	expect(html).toContain("View unsynced edits");
});
