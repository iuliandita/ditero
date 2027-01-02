import { useQuery, useZero } from "@rocicorp/zero/react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { m } from "../../../paraglide/messages.js";
import { queries } from "../../../zero/queries.ts";
import { usePrivateText } from "../../hooks/usePrivateField.ts";
import type { PrivateText } from "../../lib/e2e/private-text.ts";
import { webCryptoAvailable } from "../../lib/secure-context.ts";
import type { PrivateRows } from "./rows.ts";

type PrivateUi = typeof import("./private-ui.tsx");

type PrivateRowsState = {
	userId: string;
	text: PrivateText;
	ui: PrivateUi | null;
	rows: PrivateRows | null;
	failed: boolean;
	retry: () => void;
};

const PrivateRowsContext = createContext<PrivateRowsState | null>(null);

// Mounted only where the server offers private workspaces. Everything beyond
// the question whether this account has one waits for the answer, the code too.
export function PrivateRowsProvider({ children }: { children: ReactNode }) {
	// Without WebCrypto nothing could be opened, so nothing is asked for.
	const [capable] = useState(webCryptoAvailable);
	return capable ? <CapableProvider>{children}</CapableProvider> : children;
}

function CapableProvider({ children }: { children: ReactNode }) {
	const userId = useZero().userID ?? "";
	const text = usePrivateText(userId);
	const [workspaces] = useQuery(queries.privateWorkspaces.mine());
	const wanted = workspaces.length > 0;
	const [ui, setUi] = useState<PrivateUi | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const [rows, setRows] = useState<PrivateRows | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: A retry loads the same file again.
	useEffect(() => {
		if (!wanted || ui) return;
		let stopped = false;
		setFailed(false);
		import("./private-ui.tsx").then(
			(loaded) => {
				if (!stopped) setUi(loaded);
			},
			(error: unknown) => {
				if (stopped) return;
				console.error("Loading the private lists failed", error);
				setFailed(true);
			},
		);
		return () => {
			stopped = true;
		};
	}, [wanted, ui, attempt]);

	const retry = useCallback(() => setAttempt((n) => n + 1), []);
	const state = useMemo(
		() => (wanted ? { userId, text, ui, rows, failed, retry } : null),
		[wanted, userId, text, ui, rows, failed, retry],
	);
	return (
		<PrivateRowsContext.Provider value={state}>
			{children}
			{wanted && ui && (
				<ui.PrivateRowsSync
					workspaces={workspaces}
					text={text}
					onRows={setRows}
				/>
			)}
		</PrivateRowsContext.Provider>
	);
}

function LoadFailed({ retry }: { retry: () => void }) {
	return (
		<div role="alert" className="flex flex-col items-start gap-2 p-2 text-sm">
			<p className="text-muted-foreground">{m.private_lists_load_failed()}</p>
			<Button
				variant="outline"
				size="sm"
				className="min-h-11 md:min-h-8"
				onClick={retry}
			>
				{m.action_retry()}
			</Button>
		</div>
	);
}

// The private part of the sidebar and of the phone's Lists tab.
export function PrivateNav(props: {
	openListId: string | null;
	onOpenList: (id: string) => void;
	collapsed?: boolean;
	touch?: boolean;
}) {
	const state = useContext(PrivateRowsContext);
	if (state?.failed && !props.collapsed)
		return <LoadFailed retry={state.retry} />;
	if (!state?.ui || !state.rows) return null;
	const { ui, rows, text, userId } = state;
	return <ui.PrivateLists {...props} rows={rows} text={text} userId={userId} />;
}

export function PrivateList(props: { listId: string; onBack?: () => void }) {
	const state = useContext(PrivateRowsContext);
	if (state?.failed) return <LoadFailed retry={state.retry} />;
	if (!state?.ui || !state.rows)
		return <p className="text-muted-foreground">{m.app_loading()}</p>;
	const { ui, rows, text, userId } = state;
	return (
		<ui.PrivateListView {...props} rows={rows} text={text} userId={userId} />
	);
}
