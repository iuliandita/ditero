import type { Connection } from "@rocicorp/zero";
import { useQuery, useZero } from "@rocicorp/zero/react";
import { Copy, Paperclip, Pencil, Send, Trash2 } from "lucide-react";
import {
	type ComponentProps,
	useCallback,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	type MutationFailure,
	mutationFailureMessage,
	mutationResultFailure,
	runMutation,
} from "@/lib/run-mutation";
import { deriveConnections } from "../../../domain/connections.ts";
import {
	CONTENT_LIMITS,
	exceedsContentLength,
} from "../../../domain/content-limits.ts";
import type { InviteMailStatus } from "../../../domain/invite.ts";
import {
	parseMentionEmails,
	parseMentions,
	personMatchesHandle,
} from "../../../domain/mention.ts";
import { mutatorErrorCode } from "../../../domain/mutator-error.ts";
import { randomId } from "../../../domain/random-id.ts";
import { ADMIN_ROLES, WRITE_ROLES } from "../../../domain/role.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { mutators } from "../../../zero/mutators.ts";
import { queries } from "../../../zero/queries.ts";
import type { schema, Task } from "../../../zero/schema.gen.ts";
import { isolated } from "../../lib/bidi.tsx";
import { copyText } from "../../lib/clipboard.ts";
import {
	useKeyring,
	type WorkspaceKeyMaterial,
} from "../../lib/e2e/KeyringProvider.tsx";
import { uploadAttachment } from "../../lib/e2e/upload.ts";
import { formatBytes, formatList } from "../../lib/intl-format.ts";
import {
	contentLimitMessage,
	mutationErrorMessage,
} from "../../lib/mutator-messages.ts";
import {
	AttachmentDropzone,
	type AttachmentDropzoneHandle,
} from "../attachments/AttachmentDropzone.tsx";
import { AttachmentList } from "../attachments/AttachmentList.tsx";
import {
	type AttachmentProgress,
	PendingAttachmentTile,
} from "../attachments/AttachmentTile.tsx";
import { useAttachmentGate } from "../attachments/states.tsx";
import { MemberAvatar } from "./avatar.tsx";
import { InviteMailNotice } from "./InviteMailNotice";

const INVITE_ROLES = new Set(["owner", "admin", "member"]);

type Person = { name: string; userId?: string; image?: string | null };
type MentionInvite = { name: string; email?: string };
type MentionLookup = { email: string; seen: Set<string> };
type AttachmentParent = { id: string; queuedBody?: string; seen?: true };
type PendingCommentFile = {
	id: string;
	file: File;
	selectionController: AbortController;
	parent?: AttachmentParent;
	controller?: AbortController;
	progress?: AttachmentProgress;
	error?: string;
};

const CONNECTION_LOST: MutationFailure = { kind: "zero", message: "" };

async function waitForCommentParent(
	state: Connection["state"],
	server: Promise<MutationFailure | null>,
) {
	if (state.current.name !== "connected") return CONNECTION_LOST;

	let unsubscribe: (() => void) | undefined;
	const disconnected = new Promise<MutationFailure>((resolve) => {
		unsubscribe = state.subscribe((next) => {
			if (next.name !== "connected") resolve(CONNECTION_LOST);
		});
	});
	try {
		return await Promise.race([server, disconnected]);
	} finally {
		unsubscribe?.();
	}
}

// Built per call: a cached formatter would freeze the import-time locale. No
// timeZone pin -- a comment stamp is a real instant, read in the viewer's zone.
function formatStamp(at: number): string {
	return new Intl.DateTimeFormat(getLocale(), {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(at);
}

// The active `@token` immediately left of the caret, or null. The `@` must sit
// at the start or follow whitespace, and the token must be whitespace-free.
function activeMention(
	text: string,
	caret: number,
): { start: number; query: string } | null {
	const upto = text.slice(0, caret);
	const match = /(?:^|\s)@([^\s]*)$/.exec(upto);
	if (!match) return null;
	const query = match[1];
	return { start: upto.length - query.length - 1, query };
}

// Keyed by task: the draft, picked files and any wait for file access belong to
// one task and must not follow the dialog to the next.
export function CommentThread(props: ComponentProps<typeof CommentComposer>) {
	return <CommentComposer key={props.task.id} {...props} />;
}

function CommentComposer({
	task,
	workspaceId,
	restricted = false,
}: {
	task: Task;
	workspaceId: string;
	// Restricted ("kid") callers: the entire invite-on-mention flow is disabled --
	// no connection lookup, no invite-confirm panel, no links. @names stay plain
	// text; commenting itself is unchanged. Default false leaves normal mounts as-is.
	restricted?: boolean;
}) {
	const zero = useZero<typeof schema>();
	const me = zero.userID ?? "";
	const [comments, commentsResult] = useQuery(queries.comments.mine());
	const [memberships] = useQuery(queries.memberships.mine());
	const [attachments] = useQuery(queries.attachments.mine());
	const gate = useAttachmentGate(workspaceId, task.id);
	const keyring = useKeyring();

	const [error, setError] = useState<string | null>(null);
	const [body, setBodyState] = useState("");
	const bodyRef = useRef("");
	const [caret, setCaret] = useState(0);
	const [editing, setEditing] = useState<string | null>(null);
	const [editBody, setEditBody] = useState("");
	const [mentionInvites, setMentionInvites] = useState<MentionInvite[]>([]);
	const [failedMentionLookups, setFailedMentionLookups] = useState<
		MentionLookup[]
	>([]);
	const [mentionInviteErrors, setMentionInviteErrors] = useState<string[]>([]);
	const [invitedLinks, setInvitedLinks] = useState<
		| { name: string; link: string; mail?: InviteMailStatus; email?: string }[]
		| null
	>(null);
	const [copied, setCopied] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [checkingFiles, setCheckingFiles] = useState(false);
	const selectionPending = useRef(false);
	const submissionPending = useRef(false);
	const fileSubmissionPending = useRef(false);
	const checkingFilesId = useId();
	const [pendingFiles, setPendingFiles] = useState<PendingCommentFile[]>([]);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const attachmentPicker = useRef<AttachmentDropzoneHandle>(null);
	const attachmentButton = useRef<HTMLButtonElement>(null);
	const sendButton = useRef<HTMLButtonElement>(null);
	type ComposerReturn = {
		composer: HTMLTextAreaElement;
		initiator: Element | null;
		zero: typeof zero;
		userId: string;
		taskId: string;
		workspaceId: string;
		ready: boolean;
		rotation: HTMLElement | null;
	};
	const composerReturn = useRef<ComposerReturn | null>(null);
	const rotationDialog = useRef<HTMLElement | null>(null);
	const [, setFocusEpoch] = useState(0);
	function ownsComposer(intent: ComposerReturn) {
		return (
			composerReturn.current === intent &&
			intent.zero === zero &&
			intent.userId === me &&
			intent.taskId === task.id &&
			intent.workspaceId === workspaceId &&
			intent.composer === textareaRef.current &&
			intent.composer.isConnected
		);
	}
	function canReturnComposer(intent: ComposerReturn) {
		const active = document.activeElement;
		return (
			active === document.body ||
			active === intent.composer ||
			active === intent.initiator ||
			active ===
				intent.composer.closest('[data-testid="task-detail"][role="dialog"]') ||
			!!(active && intent.rotation?.contains(active))
		);
	}
	// Consume only after React commits the enabled composer and rotation's close handoff.
	useLayoutEffect(() => {
		const intent = composerReturn.current;
		if (!intent) return;
		if (!ownsComposer(intent)) {
			composerReturn.current = null;
			return;
		}
		if (
			!intent.ready ||
			busy ||
			intent.composer.disabled ||
			rotationDialog.current
		)
			return;
		composerReturn.current = null;
		if (canReturnComposer(intent)) intent.composer.focus();
	});
	useLayoutEffect(() => {
		const taskId = task.id;
		return () => {
			const intent = composerReturn.current;
			if (
				intent?.zero === zero &&
				intent.userId === me &&
				intent.taskId === taskId &&
				intent.workspaceId === workspaceId
			) {
				composerReturn.current = null;
			}
			rotationDialog.current = null;
		};
	}, [zero, me, task.id, workspaceId]);

	const setBody = useCallback((value: string) => {
		bodyRef.current = value;
		setBodyState(value);
	}, []);

	const recoverBody = useCallback(
		(text: string) => {
			const current = bodyRef.current;
			if (text && current.trim() !== text)
				setBody(current ? `${text}\n\n${current}` : text);
			setError(m.mutation_failed());
		},
		[setBody],
	);

	const thread = useMemo(
		() =>
			comments
				.filter((c) => c.taskId === task.id)
				.slice()
				.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
		[comments, task.id],
	);
	const ownCommentIds = useMemo(
		() => new Set(thread.filter((c) => c.authorId === me).map((c) => c.id)),
		[thread, me],
	);
	const retry = useRef({ files: pendingFiles, ownCommentIds });
	const commentsReady = commentsResult.type === "complete";
	useLayoutEffect(() => {
		function reconcile(file: PendingCommentFile): PendingCommentFile {
			const parent = file.parent;
			if (!parent) return file;
			if (ownCommentIds.has(parent.id))
				return parent.seen
					? file
					: { ...file, parent: { ...parent, seen: true } };
			return parent.seen && commentsReady
				? { ...file, parent: undefined }
				: file;
		}
		const files = pendingFiles.map(reconcile);
		retry.current = { files, ownCommentIds };
		if (files.some((file, index) => file !== pendingFiles[index])) {
			setPendingFiles((current) =>
				current === pendingFiles ? files : current.map(reconcile),
			);
			const removed = new Map<string, string>();
			for (const [index, file] of pendingFiles.entries()) {
				const parent = file.parent;
				if (parent?.queuedBody != null && !files[index]?.parent)
					removed.set(parent.id, parent.queuedBody);
			}
			for (const text of removed.values()) recoverBody(text);
		}
	}, [pendingFiles, ownCommentIds, commentsReady, recoverBody]);

	const members = useMemo(
		() => memberships.filter((mem) => mem.workspaceId === workspaceId),
		[memberships, workspaceId],
	);
	const memberIds = useMemo(
		() => new Set(members.map((mem) => mem.userId)),
		[members],
	);
	const userMap = useMemo(() => {
		const map = new Map<string, { name: string; image: string | null }>();
		for (const mem of memberships) {
			if (mem.user && !map.has(mem.userId)) {
				map.set(mem.userId, {
					name: mem.user.name,
					image: mem.user.image ?? null,
				});
			}
		}
		return map;
	}, [memberships]);

	const memberPeople = useMemo<Person[]>(
		() =>
			members.map((mem) => ({
				name: mem.user?.name ?? mem.userId,
				userId: mem.userId,
				image: mem.user?.image,
			})),
		[members],
	);
	const connectionPeople = useMemo<Person[]>(
		() =>
			deriveConnections(memberships, me)
				.filter((id) => !memberIds.has(id))
				.map((id) => ({
					name: userMap.get(id)?.name ?? id,
					userId: id,
					image: userMap.get(id)?.image ?? null,
				})),
		[memberships, me, memberIds, userMap],
	);

	const callerRole = members.find((mem) => mem.userId === me)?.role ?? null;
	const canInvite =
		members[0]?.workspace?.kind === "shared" &&
		!restricted &&
		callerRole != null &&
		INVITE_ROLES.has(callerRole);
	const canAttach = callerRole != null && WRITE_ROLES.has(callerRole);
	const workspaceName =
		members.find((member) => member.workspace)?.workspace?.name ??
		m.field_workspace();
	const commentIdsWithAttachments = useMemo(
		() =>
			new Set(
				attachments
					.filter((row) => row.parentKind === "comment")
					.map((row) => row.parentId),
			),
		[attachments],
	);

	const mention = activeMention(body, caret);
	const emailMention =
		canInvite &&
		mention &&
		parseMentionEmails(`@${mention.query}`)[0] === mention.query.toLowerCase()
			? mention.query
			: null;
	const suggestions = useMemo(() => {
		if (!mention || restricted) return [];
		const q = mention.query.toLowerCase();
		const ranked = [
			...memberPeople,
			...(canInvite ? connectionPeople : []),
		].filter((p) => p.name.toLowerCase().startsWith(q));
		return ranked.slice(0, 6);
	}, [mention, memberPeople, connectionPeople, restricted, canInvite]);

	function run(mutation: { client: Promise<unknown> }) {
		setError(null);
		return runMutation(mutation, setError);
	}

	function insertMention(name: string) {
		if (!mention) return;
		const next = `${body.slice(0, mention.start)}@${name} ${body.slice(caret)}`;
		setBody(next);
		const pos = mention.start + name.length + 2;
		setCaret(pos);
		requestAnimationFrame(() => {
			const el = textareaRef.current;
			if (el) {
				el.focus();
				el.setSelectionRange(pos, pos);
			}
		});
	}

	async function resolveMentionEmails(lookups: MentionLookup[]) {
		const invites: MentionInvite[] = [];
		const failures: MentionLookup[] = [];
		for (const lookup of lookups) {
			const { email, seen } = lookup;
			try {
				const res = await fetch(
					`/api/users/lookup?email=${encodeURIComponent(email)}&exact=true`,
					{ credentials: "include" },
				);
				if (!res.ok) throw new Error(`Mention lookup failed (${res.status})`);
				const [person] = (await res.json()) as { id: string }[];
				if (person) {
					if (memberIds.has(person.id) || seen.has(person.id)) continue;
					seen.add(person.id);
				}
				invites.push({ name: email, email });
			} catch (caught) {
				console.error("Mention lookup failed", caught);
				failures.push(lookup);
			}
		}
		if (invites.length > 0)
			setMentionInvites((pending) => [...pending, ...invites]);
		setFailedMentionLookups((pending) => [
			...pending.filter((lookup) => !lookups.includes(lookup)),
			...failures,
		]);
	}

	async function resolveNonMemberInvites(text: string) {
		if (!canInvite) return;
		const invites: MentionInvite[] = [];
		const seen = new Set<string>();
		for (const handle of parseMentions(text)) {
			if (memberPeople.some((p) => personMatchesHandle(p.name, handle)))
				continue;
			const conn = connectionPeople.find((p) =>
				personMatchesHandle(p.name, handle),
			);
			if (conn?.userId && !seen.has(conn.userId)) {
				seen.add(conn.userId);
				invites.push({ name: conn.name });
			}
		}
		if (invites.length > 0)
			setMentionInvites((pending) => [...pending, ...invites]);
		const emails = parseMentionEmails(text);
		if (emails.length > 0)
			await resolveMentionEmails(emails.map((email) => ({ email, seen })));
	}

	async function retryMentionLookups() {
		if (!canInvite || busy || failedMentionLookups.length === 0) return;
		setBusy(true);
		try {
			await resolveMentionEmails(failedMentionLookups);
		} finally {
			setBusy(false);
		}
	}

	function updatePendingFile(id: string, patch: Partial<PendingCommentFile>) {
		setPendingFiles((files) =>
			files.map((file) => (file.id === id ? { ...file, ...patch } : file)),
		);
	}

	function queueFiles(files: File[]) {
		setPendingFiles((current) => [
			...current,
			...files.map((file) => ({
				id: randomId(),
				file,
				selectionController: new AbortController(),
			})),
		]);
	}

	async function uploadCommentFiles(
		files: PendingCommentFile[],
		commentId: string,
		key: WorkspaceKeyMaterial,
	) {
		for (const pending of files) {
			if (pending.selectionController.signal.aborted) continue;
			const controller = new AbortController();
			updatePendingFile(pending.id, {
				controller,
				error: undefined,
			});
			try {
				await uploadAttachment(
					{
						file: pending.file,
						workspaceId,
						parentKind: "comment",
						parentId: commentId,
						keyVersion: key.keyVersion,
						wdk: key.wdk,
					},
					{
						id: pending.id,
						signal: controller.signal,
						fetcher: keyring.runtime.attachments?.fetcher,
						onProgress: (progress) =>
							updatePendingFile(pending.id, {
								progress: {
									phase:
										progress.phase === "encrypting"
											? "encrypting"
											: "uploading",
									loaded: progress.loaded,
									total: progress.total,
								},
							}),
					},
				);
				setPendingFiles((current) =>
					current.filter((file) => file.id !== pending.id),
				);
			} catch (caught) {
				if (controller.signal.aborted) continue;
				console.error("attachments: comment upload failed", caught);
				gate.reportUploadFailure(caught);
				updatePendingFile(pending.id, {
					error: m.attachment_error_upload_failed(),
					progress: undefined,
				});
			}
		}
	}

	async function submitWithFiles(
		text: string,
		files: PendingCommentFile[],
		key: WorkspaceKeyMaterial,
	) {
		if (fileSubmissionPending.current) {
			setError(m.attachment_key_wait_busy());
			return;
		}
		if (key.workspaceId !== workspaceId) {
			console.error("attachments: key belongs to another workspace");
			setError(m.attachment_error_upload_failed());
			return;
		}
		const focusIntent = composerReturn.current;
		fileSubmissionPending.current = true;
		setBusy(true);
		try {
			setError(null);
			const parent = files.find((file) => file.parent)?.parent;
			if (!parent && exceedsContentLength(text, CONTENT_LIMITS.comment)) {
				setError(contentLimitMessage("characters", CONTENT_LIMITS.comment));
				return;
			}
			const commentId = parent?.id ?? randomId();
			const target = { id: commentId, taskId: task.id };
			const mutation = zero.mutate(
				parent
					? mutators.comment.confirmAttachmentParent(target)
					: mutators.comment.add({ ...target, body: text }),
			);
			const local = mutationResultFailure(await mutation.client);
			if (local) {
				setError(
					parent?.queuedBody != null && local.kind === "zero"
						? m.comment_attachments_waiting_for_sync()
						: mutationFailureMessage(local, m.mutation_failed),
				);
				return;
			}
			// A direct upload can only reserve against a server-confirmed parent.
			const server = mutation.server.then(mutationResultFailure);
			const failure = await waitForCommentParent(zero.connection.state, server);
			if (failure?.kind === "app") {
				if (
					parent &&
					mutatorErrorCode(failure.message) === "comment_parent_missing"
				) {
					const queuedBody = retry.current.files.find(
						(file) => file.parent?.id === parent.id,
					)?.parent?.queuedBody;
					if (queuedBody) recoverBody(queuedBody);
					setPendingFiles((current) =>
						current.map((file) =>
							file.parent?.id === parent.id
								? { ...file, parent: undefined }
								: file,
						),
					);
				}
				setError(mutationFailureMessage(failure, m.mutation_failed));
				return;
			}
			if (!parent && bodyRef.current.trim() === text) {
				setBody("");
				setCaret(0);
			}
			if (!parent || !failure) {
				const next: AttachmentParent = {
					id: commentId,
					seen:
						parent?.seen ||
						(retry.current.ownCommentIds.has(commentId) ? true : undefined),
					queuedBody: failure ? text : undefined,
				};
				setPendingFiles((current) =>
					current.map((file) =>
						files.some((candidate) => candidate.id === file.id)
							? { ...file, parent: next }
							: file,
					),
				);
			}
			if (failure) {
				// A send can finish locally before Zero receives the acknowledgement.
				if (failure === CONNECTION_LOST) {
					void server.then((result) => {
						if (result) return;
						setPendingFiles((current) =>
							current.map((file) =>
								file.parent?.id === commentId && file.parent.queuedBody != null
									? {
											...file,
											parent: { ...file.parent, queuedBody: undefined },
										}
									: file,
							),
						);
					});
				}
				setError(
					!parent || parent.queuedBody != null
						? m.comment_attachments_waiting_for_sync()
						: mutationFailureMessage(failure, m.mutation_failed),
				);
				if (!parent) void resolveNonMemberInvites(text);
				return;
			}
			await uploadCommentFiles(files, commentId, key);
			if (!parent) await resolveNonMemberInvites(text);
		} catch (caught) {
			setError(mutationErrorMessage(caught, m.mutation_failed));
		} finally {
			fileSubmissionPending.current = false;
			setBusy(false);
			if (focusIntent) focusIntent.ready = true;
		}
	}

	const hasFileParent = pendingFiles.some((file) => file.parent);

	async function submit(retryFiles = false) {
		const text = retryFiles ? "" : body.trim();
		if (exceedsContentLength(text, CONTENT_LIMITS.comment)) {
			setError(contentLimitMessage("characters", CONTENT_LIMITS.comment));
			return;
		}
		if (
			(!text && pendingFiles.length === 0) ||
			busy ||
			selectionPending.current ||
			submissionPending.current ||
			fileSubmissionPending.current
		)
			return;
		const composer = textareaRef.current;
		const initiator = document.activeElement;
		const focusIntent: ComposerReturn | null =
			composer &&
			(initiator === composer ||
				initiator === sendButton.current ||
				initiator === document.body)
				? {
						composer,
						initiator,
						zero,
						userId: me,
						taskId: task.id,
						workspaceId,
						ready: false,
						rotation: null,
					}
				: null;
		composerReturn.current = focusIntent;
		submissionPending.current = true;
		setBusy(true);
		let restoreFocus = false;
		try {
			if (pendingFiles.length > 0 && (!hasFileParent || !text)) {
				const selectedIds = new Set(pendingFiles.map((file) => file.id));
				const retryingParent = pendingFiles.find((file) => file.parent)?.parent
					?.id;
				let callbackStarted = false;
				await gate.runWithFiles(
					pendingFiles.map((file) => file.file),
					(key, _files, automatic) => {
						if (callbackStarted) return;
						callbackStarted = true;
						// Sync can resolve or delete the queued parent during the key wait.
						const selected = retry.current.files.filter(
							(file) =>
								selectedIds.has(file.id) &&
								!file.selectionController.signal.aborted,
						);
						if (
							selected.length === 0 ||
							(retryingParent &&
								!selected.some((file) => file.parent?.id === retryingParent))
						)
							return;
						// The wait's own retry posts what was sent; a resume the user triggers
						// (rotation dialog) posts the draft as it stands.
						return submitWithFiles(
							retryingParent || automatic ? text : bodyRef.current.trim(),
							selected,
							key,
						);
					},
				);
				restoreFocus = !callbackStarted && !gate.hasPendingAction();
				return;
			}
			setError(null);
			const saved = await run(
				zero.mutate(
					mutators.comment.add({
						id: randomId(),
						taskId: task.id,
						body: text,
					}),
				),
			);
			if (!saved) return;
			setBody("");
			setCaret(0);
			if (focusIntent) focusIntent.ready = true;
			await resolveNonMemberInvites(text);
		} catch (caught) {
			setError(mutationErrorMessage(caught, m.mutation_failed));
		} finally {
			submissionPending.current = false;
			setBusy(false);
			if (restoreFocus && focusIntent && !gate.hasPendingAction())
				focusIntent.ready = true;
		}
	}

	async function confirmMentionInvites() {
		if (!canInvite || mentionInvites.length === 0 || busy) return;
		setBusy(true);
		setMentionInviteErrors([]);
		setCopied(null);
		const failures: string[] = [];
		try {
			for (const inv of mentionInvites) {
				try {
					const res = await fetch("/api/invite/create", {
						method: "POST",
						credentials: "include",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							workspaceId,
							role: "member",
							attachTaskId: task.id,
							attachKind: "mention",
							...(inv.email ? { email: inv.email } : {}),
						}),
					});
					if (!res.ok) {
						failures.push(
							m.mention_invite_failed_status({
								name: inv.name,
								status: res.status,
							}),
						);
						continue;
					}
					const data = (await res.json()) as {
						link: string;
						mail?: InviteMailStatus;
					};
					setInvitedLinks((links) => [
						...(links ?? []),
						{
							name: inv.name,
							link: data.link,
							mail: data.mail,
							email: inv.email,
						},
					]);
					setMentionInvites((pending) =>
						pending.filter((item) => item !== inv),
					);
				} catch (caught) {
					failures.push(
						mutationErrorMessage(caught, () =>
							m.mention_invite_failed({ name: inv.name }),
						),
					);
				}
			}
		} finally {
			setMentionInviteErrors(failures);
			setBusy(false);
		}
	}

	async function copyLink(link: string) {
		if (await copyText(link)) setCopied(link);
	}

	async function saveEdit(id: string) {
		const text = editBody.trim();
		if (!text) return;
		if (!(await run(zero.mutate(mutators.comment.edit({ id, body: text })))))
			return;
		setEditing(null);
		setEditBody("");
	}

	return (
		<div className="flex flex-col gap-2 text-sm" data-testid="comment-thread">
			<span className="text-muted-foreground">{m.comments_heading()}</span>

			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}

			<ul className="flex flex-col gap-3">
				{thread.map((c) => {
					const imported = c.importedAt != null;
					const name = c.author?.name ?? c.authorId ?? "";
					const mine = !imported && c.authorId === me;
					const canDelete =
						!imported || (callerRole != null && ADMIN_ROLES.has(callerRole));
					return (
						<li key={c.id} data-testid="comment-item" className="flex gap-2">
							{!imported && (
								<MemberAvatar
									name={name}
									image={c.author?.image}
									className="size-7"
								/>
							)}
							<div className="flex min-w-0 flex-1 flex-col gap-0.5">
								<div className="flex items-baseline gap-2">
									<span
										className={
											imported
												? "min-w-0 flex-1 font-medium [overflow-wrap:anywhere]"
												: "font-medium"
										}
									>
										{imported ? (
											c.historicalAuthorKind === "source_claim" &&
											c.historicalAuthorName ? (
												// Keep source text from reordering the translated label.
												isolated(
													(name) => m.comment_imported_author({ name }),
													c.historicalAuthorName,
												)
											) : (
												m.comment_imported_unknown()
											)
										) : (
											<bdi>{name}</bdi>
										)}
									</span>
									{c.createdAt != null && (
										<time
											dateTime={new Date(c.createdAt).toISOString()}
											className={
												imported
													? "max-w-[40%] shrink-0 text-xs text-muted-foreground"
													: "text-xs text-muted-foreground"
											}
										>
											{formatStamp(c.createdAt)}
										</time>
									)}
									{c.editedAt != null && (
										<span className="text-xs text-muted-foreground">
											{m.comment_edited_marker()}
										</span>
									)}
								</div>

								{editing === c.id ? (
									<div className="flex flex-col gap-1.5">
										<textarea
											aria-label={m.comment_edit_label()}
											dir="auto"
											rows={2}
											value={editBody}
											onChange={(e) => setEditBody(e.target.value)}
											className="w-full rounded-lg border bg-transparent p-2 text-sm outline-none focus-visible:border-ring"
										/>
										<div className="flex gap-1.5">
											<Button
												size="sm"
												onClick={() => saveEdit(c.id)}
												disabled={!editBody.trim()}
											>
												{m.comment_save()}
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onClick={() => setEditing(null)}
											>
												{m.comment_cancel()}
											</Button>
										</div>
									</div>
								) : (
									<p dir="auto" className="whitespace-pre-wrap break-words">
										{c.body}
									</p>
								)}

								{commentIdsWithAttachments.has(c.id) && (
									<AttachmentList
										workspaceId={workspaceId}
										parentKind="comment"
										parentId={c.id}
										onEmptyFocus={() => attachmentButton.current?.focus()}
									/>
								)}

								{editing !== c.id && (
									<div className="flex gap-1">
										{mine && (
											<Button
												variant="ghost"
												size="icon-sm"
												aria-label={m.comment_edit_label()}
												data-testid="comment-edit"
												onClick={() => {
													setEditing(c.id);
													setEditBody(c.body);
												}}
											>
												<Pencil />
											</Button>
										)}
										{canDelete && (
											<Button
												variant="ghost"
												size="icon-sm"
												aria-label={m.comment_delete_action()}
												data-testid="comment-delete"
												onClick={() =>
													void run(
														zero.mutate(mutators.comment.delete({ id: c.id })),
													)
												}
											>
												<Trash2 />
											</Button>
										)}
									</div>
								)}
							</div>
						</li>
					);
				})}
				{thread.length === 0 && (
					<li className="text-xs text-muted-foreground">
						{m.comments_empty()}
					</li>
				)}
			</ul>

			{canInvite && failedMentionLookups.length > 0 && (
				<div className="flex flex-col gap-2 rounded-md border p-2">
					<p role="alert" className="text-xs text-destructive">
						{m.mention_lookup_failed({
							emails: formatList([
								...new Set(failedMentionLookups.map(({ email }) => email)),
							]),
						})}
					</p>
					<div className="flex justify-end gap-2">
						<Button
							variant="ghost"
							size="sm"
							disabled={busy}
							onClick={() => setFailedMentionLookups([])}
						>
							{m.mention_invite_not_now()}
						</Button>
						<Button
							size="sm"
							data-testid="mention-lookup-retry"
							disabled={busy}
							onClick={() => void retryMentionLookups()}
						>
							{m.action_retry()}
						</Button>
					</div>
				</div>
			)}

			{canInvite && mentionInvites.length > 0 && (
				<div
					data-testid="mention-invite-confirm"
					className="flex flex-col gap-2 rounded-md border p-2"
				>
					<p>
						{m.mention_invite_confirm({
							names: formatList(mentionInvites.map((i) => i.name)),
						})}
					</p>
					<p className="text-xs text-muted-foreground">
						{m.mention_invite_hint()}
					</p>
					{mentionInviteErrors.length > 0 && (
						<p role="alert" className="text-xs text-destructive">
							{mentionInviteErrors.join(" ")}
						</p>
					)}
					<div className="flex justify-end gap-2">
						<Button
							variant="ghost"
							size="sm"
							disabled={busy}
							onClick={() => {
								setMentionInvites([]);
								setMentionInviteErrors([]);
							}}
						>
							{m.mention_invite_not_now()}
						</Button>
						<Button
							size="sm"
							data-testid="mention-invite-confirm-submit"
							disabled={busy}
							onClick={() => void confirmMentionInvites()}
						>
							{m.mention_invite_submit()}
						</Button>
					</div>
				</div>
			)}

			{invitedLinks && invitedLinks.length > 0 && (
				<div className="flex flex-col gap-2 rounded-md border p-2">
					<span className="text-xs text-muted-foreground">
						{m.mention_invite_created({ count: invitedLinks.length })}
					</span>
					{invitedLinks.map((l) => (
						<div
							key={l.link}
							data-testid="mention-invite-link"
							className="flex flex-col gap-1"
						>
							<span className="text-xs font-medium">{l.name}</span>
							<InviteMailNotice mail={l.mail} email={l.email ?? ""} />
							<div className="flex items-center gap-1.5">
								<Input
									readOnly
									value={l.link}
									aria-label={m.invite_link_for_aria({ name: l.name })}
									onFocus={(e) => e.currentTarget.select()}
								/>
								<Button
									type="button"
									variant="outline"
									size="icon"
									aria-label={m.invite_copy_link_for_aria({ name: l.name })}
									onClick={() => void copyLink(l.link)}
								>
									<Copy />
								</Button>
							</div>
							{copied === l.link && (
								<span role="status" className="text-xs text-muted-foreground">
									{m.copied_to_clipboard()}
								</span>
							)}
						</div>
					))}
					<Button
						variant="ghost"
						size="sm"
						className="self-end"
						onClick={() => {
							setInvitedLinks(null);
							setCopied(null);
						}}
					>
						{m.mention_invite_done()}
					</Button>
				</div>
			)}

			<AttachmentDropzone
				ref={attachmentPicker}
				gate={gate}
				onRotationOpen={(dialog) => {
					rotationDialog.current = dialog;
					const intent = composerReturn.current;
					if (intent && ownsComposer(intent)) intent.rotation = dialog;
				}}
				onRotationClose={(dialog) => {
					if (rotationDialog.current !== dialog) return false;
					rotationDialog.current = null;
					const intent = composerReturn.current;
					const returning = !!(
						intent?.ready &&
						ownsComposer(intent) &&
						canReturnComposer(intent)
					);
					setFocusEpoch((epoch) => epoch + 1);
					return returning;
				}}
				workspaceName={workspaceName}
				enabled={canAttach && !busy}
				onFilesReady={(files) => queueFiles(files)}
				onSelectionPendingChange={(pending) => {
					selectionPending.current = pending;
					setCheckingFiles(pending);
				}}
				showButton={false}
				compact
			>
				{pendingFiles.length > 0 && (
					<ul
						className="flex flex-col gap-2"
						data-testid="comment-pending-files"
					>
						{pendingFiles.map((pending) => (
							<PendingAttachmentTile
								key={pending.id}
								name={pending.file.name}
								size={formatBytes(pending.file.size)}
								progress={pending.progress}
								error={pending.error}
								ready={!pending.progress && !pending.error}
								onCancel={
									busy && !pending.progress
										? undefined
										: () => {
												if (
													(submissionPending.current ||
														fileSubmissionPending.current) &&
													!pending.progress
												)
													return;
												pending.selectionController.abort();
												pending.controller?.abort();
												setPendingFiles((files) =>
													files.filter((file) => file.id !== pending.id),
												);
											}
								}
							/>
						))}
					</ul>
				)}
				{hasFileParent && body.trim() && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={busy || checkingFiles}
						data-testid="comment-retry-files"
						onClick={() => void submit(true)}
					>
						{m.comment_retry_file_upload()}
					</Button>
				)}
				<div className="relative flex items-end gap-1.5">
					<div className="relative flex-1">
						<textarea
							ref={textareaRef}
							aria-label={m.comment_input_label()}
							data-testid="comment-input"
							dir="auto"
							disabled={busy}
							placeholder={m.comment_input_label()}
							rows={2}
							value={body}
							onChange={(e) => {
								setBody(e.target.value);
								setCaret(e.target.selectionStart ?? e.target.value.length);
							}}
							onKeyUp={(e) =>
								setCaret(e.currentTarget.selectionStart ?? body.length)
							}
							onClick={(e) =>
								setCaret(e.currentTarget.selectionStart ?? body.length)
							}
							className="w-full rounded-lg border bg-transparent p-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
						/>
						{!busy && mention && (suggestions.length > 0 || emailMention) && (
							<ul
								data-testid="mention-suggest"
								className="absolute bottom-full left-0 z-10 mb-1 max-h-48 w-56 overflow-y-auto rounded-md border bg-popover p-1 shadow-overlay"
							>
								{emailMention && (
									<li>
										<button
											type="button"
											data-testid="mention-invite-email"
											onClick={() => insertMention(emailMention)}
											className="w-full rounded-sm px-1.5 py-1 text-start hover:bg-muted"
										>
											{m.assignee_invite_email({ email: emailMention })}
										</button>
									</li>
								)}
								{suggestions.map((p) => (
									<li key={p.userId ?? p.name}>
										<button
											type="button"
											data-testid="mention-suggest-option"
											onClick={() => insertMention(p.name)}
											className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-start hover:bg-muted"
										>
											<MemberAvatar
												name={p.name}
												image={p.image}
												className="size-5"
											/>
											<span className="min-w-0 flex-1 truncate">
												<bdi>{p.name}</bdi>
											</span>
										</button>
									</li>
								))}
							</ul>
						)}
					</div>
					{canAttach && (
						<Button
							ref={attachmentButton}
							type="button"
							variant="outline"
							size="icon"
							aria-label={m.attachment_add_to_comment()}
							disabled={busy}
							onClick={() => attachmentPicker.current?.openPicker()}
						>
							<Paperclip />
						</Button>
					)}
					<Button
						size="icon"
						aria-label={m.comment_send_action()}
						ref={sendButton}
						data-testid="comment-submit"
						aria-describedby={
							checkingFiles || busy ? checkingFilesId : undefined
						}
						aria-busy={busy}
						disabled={
							(!body.trim() && pendingFiles.length === 0) ||
							busy ||
							checkingFiles
						}
						onClick={() => void submit()}
					>
						<Send />
					</Button>
				</div>
				{(checkingFiles || busy) && (
					<p
						id={checkingFilesId}
						role="status"
						className="text-xs text-muted-foreground"
					>
						{busy ? m.comment_sending() : m.comment_attachment_checking()}
					</p>
				)}
			</AttachmentDropzone>
		</div>
	);
}
