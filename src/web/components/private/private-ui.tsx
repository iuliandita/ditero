import { useQuery, useZero } from "@rocicorp/zero/react";
import { Circle, CircleCheck, Lock } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { sortTasks } from "../../../domain/task-sort.ts";
import { m } from "../../../paraglide/messages.js";
import { queries } from "../../../zero/queries.ts";
import type { List, Task, Workspace } from "../../../zero/schema.gen.ts";
import {
	usePrivateField,
	usePrivateKeyStatus,
} from "../../hooks/usePrivateField.ts";
import type {
	PrivateText,
	PrivateTextState,
} from "../../lib/e2e/private-text.ts";
import { formatDue } from "../../lib/task-display.ts";
import { unlockedKeys } from "../../lib/unlocked-keys.ts";
import { CompletedSection } from "../list/CompletedSection.tsx";
import { UnlockToRead, usePrivateLocked } from "../shell/PrivateEditText.tsx";
import { privateTextProblem } from "../shell/private-text-problem.ts";
import { NavGroup } from "../shell/Sidebar.tsx";
import { BackButton } from "../ui/back-button.tsx";
import { RetryNotice } from "./RetryNotice.tsx";
import {
	fieldOf,
	listsIn,
	type PrivateRows,
	storedIn,
	tasksIn,
} from "./rows.ts";

// Loaded on its own, and only for accounts with a private workspace.

export function PrivateRowsSync({
	userId,
	workspaces,
	text,
	onRows,
}: {
	userId: string;
	workspaces: readonly Workspace[];
	text: PrivateText;
	onRows: (rows: PrivateRows | null) => void;
}) {
	const [memberships] = useQuery(queries.privateMemberships.mine());
	const [lists, listDetails] = useQuery(queries.privateLists.mine());
	const [tasks, taskDetails] = useQuery(queries.privateTasks.mine());
	const [habitLogs] = useQuery(queries.privateHabitLogs.mine());
	const offline = useZero().server === null;
	const complete = [listDetails, taskDetails].every(
		({ type }) => type === "complete" || (offline && type === "cached"),
	);
	const rows = useMemo(
		() => ({
			workspaces,
			memberships,
			lists,
			tasks,
			habitLogs,
			complete,
			offline,
		}),
		[workspaces, memberships, lists, tasks, habitLogs, complete, offline],
	);
	const workspaceIds = useMemo(
		() => workspaces.map(({ id }) => id),
		[workspaces],
	);
	const keyStatus = usePrivateKeyStatus(userId, workspaceIds);
	// A workspace made on another device arrives after its key was asked for.
	useEffect(() => {
		if (keyStatus === "settled" || keyStatus === "unverified")
			unlockedKeys()?.privateKeys.want(workspaceIds);
	}, [keyStatus, workspaceIds]);
	useEffect(() => {
		onRows(rows);
		// Text of a row that was deleted or changed does not outlive it.
		text.retain(storedIn(rows));
	}, [rows, text, onRows]);
	useEffect(
		() => () => {
			onRows(null);
			text.retain(() => false);
		},
		[text, onRows],
	);
	return null;
}

function KeyNotice({
	userId,
	workspaceIds,
}: {
	userId: string;
	workspaceIds: readonly string[];
}) {
	const status = usePrivateKeyStatus(userId, workspaceIds);
	if (status === "pending")
		return (
			<p role="status" className="p-2 text-sm text-muted-foreground">
				{m.private_keys_pending()}
			</p>
		);
	if (status === "unavailable" || status === "unverified")
		return (
			<RetryNotice
				message={
					status === "unavailable"
						? m.private_keys_unavailable()
						: m.private_keys_unverified()
				}
				retry={() => unlockedKeys()?.privateKeys.retry()}
			/>
		);
	return null;
}

const OfflineNotice = ({ rows }: { rows: PrivateRows }) =>
	rows.offline ? (
		<p
			role="status"
			data-testid="private-offline-note"
			className="p-2 text-sm text-muted-foreground"
		>
			{rows.complete
				? m.private_offline_saved()
				: m.private_offline_incomplete()}
		</p>
	) : null;

// What to say instead of rows that are not here. Nothing loads while offline,
// and the notice above already says that some may be missing.
const missing = (rows: PrivateRows, none: string) =>
	rows.complete ? none : rows.offline ? null : m.app_loading();

const seen = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function useOnScreen(ref: RefObject<Element | null>): boolean {
	const supported = typeof IntersectionObserver !== "undefined";
	const [visible, setVisible] = useState(!supported);
	useEffect(() => {
		const element = ref.current;
		if (!supported || !element) return;
		observer ??= new IntersectionObserver(
			(entries) => {
				for (const { target, isIntersecting } of entries)
					seen.get(target)?.(isIntersecting);
			},
			{ rootMargin: "300px" },
		);
		const own = observer;
		seen.set(element, setVisible);
		own.observe(element);
		return () => {
			own.unobserve(element);
			seen.delete(element);
		};
	}, [ref, supported]);
	return visible;
}

function FieldText({ state }: { state: PrivateTextState }) {
	switch (state.status) {
		case "ready":
			return <bdi>{state.text}</bdi>;
		case "absent":
		case "locked":
			return null;
		case "loading":
			return (
				<span
					aria-hidden
					className="inline-block h-3.5 w-24 rounded bg-muted align-middle"
				/>
			);
		default:
			return (
				<span
					data-status={state.status}
					className="text-sm font-normal text-muted-foreground italic"
				>
					{privateTextProblem(state.status)}
				</span>
			);
	}
}

const ROW =
	"flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm transition-colors duration-(--motion-fast) ease-(--motion-ease) motion-reduce:transition-none";

export function PrivateLists({
	rows,
	text,
	userId,
	openListId,
	onOpenList,
	collapsed = false,
	touch = false,
}: {
	rows: PrivateRows;
	text: PrivateText;
	userId: string;
	openListId: string | null;
	onOpenList: (id: string) => void;
	collapsed?: boolean;
	touch?: boolean;
}) {
	const locked = usePrivateLocked(userId);
	return (
		<NavGroup title={m.nav_private()} section="private" hideTitle={collapsed}>
			{!collapsed && (
				<div className="px-2 text-sm">
					<UnlockToRead userId={userId} message={m.private_lists_locked()} />
					<OfflineNotice rows={rows} />
					<KeyNotice
						userId={userId}
						workspaceIds={rows.workspaces.map(({ id }) => id)}
					/>
				</div>
			)}
			{!locked &&
				rows.workspaces.map((workspace) => (
					<div key={workspace.id} data-private-workspace={workspace.id}>
						{!collapsed && <WorkspaceName workspace={workspace} text={text} />}
						<ul className="flex flex-col gap-0.5">
							{listsIn(rows, workspace.id).map((list) => (
								<ListLink
									key={list.id}
									list={list}
									text={text}
									active={list.id === openListId}
									onOpen={() => onOpenList(list.id)}
									collapsed={collapsed}
									touch={touch}
								/>
							))}
						</ul>
					</div>
				))}
		</NavGroup>
	);
}

function WorkspaceName({
	workspace: { id, name },
	text,
}: {
	workspace: Workspace;
	text: PrivateText;
}) {
	const state = usePrivateField(text, fieldOf(id, id, "workspace.name", name));
	return (
		<p className="truncate px-2 py-1 text-sm text-muted-foreground">
			<FieldText state={state} />
		</p>
	);
}

function ListLink({
	list,
	text,
	active,
	onOpen,
	collapsed,
	touch,
}: {
	list: List;
	text: PrivateText;
	active: boolean;
	onOpen: () => void;
	collapsed: boolean;
	touch: boolean;
}) {
	const title = usePrivateField(
		text,
		fieldOf(list.workspaceId, list.id, "list.title", list.title),
	);
	return (
		<li>
			<button
				type="button"
				data-private-list-id={list.id}
				aria-current={active ? "page" : undefined}
				onClick={onOpen}
				className={cn(
					ROW,
					touch && "min-h-11 gap-3 px-3 hover:bg-muted active:bg-muted",
					!touch && active && "bg-sidebar-accent font-medium",
					!touch && !active && "hover:bg-sidebar-accent/60",
					collapsed && "justify-center px-0",
				)}
			>
				<Lock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
				<span className={collapsed ? "sr-only" : "truncate"}>
					<FieldText state={title} />
				</span>
			</button>
		</li>
	);
}

const PAGE = 100;

export function PrivateListView({
	rows,
	text,
	userId,
	listId,
	onBack,
}: {
	rows: PrivateRows;
	text: PrivateText;
	userId: string;
	listId: string;
	onBack?: () => void;
}) {
	const locked = usePrivateLocked(userId);
	const list = rows.lists.find((row) => row.id === listId);
	if (locked || !list)
		return (
			<section data-testid="private-list" className="flex flex-col gap-4">
				{onBack && <BackButton onClick={onBack} />}
				<UnlockToRead userId={userId} message={m.private_lists_locked()} />
				{!locked && (
					<>
						<OfflineNotice rows={rows} />
						<p className="text-muted-foreground">
							{missing(rows, m.private_list_not_found())}
						</p>
					</>
				)}
			</section>
		);
	return <OpenList key={list.id} {...{ rows, text, userId, list, onBack }} />;
}

function OpenList({
	rows,
	text,
	userId,
	list,
	onBack,
}: {
	rows: PrivateRows;
	text: PrivateText;
	userId: string;
	list: List;
	onBack?: () => void;
}) {
	const { visible, completed, subtasks } = useMemo(() => {
		const { top, subtasks } = tasksIn(rows, list.id);
		return { ...sortTasks(top, list.completedDisplay ?? "sink"), subtasks };
	}, [rows, list.id, list.completedDisplay]);
	const title = usePrivateField(
		text,
		fieldOf(list.workspaceId, list.id, "list.title", list.title),
	);
	const page = { text, subtasks, workspaceId: list.workspaceId };
	return (
		<section data-testid="private-list" className="flex flex-col gap-4">
			<header className="flex items-center gap-2">
				{onBack && <BackButton onClick={onBack} />}
				<Lock aria-hidden className="size-5 shrink-0 text-muted-foreground" />
				<h1 className="min-w-0 flex-1 text-lg font-semibold break-words">
					<FieldText state={title} />
				</h1>
			</header>
			<OfflineNotice rows={rows} />
			<KeyNotice userId={userId} workspaceIds={[list.workspaceId]} />
			{visible.length + completed.length === 0 && (
				<p className="text-muted-foreground">{missing(rows, m.list_empty())}</p>
			)}
			<TaskPages {...page} tasks={visible} />
			<CompletedSection
				count={completed.length}
				label={m.list_completed_count({ count: completed.length })}
			>
				<TaskPages {...page} tasks={completed} />
			</CompletedSection>
		</section>
	);
}

type TaskContext = {
	text: PrivateText;
	workspaceId: string;
	subtasks: ReadonlyMap<string, Task[]>;
};

// A long list is drawn as it is scrolled.
function TaskPages({ tasks, ...context }: TaskContext & { tasks: Task[] }) {
	const [limit, setLimit] = useState(PAGE);
	if (tasks.length === 0) return null;
	return (
		<ul className="flex flex-col divide-y">
			{tasks.slice(0, limit).map((task) => (
				<TaskItem key={task.id} task={task} {...context} />
			))}
			{tasks.length > limit && (
				<NextPage key={limit} onReached={() => setLimit(limit + PAGE)} />
			)}
		</ul>
	);
}

function NextPage({ onReached }: { onReached: () => void }) {
	const ref = useRef<HTMLLIElement>(null);
	const reached = useOnScreen(ref);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Each page end is reached once.
	useEffect(() => {
		if (reached) onReached();
	}, [reached]);
	return <li ref={ref} aria-hidden className="h-11" />;
}

function TaskItem({ task, ...context }: TaskContext & { task: Task }) {
	const { text, workspaceId, subtasks } = context;
	const ref = useRef<HTMLLIElement>(null);
	const visible = useOnScreen(ref);
	const own = (field: "title" | "notes" | "quantity" | "unit" | "category") =>
		fieldOf(workspaceId, task.id, `task.${field}`, task[field]);
	const title = usePrivateField(text, own("title"), visible);
	const notes = usePrivateField(text, own("notes"), visible);
	const quantity = usePrivateField(text, own("quantity"), visible);
	const unit = usePrivateField(text, own("unit"), visible);
	const category = usePrivateField(text, own("category"), visible);
	const Mark = task.done ? CircleCheck : Circle;
	return (
		<li ref={ref} data-private-task-id={task.id} className="flex gap-2 py-2">
			<Mark
				aria-hidden
				className="mt-0.5 size-4 shrink-0 text-muted-foreground"
			/>
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<p className={cn("break-words", task.done && "text-muted-foreground")}>
					{task.done && <span className="sr-only">{m.status_done()} </span>}
					<FieldText state={title} />
				</p>
				<p className="flex flex-wrap gap-x-2 text-sm text-muted-foreground empty:hidden">
					{quantity.status !== "absent" && <FieldText state={quantity} />}
					{unit.status !== "absent" && <FieldText state={unit} />}
					{category.status !== "absent" && <FieldText state={category} />}
					{task.dueAt != null && (
						<span>{formatDue(task.dueAt, task.dueAllDay)}</span>
					)}
				</p>
				{notes.status !== "absent" && (
					<p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
						<FieldText state={notes} />
					</p>
				)}
				{subtasks.has(task.id) && (
					<ul className="flex flex-col">
						{subtasks.get(task.id)?.map((subtask) => (
							<TaskItem key={subtask.id} task={subtask} {...context} />
						))}
					</ul>
				)}
			</div>
		</li>
	);
}
