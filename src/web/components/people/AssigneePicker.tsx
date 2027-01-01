import { useQuery, useZero } from "@rocicorp/zero/react";
import { Check, Copy, Search, UserPlus } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { runMutation } from "@/lib/run-mutation";
import { deriveConnections } from "../../../domain/connections.ts";
import type { InviteMailStatus } from "../../../domain/invite.ts";
import { isValidInviteEmail } from "../../../domain/invite-email.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { mutators } from "../../../zero/mutators.ts";
import { queries } from "../../../zero/queries.ts";
import type { schema, Task } from "../../../zero/schema.gen.ts";
import { NameList } from "../../lib/bidi.tsx";
import { copyText } from "../../lib/clipboard.ts";
import { httpErrorMessage } from "../../lib/http-error.ts";
import { formatList } from "../../lib/intl-format.ts";
import { isRtl } from "../../lib/locale.ts";
import { mutationErrorMessage } from "../../lib/mutator-messages.ts";
import { MemberAvatar } from "./avatar.tsx";
import { InviteMailNotice } from "./InviteMailNotice";

type LookupUser = { id: string; name: string; image: string | null };
type Pending = { name: string; userId?: string; email?: string };

const INVITE_ROLES = new Set(["owner", "admin", "member"]);

// Multi-select assignee picker (design 3). Members toggle on/off via the
// assign/unassign mutators. A non-member (a connection outside this workspace,
// or someone found by email) is never silently granted: selecting one raises an
// explicit "invite & assign" confirm that POSTs an invite carrying the pending
// assignment, which attaches when they accept. The invite affordance is role-
// gated to member+ (mirrors MembersPanel.canInvite); lower roles see a hint.
export function AssigneePicker({
	task,
	workspaceId,
	disabled = false,
}: {
	task: Task;
	workspaceId: string;
	disabled?: boolean;
}) {
	const zero = useZero<typeof schema>();
	const me = zero.userID ?? "";
	const [memberships] = useQuery(queries.memberships.mine());
	const [assignees] = useQuery(queries.assignees.mine());

	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState<Pending | null>(null);
	const [invitedLink, setInvitedLink] = useState<string | null>(null);
	const [inviteMail, setInviteMail] = useState<InviteMailStatus | undefined>(
		undefined,
	);
	const [inviteMailTo, setInviteMailTo] = useState("");
	const [copied, setCopied] = useState(false);
	const [email, setEmail] = useState("");
	const [busy, setBusy] = useState(false);
	const [results, setResults] = useState<LookupUser[] | null>(null);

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

	const members = useMemo(
		() => memberships.filter((mem) => mem.workspaceId === workspaceId),
		[memberships, workspaceId],
	);
	const memberIds = useMemo(
		() => new Set(members.map((mem) => mem.userId)),
		[members],
	);
	const connectionIds = useMemo(
		() => deriveConnections(memberships, me).filter((id) => !memberIds.has(id)),
		[memberships, me, memberIds],
	);
	const callerRole = members.find((mem) => mem.userId === me)?.role ?? null;
	const canAssign = callerRole != null && INVITE_ROLES.has(callerRole);
	const isShared = members[0]?.workspace?.kind === "shared";
	const canInvite = isShared && canAssign;
	const workspaceName = members[0]?.workspace?.name ?? null;

	const assignedIds = useMemo(
		() =>
			new Set(
				assignees.filter((a) => a.taskId === task.id).map((a) => a.userId),
			),
		[assignees, task.id],
	);

	function toggleMember(userId: string) {
		if (disabled) return;
		setError(null);
		const assigned = assignedIds.has(userId);
		const mutation = assigned
			? mutators.task.unassign({ taskId: task.id, userId })
			: mutators.task.assign({ taskId: task.id, userId });
		void runMutation(zero.mutate(mutation), setError);
	}

	function requestInvite(p: Pending) {
		if (disabled) return;
		setInvitedLink(null);
		setInviteMail(undefined);
		setInviteMailTo("");
		setCopied(false);
		setPending(p);
	}

	async function confirmInvite() {
		if (!pending || busy || disabled) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/invite/create", {
				method: "POST",
				credentials: "include",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					workspaceId,
					role: "member",
					attachTaskId: task.id,
					attachKind: "assign",
					...(pending.email ? { email: pending.email } : {}),
				}),
			});
			if (!res.ok) {
				setError(
					await httpErrorMessage(
						res,
						m.invite_create_failed_status({ status: res.status }),
					),
				);
				return;
			}
			const data = (await res.json()) as {
				link: string;
				mail?: InviteMailStatus;
			};
			setInviteMail(data.mail);
			setInviteMailTo(pending.email ?? "");
			setInvitedLink(data.link);
			setPending(null);
		} catch (e) {
			setError(mutationErrorMessage(e, m.invite_create_failed));
		} finally {
			setBusy(false);
		}
	}

	async function lookup() {
		const q = email.trim();
		if (!q || busy) return;
		setBusy(true);
		setError(null);
		setResults(null);
		try {
			const res = await fetch(
				`/api/users/lookup?email=${encodeURIComponent(q)}`,
				{ credentials: "include" },
			);
			if (!res.ok) {
				setError(m.assignee_lookup_failed_status({ status: res.status }));
				setResults(null);
				return;
			}
			setResults((await res.json()) as LookupUser[]);
		} catch (e) {
			setResults(null);
			setError(mutationErrorMessage(e, m.assignee_lookup_failed));
		} finally {
			setBusy(false);
		}
	}

	async function copyLink() {
		if (!invitedLink) return;
		if (await copyText(invitedLink)) setCopied(true);
	}

	const searchQuery = email.trim();
	const inviteAddress = isValidInviteEmail(searchQuery) ? searchQuery : null;
	const matches = searchQuery
		? results?.filter(
				(u) =>
					memberIds.has(u.id) || inviteAddress || connectionIds.includes(u.id),
			)
		: undefined;
	const assignedCount = assignedIds.size;
	const assignedNameItems = [...assignedIds].map(
		(id) => userMap.get(id)?.name ?? m.group_unknown_user(),
	);
	const assignedNames = formatList(assignedNameItems);

	return (
		<div className="min-w-0 max-w-full text-sm">
			<Popover
				onOpenChange={(o) => {
					if (!o) {
						setPending(null);
						setResults(null);
						setEmail("");
						setInvitedLink(null);
						setError(null);
					}
				}}
			>
				<PopoverTrigger asChild>
					<Button
						disabled={disabled}
						variant="outline"
						size="sm"
						aria-label={
							assignedCount > 0
								? m.assignee_chips_aria({ names: assignedNames })
								: undefined
						}
						className="h-auto min-h-8 max-w-full justify-start gap-1.5 py-1 text-start whitespace-normal pointer-coarse:min-h-11"
						data-testid="assignee-open"
					>
						<UserPlus />
						<span
							dir={isRtl(getLocale()) ? "rtl" : "ltr"}
							className="min-w-0 wrap-anywhere"
						>
							{assignedCount > 0 ? (
								<NameList names={assignedNameItems} />
							) : (
								m.assignee_open()
							)}
						</span>
					</Button>
				</PopoverTrigger>
				<PopoverContent
					align="start"
					className="w-72"
					data-testid="assignee-picker"
				>
					<div className="flex max-h-72 flex-col gap-3 overflow-y-auto">
						{error && (
							<p role="alert" className="text-xs text-destructive">
								{error}
							</p>
						)}

						{pending ? (
							<div
								data-testid="assignee-invite-confirm"
								className="flex flex-col gap-2 rounded-md border p-2"
							>
								<p>
									{workspaceName
										? m.assignee_invite_confirm({
												name: pending.name,
												workspace: workspaceName,
											})
										: m.assignee_invite_confirm_no_workspace({
												name: pending.name,
											})}
								</p>
								<p className="text-xs text-muted-foreground">
									{m.assignee_invite_hint()}
								</p>
								<div className="flex justify-end gap-2">
									<Button
										variant="ghost"
										size="sm"
										onClick={() => setPending(null)}
									>
										{m.assignee_invite_cancel()}
									</Button>
									<Button
										size="sm"
										data-testid="assignee-invite-confirm-submit"
										disabled={busy}
										onClick={() => void confirmInvite()}
									>
										{m.assignee_invite_submit()}
									</Button>
								</div>
							</div>
						) : invitedLink ? (
							<div className="flex flex-col gap-2 rounded-md border p-2">
								<InviteMailNotice mail={inviteMail} email={inviteMailTo} />
								<span className="text-xs text-muted-foreground">
									{m.assignee_invite_created()}
								</span>
								<div className="flex items-center gap-1.5">
									<Input
										readOnly
										value={invitedLink}
										aria-label={m.invite_link_aria()}
										data-testid="assignee-invite-link"
										onFocus={(e) => e.currentTarget.select()}
									/>
									<Button
										type="button"
										variant="outline"
										size="icon"
										aria-label={m.invite_copy_link_aria()}
										onClick={() => void copyLink()}
									>
										<Copy />
									</Button>
								</div>
								{copied && (
									<span role="status" className="text-xs text-muted-foreground">
										{m.copied_to_clipboard()}
									</span>
								)}
							</div>
						) : null}

						<section className="flex flex-col gap-0.5">
							<h4 className="px-1 text-xs font-medium text-muted-foreground">
								{m.members_heading()}
							</h4>
							{members.map((mem) => {
								const name = mem.user?.name ?? mem.userId;
								const assigned = assignedIds.has(mem.userId);
								return (
									<button
										key={mem.id}
										type="button"
										data-testid="assignee-option"
										aria-pressed={assigned}
										disabled={!canAssign}
										onClick={() => toggleMember(mem.userId)}
										className="flex items-center gap-2 rounded-md px-1.5 py-1 text-start hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
									>
										<MemberAvatar
											name={name}
											image={mem.user?.image}
											className="size-6"
										/>
										<span className="min-w-0 flex-1 truncate">
											<bdi>{name}</bdi>
											{mem.userId === me && (
												<span className="text-muted-foreground">
													{" "}
													{m.person_you_suffix()}
												</span>
											)}
										</span>
										<span className="flex size-4 items-center justify-center">
											{assigned && <Check className="size-3.5" />}
										</span>
									</button>
								);
							})}
						</section>

						{isShared && connectionIds.length > 0 && (
							<section className="flex flex-col gap-0.5">
								<h4 className="px-1 text-xs font-medium text-muted-foreground">
									{m.connections_section_heading()}
								</h4>
								{connectionIds.map((userId) => {
									const u = userMap.get(userId);
									const name = u?.name ?? userId;
									return (
										<button
											key={userId}
											type="button"
											data-testid="assignee-option"
											disabled={!canInvite}
											onClick={() => requestInvite({ name, userId })}
											className="flex items-center gap-2 rounded-md px-1.5 py-1 text-start hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
										>
											<MemberAvatar
												name={name}
												image={u?.image}
												className="size-6"
											/>
											<span className="min-w-0 flex-1 truncate">{name}</span>
											<span className="text-xs text-muted-foreground">
												{canInvite
													? m.assignee_row_invite()
													: m.assignee_row_ask_admin()}
											</span>
										</button>
									);
								})}
							</section>
						)}

						{isShared && (
							<section className="flex flex-col gap-1.5 border-t pt-2">
								<h4 className="px-1 text-xs font-medium text-muted-foreground">
									{m.assignee_find_by_email_heading()}
								</h4>
								<div className="flex items-center gap-1.5">
									<Input
										type="email"
										disabled={busy}
										placeholder={m.email_placeholder()}
										aria-label={m.assignee_find_by_email_aria()}
										data-testid="assignee-email"
										value={email}
										onChange={(e) => {
											setEmail(e.target.value);
											setResults(null);
										}}
										onKeyDown={(e) => {
											if (e.key === "Enter") void lookup();
										}}
									/>
									<Button
										type="button"
										variant="outline"
										size="icon"
										aria-label={m.assignee_search_action()}
										disabled={busy || !email.trim()}
										onClick={() => void lookup()}
									>
										<Search />
									</Button>
								</div>
								{results?.length === 0 &&
									searchQuery &&
									(inviteAddress ? (
										<button
											type="button"
											data-testid="assignee-invite-email"
											disabled={!canInvite}
											onClick={() =>
												requestInvite({
													name: inviteAddress,
													email: inviteAddress,
												})
											}
											className="rounded-md px-1.5 py-1 text-start hover:bg-muted disabled:opacity-60"
										>
											{m.assignee_invite_email({ email: inviteAddress })}
										</button>
									) : (
										<p className="text-xs text-muted-foreground">
											{m.assignee_no_match()}
										</p>
									))}
								{matches?.map((u) => (
									<button
										key={u.id}
										type="button"
										data-testid="assignee-option"
										disabled={memberIds.has(u.id) ? !canAssign : !canInvite}
										aria-pressed={
											memberIds.has(u.id) ? assignedIds.has(u.id) : undefined
										}
										onClick={() =>
											memberIds.has(u.id)
												? toggleMember(u.id)
												: requestInvite(
														inviteAddress
															? { name: u.name, email: inviteAddress }
															: { name: u.name, userId: u.id },
													)
										}
										className="flex items-center gap-2 rounded-md px-1.5 py-1 text-start hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
									>
										<MemberAvatar
											name={u.name}
											image={u.image}
											className="size-6"
										/>
										<span className="min-w-0 flex-1 truncate">
											<bdi>{u.name}</bdi>
										</span>
										<span className="text-xs text-muted-foreground">
											{memberIds.has(u.id)
												? assignedIds.has(u.id) && (
														<Check className="size-3.5" />
													)
												: canInvite
													? m.assignee_row_invite()
													: m.assignee_row_ask_admin()}
										</span>
									</button>
								))}
								{matches && results && matches.length < results.length && (
									<p
										data-testid="assignee-lookup-unavailable"
										className="text-xs text-muted-foreground"
									>
										{m.assignee_lookup_unavailable()}
									</p>
								)}
							</section>
						)}
					</div>
				</PopoverContent>
			</Popover>
		</div>
	);
}
