import {
	type ComponentProps,
	isValidElement,
	type ReactElement,
	type ReactNode,
} from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONTENT_LIMITS } from "../../../domain/content-limits.ts";
import {
	ContentLimitError,
	MutatorError,
} from "../../../domain/mutator-error.ts";
import type { Task } from "../../../zero/schema.gen.ts";
import { CommentThread } from "./CommentThread.tsx";

const fixture = vi.hoisted(() => ({
	cursor: 0,
	memberships: [] as unknown[],
	layoutEffects: [] as (() => unknown)[],
	slots: [] as unknown[],
	runtime: {} as {
		fetcher?: typeof fetch;
		attachments?: { fetcher: typeof fetch };
	},
	key: { workspaceId: "workspace-1", keyVersion: 1, wdk: new Uint8Array(32) },
	mutate: vi.fn(),
	upload: vi.fn(),
	reportUploadFailure: vi.fn(),
	runWithFiles: vi.fn(),
	commentsReady: true,
	connection: { name: "connected" },
	connectionListeners: new Set<(state: { name: string }) => void>(),
	comments: [] as {
		id: string;
		taskId: string;
		authorId: string;
		body: string;
	}[],
}));

// Drive the component's event handlers without adding a DOM test dependency.
// State and refs persist across renders; child components stay at their boundaries.
vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useState: (initial: unknown) => {
		const index = fixture.cursor++;
		if (!(index in fixture.slots)) fixture.slots[index] = initial;
		return [
			fixture.slots[index],
			(next: unknown) => {
				fixture.slots[index] =
					typeof next === "function" ? next(fixture.slots[index]) : next;
			},
		];
	},
	useRef: (initial: unknown) => {
		const index = fixture.cursor++;
		if (!(index in fixture.slots)) fixture.slots[index] = { current: initial };
		return fixture.slots[index];
	},
	useMemo: (factory: () => unknown) => factory(),
	useCallback: (callback: unknown) => callback,
	useId: () => "composer-status",
	useLayoutEffect: (effect: () => unknown) => {
		fixture.layoutEffects.push(effect);
	},
}));
vi.mock("@rocicorp/zero/react", () => ({
	useZero: () => ({
		userID: "user-1",
		mutate: fixture.mutate,
		connection: {
			state: {
				get current() {
					return fixture.connection;
				},
				subscribe(listener: (state: { name: string }) => void) {
					fixture.connectionListeners.add(listener);
					return () => fixture.connectionListeners.delete(listener);
				},
			},
		},
	}),
	useQuery: (table: string) => [
		table === "comments"
			? fixture.comments
			: table === "memberships"
				? fixture.memberships
				: [],
		{ type: fixture.commentsReady ? "complete" : "unknown" },
	],
}));
vi.mock("../../../zero/queries.ts", () => ({
	queries: new Proxy({}, { get: (_target, table) => ({ mine: () => table }) }),
}));
vi.mock("../../../zero/mutators.ts", () => ({
	mutators: {
		comment: {
			add: (input: unknown) => input,
			confirmAttachmentParent: (input: unknown) => input,
			edit: (input: unknown) => input,
		},
	},
}));
vi.mock("../../../paraglide/messages.js", () => ({
	m: new Proxy({}, { get: (_target, key) => () => String(key) }),
}));
vi.mock("../../../paraglide/runtime.js", () => ({ getLocale: () => "en" }));
vi.mock("../../lib/e2e/KeyringProvider.tsx", () => ({
	useKeyring: () => ({ runtime: fixture.runtime }),
}));
vi.mock("../../lib/e2e/upload.ts", () => ({
	uploadAttachment: fixture.upload,
}));
vi.mock("../attachments/states.tsx", () => ({
	useAttachmentGate: () => ({
		runWithFiles: fixture.runWithFiles,
		hasPendingAction: () => false,
		reportUploadFailure: fixture.reportUploadFailure,
	}),
}));
vi.mock("../attachments/AttachmentDropzone.tsx", () => ({
	AttachmentDropzone: "dropzone",
}));
vi.mock("../attachments/AttachmentList.tsx", () => ({
	AttachmentList: "attachment-list",
}));
vi.mock("../attachments/AttachmentTile.tsx", () => ({
	PendingAttachmentTile: "pending-file",
}));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));

// CommentThread is a keyed wrapper; the tests drive the composer it renders.
function wrapper(taskId = "task-1") {
	return CommentThread({
		task: { id: taskId } as Task,
		workspaceId: "workspace-1",
	}) as ReactElement<ComponentProps<typeof CommentThread>>;
}

function render() {
	fixture.cursor = 0;
	const element = wrapper();
	fixture.layoutEffects = [];
	const tree = (element.type as typeof CommentThread)(element.props);
	for (const effect of fixture.layoutEffects) effect();
	return tree;
}

function find(
	node: ReactNode,
	match: (props: Record<string, unknown>, type: unknown) => boolean,
): Record<string, unknown> {
	function visit(node: ReactNode): Record<string, unknown> | undefined {
		if (Array.isArray(node)) {
			for (const child of node) {
				const found = visit(child);
				if (found) return found;
			}
			return;
		}
		if (!isValidElement<Record<string, unknown>>(node)) return;
		if (match(node.props, node.type)) return node.props;
		return visit(node.props.children as ReactNode);
	}
	const found = visit(node);
	if (!found) throw new Error("Component control not found");
	return found;
}

function selectFile() {
	const dropzone = find(render(), (_props, type) => type === "dropzone");
	(dropzone.onFilesReady as (files: File[]) => void)([
		new File(["public fixture"], "upload.txt", { type: "text/plain" }),
	]);
}

async function send(testId = "comment-submit") {
	const button = find(render(), (props) => props["data-testid"] === testId);
	expect(button.disabled).toBe(false);
	(button.onClick as () => void)();
	await fixture.runWithFiles.mock.results.at(-1)?.value;
}

beforeEach(() => {
	fixture.cursor = 0;
	fixture.slots = [];
	fixture.memberships = [];
	fixture.comments = [];
	fixture.commentsReady = true;
	fixture.connection = { name: "connected" };
	fixture.connectionListeners.clear();
	fixture.runtime = {};
	fixture.mutate.mockReset().mockImplementation(() => ({
		client: Promise.resolve({ type: "success" }),
		server: Promise.resolve({ type: "success" }),
	}));
	fixture.upload.mockReset().mockResolvedValue({ id: "attachment-1" });
	fixture.reportUploadFailure.mockReset();
	fixture.runWithFiles
		.mockReset()
		.mockImplementation(async (_files, action) => action(fixture.key));
	vi.stubGlobal("document", { activeElement: null, body: {} });
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test.each([
	"native",
	"browser",
] as const)("%s comment Send selects the attachment transport after creating its parent", async (platform) => {
	const nativeFetcher = vi.fn<typeof fetch>();
	// Browser runtimes also have a general fetcher; it must not force stream upload.
	const generalFetcher = vi.fn<typeof fetch>();
	fixture.runtime = {
		fetcher: generalFetcher,
		...(platform === "native"
			? { attachments: { fetcher: nativeFetcher } }
			: {}),
	};
	let acknowledge!: (result: { type: string }) => void;
	const server = new Promise<{ type: string }>((resolve) => {
		acknowledge = resolve;
	});
	fixture.mutate.mockImplementation(() => ({
		client: Promise.resolve({ type: "success" }),
		server,
	}));
	selectFile();
	const sending = send();
	expect(fixture.mutate).toHaveBeenCalledOnce();
	expect(fixture.upload).not.toHaveBeenCalled();
	acknowledge({ type: "success" });
	await sending;
	expect(fixture.mutate).toHaveBeenCalledOnce();
	expect(fixture.upload).toHaveBeenCalledOnce();
	const comment = fixture.mutate.mock.calls[0]?.[0];
	expect(fixture.upload.mock.calls[0]?.[0]).toMatchObject({
		workspaceId: "workspace-1",
		parentKind: "comment",
		parentId: comment.id,
	});
	expect(fixture.upload.mock.calls[0]?.[1].fetcher).toBe(
		platform === "native" ? nativeFetcher : undefined,
	);
	expect(fixture.upload.mock.calls[0]?.[1].fetcher).not.toBe(generalFetcher);
	expect(fixture.mutate.mock.invocationCallOrder[0]).toBeLessThan(
		fixture.upload.mock.invocationCallOrder[0] ?? 0,
	);
});

test("retry keeps the native attachment transport and reuses the created comment", async () => {
	const nativeFetcher = vi.fn<typeof fetch>();
	fixture.runtime = { attachments: { fetcher: nativeFetcher } };
	const failure = new Error("Upload failed");
	fixture.upload.mockRejectedValueOnce(failure);
	vi.spyOn(console, "error").mockImplementation(() => {});
	selectFile();
	await send();
	expect(fixture.reportUploadFailure).toHaveBeenCalledWith(failure);
	const pending = find(render(), (_props, type) => type === "pending-file");
	expect(pending.error).toBe("attachment_error_upload_failed");
	await send();
	expect(fixture.mutate).toHaveBeenCalledTimes(2);
	expect(fixture.mutate.mock.calls[1]?.[0]).toEqual({
		id: fixture.mutate.mock.calls[0]?.[0].id,
		taskId: "task-1",
	});
	expect(fixture.upload).toHaveBeenCalledTimes(2);
	for (const [input, options] of fixture.upload.mock.calls) {
		expect(input.parentId).toBe(fixture.mutate.mock.calls[0]?.[0].id);
		expect(options.fetcher).toBe(nativeFetcher);
	}
});

function type(value: string) {
	const input = find(
		render(),
		(props) => props["data-testid"] === "comment-input",
	);
	(input.onChange as (event: unknown) => void)({
		target: { value, selectionStart: value.length },
	});
}

function alertText(): unknown {
	return find(render(), (props) => props.role === "alert").children;
}

// The key arrives later: runWithFiles reports a wait and keeps the action.
function deferKey() {
	const waiting: Array<
		(key: typeof fixture.key, files: File[], automatic: boolean) => unknown
	> = [];
	fixture.runWithFiles.mockImplementation(async (_files, action) => {
		waiting.push(action);
		return false;
	});
	return waiting;
}

// The wait's own retry (automatic) posts what Send captured and keeps a newer
// draft; a resume the user triggers, such as the rotation dialog, posts the draft.
test.each([
	{ automatic: true, posted: "submitted text", left: "a newer draft" },
	{ automatic: false, posted: "a newer draft", left: "" },
])("a resume with automatic=$automatic posts $posted", async ({
	automatic,
	posted,
	left,
}) => {
	const waiting = deferKey();
	selectFile();
	type("submitted text");
	await send();
	expect(fixture.mutate).not.toHaveBeenCalled();
	type("a newer draft");
	await waiting[0]?.(fixture.key, [], automatic);
	expect(fixture.mutate).toHaveBeenCalledOnce();
	expect(fixture.mutate.mock.calls[0]?.[0]).toMatchObject({
		taskId: "task-1",
		body: posted,
	});
	expect(fixture.upload).toHaveBeenCalledOnce();
	const input = find(
		render(),
		(props) => props["data-testid"] === "comment-input",
	);
	expect(input.value).toBe(left);
});

test("a key that arrives while another file comment is sending says so", async () => {
	const waiting = deferKey();
	selectFile();
	await send();
	let acknowledge!: (result: { type: string }) => void;
	fixture.mutate.mockImplementation(() => ({
		client: Promise.resolve({ type: "success" }),
		server: new Promise((resolve) => {
			acknowledge = resolve;
		}),
	}));
	fixture.runWithFiles.mockImplementation(async (_files, action) =>
		action(fixture.key),
	);
	const sending = send();
	await waiting[0]?.(fixture.key, [], true);
	expect(fixture.mutate).toHaveBeenCalledOnce();
	expect(alertText()).toBe("attachment_key_wait_busy");
	acknowledge({ type: "success" });
	await sending;
});

test("a key for another workspace never encrypts the comment's files", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	fixture.runWithFiles.mockImplementation(async (_files, action) =>
		action({ ...fixture.key, workspaceId: "workspace-2" }),
	);
	selectFile();
	await send();
	expect(fixture.mutate).not.toHaveBeenCalled();
	expect(fixture.upload).not.toHaveBeenCalled();
	expect(alertText()).toBe("attachment_error_upload_failed");
});

test("the composer is keyed by task so picked files never follow a task change", () => {
	expect(wrapper("task-1").key).toBe("task-1");
	expect(wrapper("task-2").key).toBe("task-2");
});

test("mention picker sends the typed email with a mention invitation", async () => {
	fixture.memberships = [
		{
			userId: "user-1",
			workspaceId: "workspace-1",
			role: "owner",
			workspace: { kind: "shared", name: "Shared" },
			user: { name: "Owner" },
		},
	];
	const fetcher = vi.fn<typeof fetch>().mockImplementation(
		async (input) =>
			new Response(
				JSON.stringify(
					String(input).startsWith("/api/users/lookup")
						? []
						: { link: "https://example.test/invite" },
				),
				{
					headers: { "content-type": "application/json" },
				},
			),
	);
	vi.stubGlobal("fetch", fetcher);
	type("Review @guest@example.test");
	find(render(), (props) => props["data-testid"] === "mention-invite-email");
	const submit = find(
		render(),
		(props) => props["data-testid"] === "comment-submit",
	);
	(submit.onClick as () => void)();
	await vi.waitFor(() =>
		find(
			render(),
			(props) => props["data-testid"] === "mention-invite-confirm",
		),
	);
	const confirm = find(
		render(),
		(props) => props["data-testid"] === "mention-invite-confirm-submit",
	);
	(confirm.onClick as () => void)();
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
	expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
		email: "guest@example.test",
		attachKind: "mention",
		attachTaskId: "task-1",
	});
});

test.each([
	"mail",
	"retry",
])("mention invite %s survives partial failure", async (mode) => {
	fixture.memberships = [
		{
			userId: "user-1",
			workspaceId: "workspace-1",
			role: "owner",
			workspace: { kind: "shared", name: "Shared" },
			user: { name: "Owner" },
		},
	];
	const requests: string[] = [];
	let failed = false;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
			if (String(input).startsWith("/api/users/lookup"))
				return Response.json([]);
			const email = JSON.parse(String(init?.body)).email as string;
			requests.push(email);
			if (email === "b@example.test" && (!failed || mode === "mail")) {
				failed = true;
				return new Response(null, { status: mode === "mail" ? 400 : 500 });
			}
			return Response.json({
				link: `https://example.test/${email}`,
				mail: { status: "smtp_disabled" },
			});
		}),
	);
	type("@a@example.test @b@example.test @c@example.test");
	(
		find(render(), (p) => p["data-testid"] === "comment-submit")
			.onClick as () => void
	)();
	await vi.waitFor(() =>
		find(render(), (p) => p["data-testid"] === "mention-invite-confirm-submit"),
	);
	(
		find(render(), (p) => p["data-testid"] === "mention-invite-confirm-submit")
			.onClick as () => void
	)();
	await vi.waitFor(() =>
		expect(requests).toEqual([
			"a@example.test",
			"b@example.test",
			"c@example.test",
		]),
	);
	await vi.waitFor(() =>
		expect(
			find(
				render(),
				(p) => p["data-testid"] === "mention-invite-confirm-submit",
			).disabled,
		).toBe(false),
	);
	expect(find(render(), (p) => p.role === "alert").children).toBe(
		"mention_invite_failed_status",
	);
	if (mode === "mail") {
		const notice = find(
			render(),
			(p) =>
				(p.mail as { status?: string } | undefined)?.status === "smtp_disabled",
		);
		expect(notice.email).toBe("a@example.test");
	} else {
		(
			find(
				render(),
				(p) => p["data-testid"] === "mention-invite-confirm-submit",
			).onClick as () => void
		)();
		await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(4));
		expect(requests).toEqual([
			"a@example.test",
			"b@example.test",
			"c@example.test",
			"b@example.test",
		]);
	}
});

test("mention email lookup does not invite a current member", async () => {
	fixture.memberships = [
		{
			userId: "user-1",
			workspaceId: "workspace-1",
			role: "owner",
			workspace: { kind: "shared", name: "Shared" },
			user: { name: "Owner" },
		},
	];
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValue(
			Response.json([{ id: "user-1", name: "Owner", image: null }]),
		);
	vi.stubGlobal("fetch", fetcher);
	type("@owner@example.test");
	(
		find(render(), (p) => p["data-testid"] === "comment-submit")
			.onClick as () => void
	)();
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
	await vi.waitFor(() =>
		expect(
			find(render(), (p) => p["data-testid"] === "comment-submit")["aria-busy"],
		).toBe(false),
	);
	expect(() =>
		find(render(), (p) => p["data-testid"] === "mention-invite-confirm"),
	).toThrow();
});

function setupMentionConnection() {
	fixture.memberships = [
		{
			userId: "user-1",
			workspaceId: "workspace-1",
			role: "owner",
			workspace: { kind: "shared", name: "Shared" },
			user: { name: "Owner" },
		},
		{ userId: "user-1", workspaceId: "workspace-2" },
		{ userId: "bob", workspaceId: "workspace-2", user: { name: "Bob" } },
	];
}

function control(testId: string) {
	return find(render(), (props) => props["data-testid"] === testId);
}

test.each([
	true,
	false,
])("a comment keeps resolved mentions and retries only failed lookups (file: %s)", async (withFile) => {
	setupMentionConnection();
	const lookups: string[] = [];
	const invites: (string | undefined)[] = [];
	const fetcher = vi
		.fn<typeof fetch>()
		.mockImplementation(async (input, init) => {
			const url = new URL(String(input), "https://example.test");
			if (url.pathname === "/api/users/lookup") {
				const email = url.searchParams.get("email") ?? "";
				const attempt = lookups.filter((value) => value === email).length;
				lookups.push(email);
				if (email === "bob@example.test" && attempt === 0)
					throw new Error("offline");
				if (email === "later@example.test" && attempt === 0)
					return new Response(null, { status: 503 });
				return Response.json(
					email === "bob@example.test" ? [{ id: "bob" }] : [],
				);
			}
			const email = JSON.parse(String(init?.body)).email as string | undefined;
			invites.push(email);
			return Response.json({
				link: `https://example.test/invite/${invites.length}`,
			});
		});
	vi.stubGlobal("fetch", fetcher);
	type("@Bob @bob@example.test @ready@example.test @later@example.test");
	if (withFile) selectFile();
	await send();
	await vi.waitFor(() =>
		expect(control("mention-invite-confirm-submit").disabled).toBe(false),
	);
	expect(() =>
		find(
			render(),
			(props) => props.role === "alert" && props.children === "mutation_failed",
		),
	).toThrow();

	(control("mention-invite-confirm-submit").onClick as () => void)();
	await vi.waitFor(() =>
		expect(control("mention-lookup-retry").disabled).toBe(false),
	);
	expect(invites).toEqual([undefined, "ready@example.test"]);

	(control("mention-lookup-retry").onClick as () => void)();
	await vi.waitFor(() =>
		expect(control("mention-invite-confirm-submit").disabled).toBe(false),
	);
	(control("mention-invite-confirm-submit").onClick as () => void)();
	await vi.waitFor(() =>
		expect(invites).toEqual([
			undefined,
			"ready@example.test",
			"later@example.test",
		]),
	);
	expect(lookups).toEqual([
		"bob@example.test",
		"ready@example.test",
		"later@example.test",
		"bob@example.test",
		"later@example.test",
	]);
	expect(fixture.mutate).toHaveBeenCalledOnce();
	expect(fixture.upload).toHaveBeenCalledTimes(withFile ? 1 : 0);
});

test("a handle and email lookup for the same person queue one invite", async () => {
	setupMentionConnection();
	const fetcher = vi
		.fn<typeof fetch>()
		.mockImplementation(async (input) =>
			String(input).startsWith("/api/users/lookup")
				? Response.json([{ id: "bob" }])
				: Response.json({ link: "https://example.test/invite" }),
		);
	vi.stubGlobal("fetch", fetcher);
	type("@Bob @bob@example.test");
	await send();
	await vi.waitFor(() =>
		expect(control("mention-invite-confirm-submit").disabled).toBe(false),
	);
	(control("mention-invite-confirm-submit").onClick as () => void)();
	await vi.waitFor(() =>
		expect(control("comment-submit")["aria-busy"]).toBe(false),
	);
	expect(fetcher).toHaveBeenCalledTimes(2);
});

const rejectedLimit = () => ({
	client: Promise.resolve({
		type: "error",
		error: {
			type: "app",
			message: new ContentLimitError("characters", CONTENT_LIMITS.comment)
				.message,
		},
	}),
});

test("the composer preserves a refused draft and reports the limit", async () => {
	fixture.mutate.mockImplementationOnce(rejectedLimit);
	type("A draft the mutator refuses");
	await send();
	await vi.waitFor(() => expect(alertText()).toBe("mutator_limit_characters"));
	const input = find(
		render(),
		(props) => props["data-testid"] === "comment-input",
	);
	expect(input.value).toBe("A draft the mutator refuses");
});

test("a refused edit stays open with the typed text and the limit", async () => {
	fixture.comments = [
		{ id: "old", taskId: "task-1", authorId: "user-1", body: "Stored" },
	];
	fixture.mutate.mockImplementationOnce(rejectedLimit);
	const edit = find(
		render(),
		(props) => props["data-testid"] === "comment-edit",
	);
	(edit.onClick as () => void)();
	const editField = () =>
		find(
			render(),
			(props, type) =>
				type === "textarea" && props["aria-label"] === "comment_edit_label",
		);
	(editField().onChange as (event: unknown) => void)({
		target: { value: "A refused edit" },
	});
	const save = find(render(), (props) => props.children === "comment_save");
	await (save.onClick as () => Promise<void>)();
	expect(editField().value).toBe("A refused edit");
	expect(alertText()).toBe("mutator_limit_characters");
});

function queueComment() {
	fixture.mutate.mockImplementationOnce((input) => {
		fixture.comments = [{ ...input, authorId: "user-1" }];
		return disconnectedComment();
	});
}

function disconnectedComment() {
	return {
		client: Promise.resolve({ type: "success" }),
		server: Promise.resolve({
			type: "error",
			error: { type: "zero", message: "Disconnected" },
		}),
	};
}

test("an optimistic comment cannot trigger an upload while still offline", async () => {
	queueComment();
	selectFile();
	type("Queued text");
	await send();
	expect(alertText()).toBe("comment_attachments_waiting_for_sync");
	expect(fixture.upload).not.toHaveBeenCalled();

	fixture.mutate.mockImplementationOnce(disconnectedComment);
	await send();
	expect(fixture.upload).not.toHaveBeenCalled();
	expect(alertText()).toBe("comment_attachments_waiting_for_sync");
});

test("a confirmed attachment retry accepts an edited comment and keeps an oversized new draft", async () => {
	queueComment();
	selectFile();
	type("Queued text");
	await send();
	const [original] = fixture.comments;
	if (!original) throw new Error("Missing optimistic comment");
	fixture.comments = [{ ...original, body: "Edited on another device" }];

	const longDraft = "x".repeat(CONTENT_LIMITS.comment + 1);
	type(longDraft);
	await send("comment-retry-files");
	expect(fixture.mutate).toHaveBeenLastCalledWith({
		id: original.id,
		taskId: original.taskId,
	});
	expect(fixture.upload.mock.calls[0]?.[0].parentId).toBe(original.id);
	expect(
		find(render(), (props) => props["data-testid"] === "comment-input").value,
	).toBe(longDraft);
});

test.each([
	"rollback",
	"server response",
])("a queued comment refused on reconnect returns to the composer after %s", async (signal) => {
	queueComment();
	selectFile();
	type("Queued text");
	await send();
	const [original] = fixture.comments;
	if (!original) throw new Error("Missing optimistic comment");
	render();
	if (signal === "server response") {
		fixture.mutate.mockReturnValueOnce({
			client: Promise.resolve({ type: "success" }),
			server: Promise.resolve({
				type: "error",
				error: {
					type: "app",
					message: new MutatorError(
						"comment_parent_missing",
						"comment not found",
					).message,
				},
			}),
		});
		await send();
	}
	fixture.comments = [];
	render();
	expect(
		find(render(), (props) => props["data-testid"] === "comment-input").value,
	).toBe("Queued text");
	expect(fixture.upload).not.toHaveBeenCalled();
	await send();
	expect(fixture.mutate).toHaveBeenLastCalledWith({
		taskId: original.taskId,
		id: expect.not.stringMatching(original.id),
		body: "Queued text",
	});
	expect(fixture.upload.mock.calls[0]?.[0].parentId).not.toBe(original.id);
});

test("an upload can start a new comment after its confirmed parent is deleted", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	fixture.upload.mockRejectedValueOnce(new Error("Upload failed"));
	fixture.mutate.mockImplementationOnce((input) => {
		fixture.comments = [{ ...input, authorId: "user-1" }];
		return {
			client: Promise.resolve({ type: "success" }),
			server: Promise.resolve({ type: "success" }),
		};
	});
	selectFile();
	type("Original");
	await send();
	const [original] = fixture.comments;
	if (!original) throw new Error("Missing optimistic comment");
	render();
	fixture.comments = [];
	render();
	type("A new comment");
	await send();
	expect(fixture.mutate).toHaveBeenLastCalledWith(
		expect.objectContaining({ body: "A new comment" }),
	);
	expect(fixture.upload.mock.calls[1]?.[0].parentId).not.toBe(original.id);
});

function setConnection(name: string) {
	fixture.connection = { name };
	for (const notify of fixture.connectionListeners) notify(fixture.connection);
}

function addOptimisticComment(server: Promise<unknown>) {
	fixture.mutate.mockImplementationOnce((input) => {
		fixture.comments = [{ ...input, authorId: "user-1" }];
		return { client: Promise.resolve({ type: "success" }), server };
	});
}

const composerField = () =>
	find(render(), (props) => props["data-testid"] === "comment-input");

test.each([
	false,
	true,
])("a file comment releases the composer with no server response (connected at send: %s)", async (connected) => {
	if (!connected) setConnection("connecting");
	addOptimisticComment(new Promise(() => {}));
	selectFile();
	type("Queued with file");
	const sending = send();
	if (connected) {
		await vi.waitFor(() => expect(fixture.connectionListeners.size).toBe(1));
		setConnection("connecting");
	}
	await sending;
	expect(composerField()).toMatchObject({ disabled: false, value: "" });
	expect(fixture.comments.map((comment) => comment.body)).toEqual([
		"Queued with file",
	]);
	const file = find(render(), (_props, type) => type === "pending-file");
	expect(file.onCancel).toBeTypeOf("function");
	expect(fixture.upload).not.toHaveBeenCalled();
	expect(fixture.connectionListeners.size).toBe(0);
	expect(alertText()).toBe("comment_attachments_waiting_for_sync");
});

test("a queued file comment still offers to invite the people it mentions", async () => {
	setupMentionConnection();
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>().mockImplementation(async () => Response.json([])),
	);
	setConnection("connecting");
	addOptimisticComment(new Promise(() => {}));
	selectFile();
	type("Ask @guest@example.test");
	await send();
	await vi.waitFor(() =>
		find(
			render(),
			(props) => props["data-testid"] === "mention-invite-confirm",
		),
	);
});

test("deleting a queued comment after its acknowledgement does not restore its body", async () => {
	setConnection("connecting");
	let acknowledge!: (result: unknown) => void;
	addOptimisticComment(
		new Promise((resolve) => {
			acknowledge = resolve;
		}),
	);
	selectFile();
	type("Queued with file");
	await send();
	render();
	setConnection("connected");
	acknowledge({ type: "success" });
	await Promise.resolve();
	await Promise.resolve();
	fixture.comments = [];
	render();
	expect(composerField().value).toBe("");

	type("A new comment");
	await send();
	expect(fixture.mutate).toHaveBeenLastCalledWith(
		expect.objectContaining({ body: "A new comment" }),
	);
});

test("incomplete comment results do not detach a file from its queued parent", async () => {
	queueComment();
	selectFile();
	type("Queued with file");
	await send();
	render();
	const original = fixture.comments;
	fixture.commentsReady = false;
	fixture.comments = [];
	render();
	expect(composerField().value).toBe("");

	fixture.commentsReady = true;
	fixture.comments = original;
	await send();
	expect(fixture.mutate).toHaveBeenLastCalledWith({
		id: original[0]?.id,
		taskId: original[0]?.taskId,
	});
	expect(fixture.upload.mock.calls[0]?.[0].parentId).toBe(original[0]?.id);
});

test("new text sends once while an earlier file waits for sync", async () => {
	setConnection("connecting");
	addOptimisticComment(new Promise(() => {}));
	selectFile();
	type("First");
	await send();
	const first = fixture.comments[0];
	if (!first) throw new Error("Missing first optimistic comment");
	const keyChecks = fixture.runWithFiles.mock.calls.length;

	fixture.mutate.mockImplementationOnce((input) => {
		fixture.comments = [...fixture.comments, { ...input, authorId: "user-1" }];
		return disconnectedComment();
	});
	type("Second");
	await send();
	await vi.waitFor(() => expect(composerField().value).toBe(""));
	expect(fixture.comments.map((comment) => comment.body)).toEqual([
		"First",
		"Second",
	]);
	expect(fixture.mutate).toHaveBeenCalledTimes(2);
	expect(fixture.runWithFiles).toHaveBeenCalledTimes(keyChecks);
	expect(fixture.upload).not.toHaveBeenCalled();

	setConnection("connected");
	await send();
	expect(fixture.upload.mock.calls[0]?.[0].parentId).toBe(first.id);
});
