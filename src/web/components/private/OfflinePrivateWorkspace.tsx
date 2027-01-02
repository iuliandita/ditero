import { useQuery } from "@rocicorp/zero/react";
import { useState } from "react";
import { m } from "../../../paraglide/messages.js";
import { queries } from "../../../zero/queries.ts";
import { useKeyring } from "../../lib/e2e/KeyringProvider.tsx";
import { readOfflineAccount } from "../../lib/e2e/offline-store.ts";
import { OfflineZeroProvider } from "../../lib/zero-offline.tsx";
import {
	PrivateList,
	PrivateNav,
	PrivateRowsProvider,
} from "./PrivateRowsProvider.tsx";

// The saved private lists, to read while the server cannot be reached. Locking
// takes them off the page and closes their client.
export function OfflinePrivateWorkspace() {
	const { userId, privateOffline } = useKeyring();
	const [openListId, setOpenListId] = useState<string | null>(null);
	if (!privateOffline || readOfflineAccount()?.userId !== userId) return null;
	return (
		<div
			data-testid="private-offline"
			className="w-full max-w-xl border-t pt-4 text-start"
		>
			<OfflineZeroProvider userID={userId}>
				<PrivateRowsProvider>
					<SavedLists openListId={openListId} onOpenList={setOpenListId} />
				</PrivateRowsProvider>
			</OfflineZeroProvider>
		</div>
	);
}

function SavedLists({
	openListId,
	onOpenList,
}: {
	openListId: string | null;
	onOpenList: (id: string | null) => void;
}) {
	const [workspaces] = useQuery(queries.privateWorkspaces.mine());
	if (workspaces.length === 0)
		return <p role="status">{m.private_offline_none()}</p>;
	return openListId ? (
		<PrivateList
			key={openListId}
			listId={openListId}
			onBack={() => onOpenList(null)}
		/>
	) : (
		<PrivateNav openListId={null} onOpenList={onOpenList} touch />
	);
}
