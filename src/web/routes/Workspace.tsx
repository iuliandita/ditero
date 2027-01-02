import { useQuery, useZero } from "@rocicorp/zero/react";
import {
	House,
	MoreHorizontal,
	Pencil,
	Pin,
	PinOff,
	Plus,
	Trash2,
} from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { runMutation } from "@/lib/run-mutation";
import {
	type NativeSettingsSection,
	settingsSectionFromPath,
} from "../../domain/native-settings.ts";
import { randomId } from "../../domain/random-id.ts";
import { keyBetween } from "../../domain/sort-key.ts";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import { mutators } from "../../zero/mutators.ts";
import { queries } from "../../zero/queries.ts";
import type { Folder, List, schema } from "../../zero/schema.gen.ts";
import { DashboardView } from "../components/dashboard/DashboardView.tsx";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";
import { FocusTimer } from "../components/focus/FocusTimer.tsx";
import {
	PrivateList,
	PrivateNav,
} from "../components/private/PrivateRowsProvider.tsx";
import { AccountSetupDialog } from "../components/setup/AccountSetupDialog.tsx";
import { AccountSetupPanel } from "../components/setup/AccountSetupPanel.tsx";
import {
	loadSetupWelcomeDismissed,
	offersSetupWelcome,
	saveSetupWelcomeDismissed,
	setupArrivalReducer,
	syncedSetupArrival,
} from "../components/setup/welcome.ts";
import { AppShell } from "../components/shell/AppShell.tsx";
import {
	BottomNav,
	type MobileTab,
	type Section,
} from "../components/shell/BottomNav.tsx";
import { CreateList } from "../components/shell/CreateList.tsx";
import { Fab } from "../components/shell/Fab.tsx";
import { FirstRunActions } from "../components/shell/FirstRunActions.tsx";
import { groupLists } from "../components/shell/grouping.ts";
import { MobileListIndex } from "../components/shell/MobileListIndex.tsx";
import { PageFrame } from "../components/shell/PageFrame.tsx";
import { RestrictedShell } from "../components/shell/RestrictedShell.tsx";
import { Sidebar } from "../components/shell/Sidebar.tsx";
import { SyncIndicator } from "../components/shell/SyncIndicator.tsx";
import { SyncNotice } from "../components/shell/SyncNotice.tsx";
import { TaskDraftNotice } from "../components/shell/TaskDraftNotice.tsx";
import { WorkspaceSwitcherSheet } from "../components/shell/WorkspaceSwitcher.tsx";
import { BackButton } from "../components/ui/back-button.tsx";
import { Button } from "../components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { ViewRenderer } from "../components/views/ViewRenderer.tsx";
import { FocusProvider } from "../focus/useFocusTimer.tsx";
import { useAccountSetup } from "../hooks/useAccountSetup.ts";
import { useDashboards } from "../hooks/useDashboards.ts";
import { useHints } from "../hooks/useHints.ts";
import { useNativeNotificationNavigation } from "../hooks/useNativeNotificationNavigation.ts";
import { useNativeTaskLinks } from "../hooks/useNativeTaskLinks.ts";
import { useSyncedTheme } from "../hooks/useSyncedTheme.ts";
import { useTaskImportActivationMap } from "../hooks/useTaskImportActivation.ts";
import { useUserPref } from "../hooks/useUserPref.ts";
import { useViews } from "../hooks/useViews.ts";
import { useWorkspaceDashboards } from "../hooks/useWorkspaceDashboards.ts";
import { useWorkspaceData } from "../hooks/useWorkspaceData.ts";
import { useWorkspaceRowActions } from "../hooks/useWorkspaceRowActions.ts";
import { useWorkspaceViews } from "../hooks/useWorkspaceViews.ts";
import { formatBinding } from "../keyboard/binding-label.ts";
import {
	type CommandHandlers,
	CommandProvider,
	useCommands,
} from "../keyboard/CommandContext.tsx";
import {
	actOnFocused,
	focusNext,
	focusPrev,
	openFocused,
} from "../keyboard/roving.ts";
import { runSelectionCommand } from "../keyboard/selection-commands.ts";
import { useEffectiveKeymap } from "../keyboard/useEffectiveKeymap.ts";
import { canCreateFolder, canCreateList } from "../lib/create-gates.ts";
import { shortcutHintVisible } from "../lib/hints.ts";
import {
	loadLastNavigation,
	saveLastNavigation,
} from "../lib/last-navigation.ts";
import type { Locale } from "../lib/locale.ts";
import { onMembersSheetRequest } from "../lib/members-sheet.ts";
import {
	useAccountStorageScope,
	useNativeAccount,
} from "../lib/native-account.tsx";
import { NATIVE_NAVIGATE_BACK } from "../lib/native-back.ts";
import { viewIcon } from "../lib/nav-icon.tsx";
import { useNavSections } from "../lib/nav-sections.ts";
import { recordRecent } from "../lib/recents.ts";
import { useIsDesktop, useMediaQuery } from "../lib/use-media-query.ts";
import { cn } from "../lib/utils.ts";
import { BUILTIN_VIEWS, DEFAULT_HOME } from "../views/builtins.ts";
import { dashboardHomeRef, resolveHomeRef } from "../views/home-ref.ts";
import { ListView } from "./ListView.tsx";
import { SettingsSurface } from "./SettingsSurface.tsx";
import { WorkspaceOverlays } from "./WorkspaceOverlays.tsx";
import {
	type WorkspaceContentAction,
	workspaceContentReducer,
} from "./workspace-content.ts";

function PaletteNavigation({ onNavigate }: { onNavigate: () => void }) {
	const { isOpen } = useCommands();
	useLayoutEffect(() => {
		if (isOpen) onNavigate();
	}, [isOpen, onNavigate]);
	return null;
}

// A restricted managed ("kid") account gets a wholly separate shell -- never the
// normal workspace UI. Branch here, before any normal-shell hook runs, keying off
// the kid's own managedAccounts row (userId === me && restricted). A normal user
// has no such row, so this is false on the first render regardless of sync state
// and their shell mounts unchanged.
export function Workspace({
	initialSetup = false,
	profileEmail,
}: {
	initialSetup?: boolean;
	profileEmail?: string;
} = {}) {
	const zero = useZero<typeof schema>();
	// Above the restricted/normal split so both shells get the synced theme.
	useSyncedTheme();
	const [managed, managedDetails] = useQuery(queries.managedAccounts.mine());
	const restricted = managed.some(
		(row) => row.userId === zero.userID && row.restricted,
	);
	if (restricted)
		return (
			<RestrictedShell notificationReady={managedDetails.type === "complete"} />
		);
	return (
		<NormalWorkspace
			notificationReady={managedDetails.type === "complete"}
			initialSetup={initialSetup}
			profileEmail={profileEmail}
		/>
	);
}

function NormalWorkspace({
	notificationReady,
	initialSetup,
	profileEmail,
}: {
	notificationReady: boolean;
	initialSetup: boolean;
	profileEmail?: string;
}) {
	const storageScope = useAccountStorageScope();
	const [setupDismissed, setSetupDismissed] = useState(() =>
		loadSetupWelcomeDismissed(storageScope),
	);
	const nativeAccount = useNativeAccount();
	const setup = useAccountSetup({
		currentLocale: getLocale(),
		profileEmail: nativeAccount?.profile.email ?? profileEmail,
	});
	const [setupExpanded, setSetupExpanded] = useState(initialSetup);
	const [setupDialogOpen, setSetupDialogOpen] = useState(false);
	const [setupArrival, dispatchSetupArrival] = useReducer(
		setupArrivalReducer,
		null,
	);
	const isDesktop = useIsDesktop();
	const zero = useZero<typeof schema>();
	const activation = useTaskImportActivationMap();
	const {
		workspaces,
		lists,
		folders,
		templates,
		tasks,
		labels,
		taskLabels,
		assignees,
		memberships,
		viewRowsLoading,
		notificationRowsReady,
		navigationRowsReady,
		roleByWorkspace,
		shareable,
		members,
		membershipWorkspaceIds,
		labelIdsByTask,
	} = useWorkspaceData();
	const { views: savedViews } = useViews();
	const { dashboards, loading: dashboardsLoading } = useDashboards();
	const { pref, setPref, loading: prefLoading } = useUserPref();
	const persistLocale = useCallback(
		(locale: Locale) => setPref({ locale }),
		[setPref],
	);
	const [activeId, setActiveId] = useState<string | null>(null);
	// Captured once: a scoped settings link must win over restored navigation.
	const [initialSettings] = useState(() =>
		nativeAccount ? null : settingsSectionFromPath(window.location.pathname),
	);
	const [savedNavigation] = useState(() => loadLastNavigation(storageScope));
	const [navigationRestored, setNavigationRestored] = useState(false);
	const [settingsSection, setSettingsSection] = useState<
		"account" | "appearance" | NativeSettingsSection
	>(initialSettings ?? "account");
	const [contentState, dispatchContent] = useReducer(
		workspaceContentReducer,
		initialSetup || initialSettings ? { kind: "settings" } : { kind: "home" },
	);
	useEffect(() => {
		if (
			contentState.kind !== "settings" &&
			(window.location.pathname === "/setup" ||
				settingsSectionFromPath(window.location.pathname))
		)
			window.history.replaceState(
				window.history.state,
				"",
				`/${window.location.search}${window.location.hash}`,
			);
	}, [contentState.kind]);
	const openListId = contentState.kind === "list" ? contentState.id : null;
	const openPrivateListId =
		contentState.kind === "private-list" ? contentState.id : null;
	const openDashboardId =
		contentState.kind === "dashboard" ? contentState.id : null;
	const section: Section =
		contentState.kind === "settings" ? "settings" : "lists";
	const [viewManager, setViewManager] = useState<
		{ mode: "create" } | { mode: "edit"; id: string } | null
	>(null);
	const [dashboardManager, setDashboardManager] = useState<
		{ mode: "create" } | { mode: "edit"; id: string } | null
	>(null);
	const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
	const [searchOpen, setSearchOpen] = useState(false);
	const [collapsed, setCollapsed] = useState(false);
	const [quickAddOpen, setQuickAddOpen] = useState(false);
	const [membersOpen, setMembersOpen] = useState(false);
	// Set only when the task detail asks for a workspace other than the active one.
	const [membersWorkspaceId, setMembersWorkspaceId] = useState<string | null>(
		null,
	);
	const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
	const navSections = useNavSections(storageScope);
	const [cheatOpen, setCheatOpen] = useState(false);
	// One-shot: a "dashboard:<id>" home ref lands on that dashboard after sync.
	const [homeApplied, setHomeApplied] = useState(false);
	// Rename target for the list row-action; null when the dialog is closed.
	const [renameTarget, setRenameTarget] = useState<List | null>(null);
	// Folder create/rename dialog target; null when closed.
	const [folderDialog, setFolderDialog] = useState<
		{ mode: "create" } | { mode: "rename"; folder: Folder } | null
	>(null);
	// "New list here": preselects the folder in the create-list form. The nonce
	// keys a remount, so picking the same folder twice re-seeds the select even
	// after the user changed it by hand.
	const [newListFolder, setNewListFolder] = useState<{
		id: string | null;
		nonce: number;
		fromWelcome?: boolean;
	} | null>(null);
	// First run just created this list: it opens ready to add to.
	const [arrival, setArrival] = useState<{
		listId: string;
		blank: boolean;
	} | null>(null);
	const navigationRequested = useRef(false);
	const cancelNavigationRestore = useCallback(() => {
		navigationRequested.current = true;
		setHomeApplied(true);
		dispatchSetupArrival({ kind: "cancel" });
	}, []);
	const navigateContent = useCallback(
		(action: WorkspaceContentAction) => {
			cancelNavigationRestore();
			dispatchContent(action);
		},
		[cancelNavigationRestore],
	);
	const openQuickAdd = useCallback(() => {
		// It adds to a standard list, which is not what is on screen.
		if (openPrivateListId) return;
		cancelNavigationRestore();
		setQuickAddOpen(true);
	}, [cancelNavigationRestore, openPrivateListId]);
	const newView = useCallback(() => {
		cancelNavigationRestore();
		setViewManager({ mode: "create" });
	}, [cancelNavigationRestore]);
	const newDashboard = useCallback(() => {
		cancelNavigationRestore();
		setDashboardManager({ mode: "create" });
	}, [cancelNavigationRestore]);
	const openMembers = () => {
		cancelNavigationRestore();
		setMembersWorkspaceId(null);
		setMembersOpen(true);
	};
	useEffect(
		() =>
			onMembersSheetRequest((workspaceId) => {
				setMembersWorkspaceId(workspaceId);
				setMembersOpen(true);
			}),
		[],
	);
	const openCreateWorkspace = () => {
		cancelNavigationRestore();
		setCreateWorkspaceOpen(true);
	};
	const openHome = useCallback(
		() => navigateContent({ kind: "home" }),
		[navigateContent],
	);
	const closeList = useCallback(
		(id: string) => navigateContent({ kind: "close", target: "list", id }),
		[navigateContent],
	);
	const closeView = useCallback(
		(id: string) => navigateContent({ kind: "close", target: "view", id }),
		[navigateContent],
	);
	const closeDashboard = useCallback(
		(id: string) => navigateContent({ kind: "close", target: "dashboard", id }),
		[navigateContent],
	);

	// Phones go back to the Lists tab, where they came from; desktop has its
	// index in the sidebar and goes home.
	const openIndex = useCallback(() => {
		setDetailTaskId(null);
		navigateContent({ kind: "index" });
	}, [navigateContent]);

	// "New list": the create-list form lives on the desktop landing and on the
	// mobile Lists tab, so land there first. The nonce remounts the form so it
	// focuses even when that surface is already open; a folder id preselects it.
	const startNewList = (folderId: string | null = null) => {
		if (isDesktop) openHome();
		else openIndex();
		setNewListFolder({ id: folderId, nonce: Date.now() });
	};
	const startFirstList = () => {
		if (isDesktop) openHome();
		else openIndex();
		setNewListFolder({ id: null, nonce: Date.now(), fromWelcome: true });
	};

	// Wait for missing rows to be confirmed before discarding a saved selection.
	useEffect(() => {
		if (navigationRestored) return;
		const saved = navigationRequested.current ? null : savedNavigation;
		const savedWorkspace = workspaces.find(
			(row) => row.id === saved?.workspaceId,
		);
		const savedList = lists.find(
			(row) =>
				row.id === saved?.listId && row.workspaceId === savedWorkspace?.id,
		);
		if (
			saved &&
			(!savedWorkspace || (saved.listId && !savedList)) &&
			!navigationRowsReady
		)
			return;
		const fallback =
			workspaces.find((row) => row.kind === "personal") ?? workspaces[0];
		const selectedWorkspaceId =
			lists.find((list) => list.id === openListId)?.workspaceId ?? activeId;
		const selectedWorkspace = navigationRequested.current
			? workspaces.find((row) => row.id === selectedWorkspaceId)
			: null;
		const workspace = selectedWorkspace ?? savedWorkspace ?? fallback;
		if (!workspace) return;
		setActiveId(workspace.id);
		if (savedList && !initialSetup && !initialSettings) {
			dispatchContent({ kind: "list", id: savedList.id });
			setHomeApplied(true);
		}
		setNavigationRestored(true);
	}, [
		navigationRestored,
		activeId,
		openListId,
		savedNavigation,
		workspaces,
		lists,
		navigationRowsReady,
		initialSetup,
		initialSettings,
	]);

	useEffect(() => {
		if (!navigationRestored || !navigationRowsReady) return;
		if (!workspaces.some((row) => row.id === activeId)) {
			const fallback =
				workspaces.find((row) => row.kind === "personal") ?? workspaces[0];
			setActiveId(fallback?.id ?? null);
			openHome();
		} else if (
			openListId &&
			!lists.some(
				(row) => row.id === openListId && row.workspaceId === activeId,
			)
		) {
			closeList(openListId);
		}
	}, [
		navigationRestored,
		navigationRowsReady,
		activeId,
		openListId,
		workspaces,
		lists,
		openHome,
		closeList,
	]);

	useEffect(() => {
		if (
			!navigationRestored ||
			!activeId ||
			!workspaces.some((row) => row.id === activeId)
		)
			return;
		if (contentState.kind === "settings") return;
		if (
			openListId &&
			!lists.some(
				(row) => row.id === openListId && row.workspaceId === activeId,
			)
		)
			return;
		saveLastNavigation(storageScope, {
			workspaceId: activeId,
			listId: openListId,
		});
	}, [
		navigationRestored,
		storageScope,
		activeId,
		openListId,
		contentState.kind,
		workspaces,
		lists,
	]);

	const activeLists = useMemo(
		() => lists.filter((l) => l.workspaceId === activeId),
		[lists, activeId],
	);
	const activeFolders = useMemo(
		() => folders.filter((f) => f.workspaceId === activeId),
		[folders, activeId],
	);
	const activeTemplates = useMemo(
		() => templates.filter((t) => t.workspaceId === activeId),
		[templates, activeId],
	);
	const groups = useMemo(
		() => groupLists(activeFolders, activeLists),
		[activeFolders, activeLists],
	);
	// Aggregate completion per project list for the index progress bars.
	const progressByList = useMemo(() => {
		const map = new Map<string, { done: number; total: number }>();
		for (const l of activeLists) {
			if (l.kind === "project") map.set(l.id, { done: 0, total: 0 });
		}
		for (const t of tasks) {
			const entry = map.get(t.listId);
			if (!entry) continue;
			entry.total++;
			if (t.done) entry.done++;
		}
		return map;
	}, [tasks, activeLists]);

	// --- List row actions -----------------------------------------------------
	const activeRole = activeId ? (roleByWorkspace.get(activeId) ?? null) : null;
	// A personal workspace can still hold legacy members from older installs;
	// the members panel is how its owner removes them.
	const canManageMembers =
		workspaces.find((w) => w.id === activeId)?.kind === "shared" ||
		memberships.filter((row) => row.workspaceId === activeId).length > 1;
	const canEditList = (listId: string) =>
		!viewRowsLoading &&
		tasks
			.filter((task) => task.listId === listId)
			.every((task) => activation.canWriteTask(task.id));
	const canEditFolder = (folderId: string) =>
		!viewRowsLoading &&
		activeLists
			.filter((list) => list.folderId === folderId)
			.every((list) => canEditList(list.id));

	async function submitRename(
		next: string,
		onError: (message: string) => void,
	) {
		const target = renameTarget;
		if (!target || next === target.title) return true;
		if (!canEditList(target.id)) {
			onError(m.activation_container_paused());
			return false;
		}
		return runMutation(
			zero.mutate(mutators.list.update({ id: target.id, title: next })),
			onError,
			m.activation_container_change_failed,
		);
	}

	async function submitFolderDialog(
		name: string,
		onError: (message: string) => void,
	) {
		const target = folderDialog;
		if (!target || !activeId) return false;
		if (target.mode === "rename") {
			const folder = target.folder;
			if (name === folder.name) return true;
			if (!canEditFolder(folder.id)) {
				onError(m.activation_container_paused());
				return false;
			}
			return runMutation(
				zero.mutate(mutators.folder.update({ id: folder.id, name })),
				onError,
				m.activation_container_change_failed,
			);
		}
		const lastKey = activeFolders.reduce<string | null>(
			(max, f) => (max == null || f.sortKey > max ? f.sortKey : max),
			null,
		);
		return runMutation(
			zero.mutate(
				mutators.folder.create({
					id: randomId(),
					workspaceId: activeId,
					name,
					sortKey: keyBetween(lastKey, null),
				}),
			),
			onError,
		);
	}

	function selectWorkspace(id: string) {
		cancelNavigationRestore();
		setActiveId(id);
		if (isDesktop || contentState.kind !== "index") openHome();
	}
	const openList = useCallback(
		(id: string) => {
			setDetailTaskId(null);
			navigateContent({ kind: "list", id });
			recordRecent(storageScope, { kind: "list", id });
		},
		[storageScope, navigateContent],
	);
	// Not recorded as recent or as the last place: both are stored.
	const openPrivateList = useCallback(
		(id: string) => {
			setDetailTaskId(null);
			navigateContent({ kind: "private-list", id });
		},
		[navigateContent],
	);
	const openView = useCallback(
		(id: string) => {
			setDetailTaskId(null);
			navigateContent({ kind: "view", id });
			recordRecent(storageScope, { kind: "view", id });
		},
		[storageScope, navigateContent],
	);
	const openDashboard = useCallback(
		(id: string) => {
			setDetailTaskId(null);
			navigateContent({ kind: "dashboard", id });
			recordRecent(storageScope, { kind: "dashboard", id });
		},
		[storageScope, navigateContent],
	);
	// A task found by search opens over its list: the docked panel on desktop,
	// the sheet on a phone.
	const openTask = useCallback(
		(taskId: string, listId: string) => {
			openList(listId);
			setDetailTaskId(taskId);
		},
		[openList],
	);
	useNativeTaskLinks(notificationReady && notificationRowsReady, (taskId) => {
		const task = tasks.find((row) => row.id === taskId);
		const list = task && lists.find((row) => row.id === task.listId);
		if (
			!task ||
			!list ||
			!workspaces.some((row) => row.id === list.workspaceId)
		)
			return false;
		setActiveId(list.workspaceId);
		openTask(task.id, list.id);
		return true;
	});
	useNativeNotificationNavigation(
		notificationReady && notificationRowsReady,
		(target) => {
			if (!workspaces.some((row) => row.id === target.workspaceId))
				return false;
			if (target.kind === "workspace") {
				selectWorkspace(target.workspaceId);
				return true;
			}
			const list = lists.find(
				(row) =>
					row.id === target.listId && row.workspaceId === target.workspaceId,
			);
			if (
				!list ||
				!tasks.some((row) => row.id === target.taskId && row.listId === list.id)
			)
				return false;
			setActiveId(target.workspaceId);
			openTask(target.taskId, list.id);
			return true;
		},
	);
	const arriveAt = useCallback(
		(listId: string, blank: boolean) => {
			openList(listId);
			setArrival({ listId, blank });
		},
		[openList],
	);
	useEffect(() => {
		if (arrival && openListId !== arrival.listId) setArrival(null);
	}, [arrival, openListId]);

	const { hints, shortcutsSeen } = useHints();
	const finePointer = useMediaQuery("(any-pointer: fine)");
	const cheatBinding = useEffectiveKeymap()["help.cheatSheet"]?.[0];
	const shortcutHintKey =
		cheatBinding && shortcutHintVisible(hints, finePointer)
			? formatBinding(cheatBinding)
			: null;
	useEffect(() => {
		if (cheatOpen) shortcutsSeen();
	}, [cheatOpen, shortcutsSeen]);
	// Back from settings returns where it was opened: on phones that is the tab
	// whose switcher opened it; desktop returns to the landing.
	const settingsReturn = useRef<"home" | "index">("home");
	const openSettings = useCallback(() => {
		setSettingsSection("account");
		setDetailTaskId(null);
		settingsReturn.current =
			!isDesktop && contentState.kind === "index" ? "index" : "home";
		navigateContent({ kind: "settings" });
	}, [isDesktop, contentState.kind, navigateContent]);
	const openAppearance = useCallback(() => {
		openSettings();
		setSettingsSection("appearance");
	}, [openSettings]);
	const dismissSetupWelcome = () => {
		saveSetupWelcomeDismissed(storageScope);
		setSetupDismissed(true);
	};
	// The created list opens once it has synced in; setup itself is server-side.
	useEffect(() => {
		const ready = syncedSetupArrival(setupArrival, lists);
		if (!ready) return;
		setActiveId(ready.workspaceId);
		arriveAt(ready.listId, false);
		dispatchSetupArrival({ kind: "cancel" });
	}, [setupArrival, lists, arriveAt]);
	// Flat drag-reorder within a folder group / ungrouped bucket writes only the
	// dragged list's sortKey (design 2.8). Cross-folder + folder ordering are out
	// of M1a scope: each group is its own DndContext, so a list can't leave it.
	function moveList(id: string, sortKey: string) {
		if (!canEditList(id)) {
			setWorkspaceActionError(m.activation_container_paused());
			return;
		}
		setWorkspaceActionError(null);
		zero
			.mutate(mutators.list.update({ id, sortKey }))
			.client.catch(() =>
				setWorkspaceActionError(m.activation_container_change_failed()),
			);
	}

	// --- Views wiring ---------------------------------------------------------
	// Home ref resolution: builtin/saved view, "dashboard:<id>", or (dangling/
	// garbage) DEFAULT_HOME — pure helper, unit-tested.
	const homeTarget = useMemo(
		() =>
			resolveHomeRef(pref.homeViewRef, {
				savedViewIds: savedViews.map((v) => v.id),
				dashboardIds: dashboards.map((d) => d.id),
			}),
		[pref.homeViewRef, savedViews, dashboards],
	);
	// The view surface's home: a dashboard home falls back to DEFAULT_HOME here
	// (used pre-sync and after backing out of the home dashboard). Phones land on
	// the Today tab whatever the home preference is, so the tab bar always names
	// what is on screen; the preference picks the desktop landing.
	const homeRef = !isDesktop
		? DEFAULT_HOME
		: homeTarget.kind === "view"
			? homeTarget.id
			: DEFAULT_HOME;
	// Navigating to the home view lands on the home surface itself, which also
	// carries the desktop create-list form and the first-run welcome.
	const openNavView = useCallback(
		(id: string) => {
			if (id !== homeRef) return openView(id);
			setDetailTaskId(null);
			openHome();
		},
		[homeRef, openView, openHome],
	);

	// Land on the home dashboard once both prefs and dashboards have synced (a
	// dangling ref already resolved to a view above). One-shot and gated on the
	// exclusive modes + section so it never hijacks navigation (e.g. Settings
	// opened before sync) or re-opens after Back.
	useEffect(() => {
		if (
			navigationRequested.current ||
			homeApplied ||
			!navigationRestored ||
			prefLoading ||
			dashboardsLoading
		)
			return;
		setHomeApplied(true);
		if (!isDesktop) return;
		if (homeTarget.kind !== "dashboard") return;
		if (contentState.kind !== "home") return;
		setDetailTaskId(null);
		dispatchContent({ kind: "dashboard", id: homeTarget.id });
	}, [
		homeApplied,
		navigationRestored,
		prefLoading,
		dashboardsLoading,
		homeTarget,
		contentState,
		isDesktop,
	]);
	const {
		pinnedViews,
		resolveView,
		isPinned,
		togglePin,
		setHome,
		deleteView,
		submitView,
	} = useWorkspaceViews({
		savedViews,
		pref,
		setPref,
		viewManager,
		setViewManager,
		onCloseView: closeView,
		openView,
	});

	// --- Dashboards wiring ------------------------------------------------------
	const openDashboardRow = openDashboardId
		? (dashboards.find((d) => d.id === openDashboardId) ?? null)
		: null;

	// Self-heal: if the open dashboard vanishes from the synced set (deleted by a
	// co-member, or opened from a stale cache right after a delete), fall back to
	// the home view instead of stranding the surface on "Dashboard not found".
	// Only after the row was seen once for this id — a fresh create's optimistic
	// row can land a render after openDashboard(id) and must not be kicked out.
	const seenDashboardId = useRef<string | null>(null);
	useEffect(() => {
		if (openDashboardRow) {
			seenDashboardId.current = openDashboardRow.id;
			return;
		}
		if (dashboardsLoading || !openDashboardId) return;
		if (seenDashboardId.current !== openDashboardId) return;
		closeDashboard(openDashboardId);
	}, [openDashboardRow, dashboardsLoading, openDashboardId, closeDashboard]);

	const {
		canEditDashboard,
		updateDashboardPanels,
		deleteDashboard,
		submitDashboard,
	} = useWorkspaceDashboards({
		dashboards,
		openDashboardRow,
		memberships,
		pref,
		setPref,
		dashboardManager,
		setDashboardManager,
		onCloseDashboard: closeDashboard,
		openDashboard,
	});

	// Stable prop objects for DashboardView's panel evaluation (same synced sets
	// the ViewRenderer surface consumes).
	const panelData = useMemo(
		() => ({ tasks, lists, labels, taskLabels, assignees }),
		[tasks, lists, labels, taskLabels, assignees],
	);
	const panelIds = useMemo(
		() => ({ currentUserId: zero.userID ?? "", membershipWorkspaceIds }),
		[zero.userID, membershipWorkspaceIds],
	);

	const {
		containerError: workspaceActionError,
		setContainerError: setWorkspaceActionError,
		buildListActions,
		buildFolderActions,
		buildViewActions,
		buildDashboardActions,
	} = useWorkspaceRowActions({
		tasks,
		activeLists,
		activeFolders,
		canEditList,
		canEditFolder,
		roleByWorkspace,
		savedViews,
		onOpenHome: openHome,
		onCloseList: closeList,
		setNewListFolder,
		setRenameTarget: (next) => {
			cancelNavigationRestore();
			setRenameTarget(next);
		},
		setFolderDialog: (next) => {
			cancelNavigationRestore();
			setFolderDialog(next);
		},
		setViewManager: (next) => {
			cancelNavigationRestore();
			setViewManager(next);
		},
		setDashboardManager: (next) => {
			cancelNavigationRestore();
			setDashboardManager(next);
		},
		setHome,
		onDeleteView: (view) => void deleteView(view),
		onDeleteDashboard: (dashboard) => void deleteDashboard(dashboard),
	});

	const detailTask = detailTaskId
		? (tasks.find((t) => t.id === detailTaskId) ?? null)
		: null;
	const detailList = detailTask
		? (lists.find((l) => l.id === detailTask.listId) ?? null)
		: null;

	// Desktop has no index surface of its own (the sidebar is the index), so a
	// viewport that grows past md while on the Lists tab lands home.
	const showsHome =
		contentState.kind === "home" ||
		(isDesktop && contentState.kind === "index");
	// The view shown when no list, dashboard or settings surface is open: an
	// explicitly opened one, else home.
	const activeViewId = showsHome
		? homeRef
		: contentState.kind === "view"
			? contentState.id
			: null;
	// Phones: Today and Lists are tabs. Today is its own tab whatever the home
	// view is; everything reached from the Lists tab keeps Lists current.
	const mobileTab: MobileTab | null =
		contentState.kind === "settings"
			? null
			: activeViewId === "today"
				? "today"
				: "lists";
	const isTabRoot =
		contentState.kind === "home" ||
		contentState.kind === "index" ||
		(contentState.kind === "view" && contentState.id === "today");
	useEffect(() => {
		function back(event: Event) {
			if (detailTaskId) setDetailTaskId(null);
			else if (newListFolder) setNewListFolder(null);
			else if (contentState.kind === "settings")
				dispatchContent({ kind: settingsReturn.current });
			else if (!isTabRoot) openIndex();
			else return;
			event.preventDefault();
		}
		window.addEventListener(NATIVE_NAVIGATE_BACK, back);
		return () => window.removeEventListener(NATIVE_NAVIGATE_BACK, back);
	}, [contentState.kind, detailTaskId, isTabRoot, newListFolder, openIndex]);

	function selectTab(tab: MobileTab) {
		if (tab === "lists") openIndex();
		else openNavView("today");
	}

	// Command handlers injected into the palette/keyboard system. palette.open and
	// search.open are owned by the provider (it holds the open state). Movement +
	// toggle drive roving DOM focus over the [data-kbd-nav] task rows TaskRow marks.
	// Nav handlers route through the canonical open* helpers (useCallback,
	// stable); the provider keeps the map in a ref, so identity churn from
	// firstDashboardId changes is harmless.
	const firstDashboardId = dashboards[0]?.id ?? null;
	const commandHandlers = useMemo<CommandHandlers>(
		() => ({
			"task.create": openQuickAdd,
			"settings.open": () => openSettings(),
			"nav.down": () => focusNext(),
			"nav.up": () => focusPrev(),
			"nav.open": () => openFocused(),
			"task.toggleDone": () => actOnFocused("toggle"),
			"task.delete": () => actOnFocused("delete"),
			"row.menu": () => actOnFocused("menu"),
			"help.cheatSheet": () => setCheatOpen(true),
			"nav.today": () => openNavView("today"),
			"view.new": newView,
			// First dashboard in sidebar (sortKey) order; silent no-op when none
			// exist (matches the movement handlers' posture — no toast idiom).
			"nav.dashboard": () => {
				if (firstDashboardId) openDashboard(firstDashboardId);
			},
			"dashboard.new": newDashboard,
			"selection.toggle": () => runSelectionCommand("toggle"),
			"selection.extendDown": () => runSelectionCommand("extendDown"),
			"selection.extendUp": () => runSelectionCommand("extendUp"),
			"selection.all": () => runSelectionCommand("all"),
			"selection.clear": () => runSelectionCommand("clear"),
		}),
		[
			firstDashboardId,
			openNavView,
			openDashboard,
			openSettings,
			openQuickAdd,
			newView,
			newDashboard,
		],
	);

	const activeView = activeViewId ? resolveView(activeViewId) : null;
	const HeaderIcon = activeView ? viewIcon(activeView) : null;

	const createListForm = (
		<CreateList
			key={newListFolder?.nonce ?? "default"}
			autoFocus={newListFolder !== null}
			initialFolderId={newListFolder?.id ?? null}
			workspaceId={activeId ?? ""}
			lists={activeLists}
			folders={activeFolders}
			templates={activeTemplates}
			onCreated={(listId, blank) => {
				const fromWelcome = newListFolder?.fromWelcome === true;
				setNewListFolder(null);
				if (fromWelcome) arriveAt(listId, blank);
			}}
			onCancel={() => setNewListFolder(null)}
		/>
	);

	let content: React.ReactNode;
	if (contentState.kind === "settings") {
		content = (
			<SettingsSurface
				initialSection={settingsSection}
				setupPanel={
					<AccountSetupPanel
						setup={setup}
						expanded={setupExpanded}
						onOpen={() => setSetupExpanded(true)}
						onLeave={() => {
							setSetupExpanded(false);
							navigateContent({ kind: settingsReturn.current });
						}}
					/>
				}
				activeId={activeId}
				activeRole={activeRole}
				isDesktop={isDesktop}
				persistLocale={persistLocale}
				onBack={() => navigateContent({ kind: settingsReturn.current })}
				autoFocusBack={!isDesktop}
				onOpenList={openList}
			/>
		);
	} else if (openListId) {
		content = (
			<PageFrame measure="reading">
				<ListView
					listId={openListId}
					listActions={buildListActions}
					onBack={!isDesktop ? openIndex : undefined}
					onQuickAdd={openQuickAdd}
					arrival={arrival?.listId === openListId ? arrival : null}
				/>
			</PageFrame>
		);
	} else if (openPrivateListId) {
		content = (
			<PageFrame measure="reading">
				<PrivateList
					listId={openPrivateListId}
					onBack={!isDesktop ? openIndex : undefined}
				/>
			</PageFrame>
		);
	} else if (!isDesktop && contentState.kind === "index") {
		content = (
			<MobileListIndex
				switcher={
					<WorkspaceSwitcherSheet
						workspaces={workspaces}
						activeId={activeId}
						onSelect={selectWorkspace}
						onManageMembers={openMembers}
						onCreateWorkspace={openCreateWorkspace}
						canManageMembers={canManageMembers}
						onOpenSettings={openSettings}
						onOpenAppearance={openAppearance}
					/>
				}
				createList={createListForm}
				groups={groups}
				privateNav={
					<PrivateNav openListId={null} onOpenList={openPrivateList} touch />
				}
				progressByList={progressByList}
				canEditList={canEditList}
				onMoveList={moveList}
				onOpenList={openList}
				canCreateList={canCreateList(activeRole)}
				onNewListInFolder={startNewList}
				views={BUILTIN_VIEWS.filter((v) => v.id !== "today")}
				pinnedViews={pinnedViews}
				onOpenView={openView}
				onNewView={newView}
				dashboards={dashboards}
				onOpenDashboard={openDashboard}
				onNewDashboard={newDashboard}
				isSectionOpen={navSections.isOpen}
				onToggleSection={navSections.toggle}
			/>
		);
	} else if (openDashboardId) {
		content = (
			<PageFrame measure="wide">
				{openDashboardRow ? (
					// Keyed so edit mode never carries over between dashboards. The
					// boundary keeps a panel-body throw (e.g. a bad rrule) inline
					// instead of white-screening; resetKey clears it on switch.
					<ErrorBoundary
						key={openDashboardRow.id}
						resetKey={openDashboardRow.id}
						onReset={() => closeDashboard(openDashboardRow.id)}
					>
						<DashboardView
							dashboard={openDashboardRow}
							canEdit={canEditDashboard}
							onUpdate={(panels, onError) =>
								updateDashboardPanels(openDashboardRow.id, panels, onError)
							}
							onEditDashboard={() =>
								setDashboardManager({ mode: "edit", id: openDashboardRow.id })
							}
							onDeleteDashboard={() => void deleteDashboard(openDashboardRow)}
							onSetHome={
								isDesktop
									? () => setHome(dashboardHomeRef(openDashboardRow.id))
									: undefined
							}
							isHome={
								pref.homeViewRef === dashboardHomeRef(openDashboardRow.id)
							}
							onBack={() =>
								isDesktop ? closeDashboard(openDashboardRow.id) : openIndex()
							}
							data={panelData}
							ids={panelIds}
							views={savedViews}
							folders={folders}
							members={members}
							workspaces={workspaces}
							onOpenTask={(t) => {
								cancelNavigationRestore();
								setDetailTaskId(t.id);
							}}
							onOpenView={openView}
						/>
					</ErrorBoundary>
				) : (
					<p className="text-sm text-muted-foreground">
						{m.dashboard_not_found()}
					</p>
				)}
			</PageFrame>
		);
	} else {
		// No list open: the view surface (an explicitly opened view, or the home
		// view on the landing). On the desktop landing the workspace heading and
		// create-list form stay rendered below; phones keep those on the Lists tab.
		const isLanding = showsHome;
		content = (
			<PageFrame
				measure={
					activeView && activeView.display.layout !== "list"
						? "wide"
						: "reading"
				}
			>
				{/* Desktop lists live in the sidebar; the create form appears here
				    only when a "New list" action asks for it, above the view so it
				    is in sight. */}
				{isLanding && isDesktop && newListFolder && createListForm}
				{activeView ? (
					<section aria-label={activeView.name} data-testid="view-surface">
						<div
							className={cn(
								"mb-3 flex items-center gap-2",
								// The phone header already shows the title; the heading stays
								// for screen readers.
								!isDesktop && isTabRoot && "sr-only",
							)}
						>
							{!isDesktop && !isTabRoot && (
								<BackButton size="compact" onClick={openIndex} />
							)}
							{HeaderIcon && (
								<HeaderIcon
									aria-hidden
									className="size-5 shrink-0 text-muted-foreground"
								/>
							)}
							<h1 className="min-w-0 flex-1 break-words text-lg font-semibold">
								{activeView.name}
							</h1>
							{isDesktop && (
								<Button
									type="button"
									data-testid="desktop-add-task"
									onClick={openQuickAdd}
									disabled={!activeId || !canCreateList(activeRole)}
								>
									<Plus aria-hidden /> {m.list_add_task()}
								</Button>
							)}
							{/* Phones always land on Today, so "Set as home" would do
							    nothing visible there; a built-in view then has no
							    actions at all and shows no menu. */}
							{(isDesktop || activeView.saved) && (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={m.view_actions()}
											data-testid="view-actions"
										>
											<MoreHorizontal />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										{isDesktop && (
											<DropdownMenuCheckboxItem
												data-testid="view-set-home"
												checked={
													homeTarget.kind === "view" &&
													activeView.id === homeTarget.id
												}
												onSelect={() => setHome(activeView.id)}
											>
												<House /> {m.view_set_home()}
											</DropdownMenuCheckboxItem>
										)}
										{activeView.saved && (
											<>
												<DropdownMenuItem
													data-testid="view-pin"
													onSelect={() => togglePin(activeView.id)}
												>
													{isPinned(activeView.id) ? (
														<>
															<PinOff /> {m.view_unpin()}
														</>
													) : (
														<>
															<Pin /> {m.view_pin()}
														</>
													)}
												</DropdownMenuItem>
												<DropdownMenuItem
													data-testid="view-edit"
													onSelect={() => {
														cancelNavigationRestore();
														setViewManager({ mode: "edit", id: activeView.id });
													}}
												>
													<Pencil /> {m.view_menu_edit()}
												</DropdownMenuItem>
												<DropdownMenuSeparator />
												<DropdownMenuItem
													data-testid="view-delete"
													className="text-destructive"
													onSelect={() => {
														if (activeView.saved)
															void deleteView(activeView.saved);
													}}
												>
													<Trash2 /> {m.view_menu_delete()}
												</DropdownMenuItem>
											</>
										)}
									</DropdownMenuContent>
								</DropdownMenu>
							)}
							{/* The tab roots carry it in the shell header instead. */}
							{!isDesktop && !isTabRoot && <SyncIndicator placement="header" />}
						</div>
						{/* A malformed synced view (a co-member's bad filter/display) can
						    throw in the renderer; the boundary keeps it inline instead of
						    white-screening. resetKey clears the error on view switch. */}
						<ErrorBoundary
							resetKey={activeView.id}
							onReset={() => closeView(activeView.id)}
						>
							<ViewRenderer
								filter={activeView.filter}
								display={activeView.display}
								tasks={tasks}
								lists={lists}
								workspaces={workspaces}
								folders={folders}
								labels={labels}
								taskLabels={taskLabels}
								assignees={assignees}
								members={members}
								currentUserId={zero.userID ?? ""}
								membershipWorkspaceIds={membershipWorkspaceIds}
								loading={viewRowsLoading}
								onOpenTask={(t) => {
									cancelNavigationRestore();
									setDetailTaskId(t.id);
								}}
								firstRun={
									isLanding && activeId && canCreateList(activeRole) ? (
										<FirstRunActions
											workspaceId={activeId}
											lists={activeLists}
											onCreateList={startFirstList}
											onOpenList={(id) => arriveAt(id, false)}
										/>
									) : undefined
								}
							/>
						</ErrorBoundary>
					</section>
				) : (
					<p className="text-sm text-muted-foreground">{m.view_not_found()}</p>
				)}
			</PageFrame>
		);
	}

	return (
		<FocusProvider>
			<CommandProvider handlers={commandHandlers}>
				<PaletteNavigation onNavigate={cancelNavigationRestore} />
				<AppShell
					sidebar={
						// Render (not CSS-hide) per viewport so a list title never exists
						// twice in the DOM — the mobile index renders the same titles.
						isDesktop ? (
							<Sidebar
								workspaces={workspaces}
								activeId={activeId}
								onSelectWorkspace={selectWorkspace}
								onManageMembers={openMembers}
								onCreateWorkspace={openCreateWorkspace}
								canManageMembers={canManageMembers}
								groups={groups}
								privateNav={
									<PrivateNav
										openListId={openPrivateListId}
										onOpenList={openPrivateList}
										collapsed={collapsed}
									/>
								}
								progressByList={progressByList}
								openListId={openListId}
								onOpenList={openList}
								listActions={buildListActions}
								folderActions={buildFolderActions}
								onNewList={() => startNewList()}
								onNewListInFolder={startNewList}
								canCreateList={canCreateList(activeRole)}
								onNewFolder={() => {
									cancelNavigationRestore();
									setFolderDialog({ mode: "create" });
								}}
								canCreateFolder={canCreateFolder(activeRole)}
								builtinViews={BUILTIN_VIEWS}
								pinnedViews={pinnedViews}
								activeViewId={activeViewId}
								onOpenView={openNavView}
								onNewView={newView}
								viewActions={buildViewActions}
								dashboards={dashboards}
								activeDashboardId={openDashboardId}
								onOpenDashboard={openDashboard}
								onNewDashboard={newDashboard}
								dashboardActions={buildDashboardActions}
								isSectionOpen={navSections.isOpen}
								onToggleSection={navSections.toggle}
								section={section}
								onOpenSettings={openSettings}
								onOpenAppearance={openAppearance}
								shortcutHintKey={shortcutHintKey}
								onOpenShortcuts={() => setCheatOpen(true)}
								collapsed={collapsed}
								onToggleCollapsed={() => setCollapsed((c) => !c)}
							/>
						) : null
					}
					bottomNav={
						<BottomNav
							tab={mobileTab}
							onTab={selectTab}
							onSearch={() => {
								cancelNavigationRestore();
								setSearchOpen(true);
							}}
						/>
					}
					// Settings is not a place to add tasks, and the button would sit on
					// its controls. A private list cannot be added to yet.
					fab={
						contentState.kind === "settings" || openPrivateListId ? null : (
							<Fab onOpen={openQuickAdd} />
						)
					}
				>
					{!isDesktop && isTabRoot && (
						// Phones: the page title and, at the end, status. The workspace
						// switcher belongs to the Lists block, not to account-wide Today.
						<header
							data-testid="phone-header"
							data-workspace-id={activeId ?? undefined}
							className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b bg-background ps-4 pe-2"
						>
							<span
								aria-hidden
								className="min-w-0 flex-1 truncate text-lg font-semibold"
							>
								{contentState.kind === "index"
									? m.nav_lists()
									: (activeView?.name ?? "")}
							</span>
							<SyncIndicator placement="header" />
						</header>
					)}
					<SyncNotice />
					<TaskDraftNotice
						tasks={tasks}
						onOpen={(task) => {
							const list = lists.find((row) => row.id === task.listId);
							if (!list) return;
							setActiveId(list.workspaceId);
							openTask(task.id, list.id);
						}}
					/>
					{workspaceActionError && (
						<p
							role="alert"
							className="mx-4 mt-3 rounded-lg border border-destructive/30 p-3 text-sm text-destructive"
						>
							{workspaceActionError}
						</p>
					)}
					{showsHome &&
						offersSetupWelcome({
							workspaceKind: workspaces.find((w) => w.id === activeId)?.kind,
							role: activeId ? roleByWorkspace.get(activeId) : undefined,
							listCount: activeLists.length,
							outcome: setup.outcome,
							authoritative: setup.authoritative,
							listsReady: navigationRowsReady,
							managed: setup.managed,
							dismissed: setupDismissed,
						}) &&
						!detailTaskId &&
						!searchOpen &&
						!newListFolder &&
						!createWorkspaceOpen && (
							<aside
								aria-label={m.setup_title()}
								className="mx-4 mt-4 flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm"
							>
								<p className="min-w-0 basis-full sm:flex-1">
									{m.setup_pending()}
								</p>
								<Button
									variant="outline"
									className="min-h-11"
									onClick={() => setSetupDialogOpen(true)}
								>
									{m.setup_open()}
								</Button>
								<Button
									variant="ghost"
									className="min-h-11"
									onClick={dismissSetupWelcome}
								>
									{m.sync_rejected_dismiss()}
								</Button>
							</aside>
						)}
					{content}
				</AppShell>

				<AccountSetupDialog
					setup={setup}
					open={setupDialogOpen}
					onClose={() => setSetupDialogOpen(false)}
					onDone={(done) => {
						setSetupDialogOpen(false);
						if (done) dispatchSetupArrival({ kind: "arrive", arrival: done });
					}}
				/>
				<WorkspaceOverlays
					isDesktop={isDesktop}
					activeId={activeId}
					openListId={openListId}
					workspaces={workspaces}
					lists={lists}
					activeLists={activeLists}
					folders={folders}
					labels={labels}
					tasks={tasks}
					savedViews={savedViews}
					dashboards={dashboards}
					shareable={shareable}
					members={members}
					labelIdsByTask={labelIdsByTask}
					createWorkspaceOpen={createWorkspaceOpen}
					onCreateWorkspaceClose={() => setCreateWorkspaceOpen(false)}
					onWorkspaceCreated={(id) => {
						setCreateWorkspaceOpen(false);
						selectWorkspace(id);
					}}
					membersOpen={membersOpen}
					membersWorkspaceId={membersWorkspaceId}
					onMembersOpenChange={setMembersOpen}
					quickAddOpen={quickAddOpen}
					onQuickAddOpenChange={setQuickAddOpen}
					viewManager={viewManager}
					onViewManagerClose={() => setViewManager(null)}
					onSubmitView={submitView}
					dashboardManager={dashboardManager}
					onDashboardManagerClose={() => setDashboardManager(null)}
					onSubmitDashboard={submitDashboard}
					renameTarget={renameTarget}
					onRenameClose={() => setRenameTarget(null)}
					onSubmitRename={submitRename}
					folderDialog={folderDialog}
					onFolderDialogClose={() => setFolderDialog(null)}
					onSubmitFolderDialog={submitFolderDialog}
					detailTask={detailTask}
					detailList={detailList}
					onDetailClose={() => setDetailTaskId(null)}
					searchOpen={searchOpen}
					onSearchSelect={(taskId, listId) => {
						setSearchOpen(false);
						openTask(taskId, listId);
					}}
					onSearchClose={() => setSearchOpen(false)}
					cheatOpen={cheatOpen}
					onCheatOpenChange={setCheatOpen}
					onOpenList={openList}
					onOpenView={openView}
					onOpenDashboard={openDashboard}
					onOpenTask={openTask}
				/>
				<FocusTimer />
			</CommandProvider>
		</FocusProvider>
	);
}
