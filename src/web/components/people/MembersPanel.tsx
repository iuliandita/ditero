import { useQuery, useZero } from "@rocicorp/zero/react";
import { Baby, Copy, UserPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { useIsDesktop } from "@/lib/use-media-query";
import { type Role, raisesToAdmin } from "../../../domain/role.ts";
import { m } from "../../../paraglide/messages.js";
import { mutators } from "../../../zero/mutators.ts";
import { queries } from "../../../zero/queries.ts";
import type { schema } from "../../../zero/schema.gen.ts";
import { copyText } from "../../lib/clipboard.ts";
import {
	confirmationMessage,
	confirmationRefusal,
	passwordRequired,
	withRecentSignIn,
} from "../../lib/factor-confirmation.ts";
import { waitUntilSent } from "../../lib/local-saves.ts";
import { mutationErrorMessage } from "../../lib/mutator-messages.ts";
import { useNativeAccount } from "../../lib/native-account.tsx";
import { runMutation } from "../../lib/run-mutation.ts";
import { ConfirmSignInFactor } from "../settings/ConfirmSignInFactor.tsx";
import { NativeBrowserSettings } from "../settings/NativeBrowserSettings.tsx";
import { SaveStatus } from "../settings/SaveStatus.tsx";
import { useConfirm } from "../ui/confirm.tsx";
import { RowActions } from "../ui/row-actions.tsx";
import { AddKid } from "./AddKid.tsx";
import { MemberAvatar } from "./avatar.tsx";
import { InviteDialog } from "./InviteDialog.tsx";
import { memberActions } from "./memberActions.ts";
import { ROLE_LABELS } from "./role-labels.ts";

const ROLE_BADGE: Record<Role, "default" | "secondary" | "outline"> = {
	owner: "default",
	admin: "secondary",
	member: "outline",
	viewer: "outline",
};

type RoleChange = { id: string; role: Role };

export function MembersPanel({
	workspaceId,
	workspaceName,
	open,
	onOpenChange,
}: {
	workspaceId: string;
	workspaceName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const isDesktop = useIsDesktop();
	const zero = useZero<typeof schema>();
	const confirm = useConfirm();
	const [memberships] = useQuery(queries.memberships.mine());
	const [invites] = useQuery(queries.invites.forWorkspace());
	const [error, setError] = useState<string | null>(null);
	const [inviteOpen, setInviteOpen] = useState(false);
	const [addKidOpen, setAddKidOpen] = useState(false);
	// Links for invites minted this session. The token (and therefore the link)
	// is never synced, so an invite arriving via Zero sync has no copyable link --
	// only the row is available and we can offer Revoke. This map is the one place
	// the freshly created link survives long enough for the row to be copyable.
	const [createdLinks, setCreatedLinks] = useState<Record<string, string>>({});
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const native = useNativeAccount();
	const [savingRole, setSavingRole] = useState(false);
	const [confirming, setConfirming] = useState<{
		change: RoleChange;
		signal: AbortSignal;
	} | null>(null);
	const [browserNote, setBrowserNote] = useState(false);
	const attempt = useRef<AbortController | null>(null);
	// The refusal can arrive while the menu still closes, so the prompt cannot
	// tell on its own which button opened it.
	const rowButtons = useRef(new Map<string, HTMLButtonElement>());
	const promptedFrom = useRef<HTMLButtonElement | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: closing the panel or showing another workspace ends the attempt.
	useEffect(
		() => () => {
			attempt.current?.abort();
			setSavingRole(false);
			setConfirming(null);
			setBrowserNote(false);
			setError(null);
		},
		[open, workspaceId],
	);

	const members = useMemo(
		() => memberships.filter((mem) => mem.workspaceId === workspaceId),
		[memberships, workspaceId],
	);
	const pending = useMemo(
		() => invites.filter((inv) => inv.workspaceId === workspaceId),
		[invites, workspaceId],
	);
	const callerRole = useMemo(
		() =>
			(members.find((mem) => mem.userId === zero.userID)?.role as
				| Role
				| undefined) ?? null,
		[members, zero.userID],
	);
	const workspace = members.find((mem) => mem.workspace)?.workspace;
	const canInvite =
		workspace?.kind === "shared" &&
		(callerRole === "owner" ||
			callerRole === "admin" ||
			callerRole === "member");
	const ownerCount = useMemo(
		() => members.filter((mem) => mem.role === "owner").length,
		[members],
	);

	async function revoke(id: string) {
		await runMutation(zero.mutate(mutators.invite.revoke({ id })), setError);
	}
	async function setRole(change: RoleChange, from: Role) {
		setError(null);
		setBrowserNote(false);
		if (!raisesToAdmin(from, change.role)) {
			await runMutation(
				zero.mutate(mutators.membership.setRole(change)),
				setError,
			);
			return;
		}
		// The apps have no operation for this route.
		if (native) setBrowserNote(true);
		else await raiseRole(change);
	}
	// The row itself changes when the new role arrives through sync.
	async function raiseRole(change: RoleChange) {
		const controller = new AbortController();
		attempt.current = controller;
		const { signal } = controller;
		setError(null);
		setSavingRole(true);
		try {
			// An older change still in the queue would undo this one.
			if (!(await waitUntilSent(zero, signal))) {
				if (!signal.aborted)
					setError(
						navigator.onLine &&
							zero.connection.state.current.name === "connected"
							? m.pat_error_retry()
							: m.mutation_offline_not_saved(),
					);
				return;
			}
			const { response, error: refused } = await withRecentSignIn(
				"raise-member-role",
				async () => {
					const response = await fetch("/api/membership/role", {
						method: "POST",
						credentials: "include",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(change),
					});
					return { response, error: await confirmationRefusal(response) };
				},
				undefined,
				signal,
			);
			if (signal.aborted) return;
			if (passwordRequired(refused)) {
				promptedFrom.current = rowButtons.current.get(change.id) ?? null;
				setConfirming({ change, signal });
				return;
			}
			if (refused) {
				setError(confirmationMessage(refused) ?? m.mutation_failed());
				return;
			}
			if (!response.ok) {
				const message = mutationErrorMessage(
					await response.text(),
					m.mutation_failed,
				);
				if (!signal.aborted) setError(message);
			}
		} catch (e) {
			console.error("Raising a role failed", e);
			if (!signal.aborted) setError(m.mutation_offline_not_saved());
		} finally {
			if (!signal.aborted) setSavingRole(false);
		}
	}
	async function removeMember(id: string, name: string) {
		const ok = await confirm({
			title: m.member_remove_confirm_title({ name }),
			body: m.member_remove_confirm_body({ name, workspace: workspaceName }),
			confirmLabel: m.member_remove_confirm_action(),
			destructive: true,
		});
		if (!ok) return;
		await runMutation(
			zero.mutate(mutators.membership.remove({ id })),
			setError,
		);
	}
	async function leaveWorkspace(id: string) {
		const ok = await confirm({
			title: m.workspace_leave_title({ workspace: workspaceName }),
			body: m.workspace_leave_body({ workspace: workspaceName }),
			confirmLabel: m.workspace_leave_action(),
			destructive: true,
		});
		if (!ok) return;
		if (
			await runMutation(
				zero.mutate(mutators.membership.leave({ id })),
				setError,
			)
		)
			onOpenChange(false);
	}

	async function copy(id: string, link: string) {
		if (await copyText(link)) setCopiedId(id);
	}

	return (
		<>
			<Sheet open={open} onOpenChange={onOpenChange}>
				<SheetContent
					side={isDesktop ? "right" : "bottom"}
					data-testid="members-panel"
					className={isDesktop ? undefined : "max-h-[85dvh]"}
				>
					<SheetHeader>
						<SheetTitle>{m.members_heading()}</SheetTitle>
						<SheetDescription>
							{m.members_audience({ workspace: workspaceName })}
						</SheetDescription>
					</SheetHeader>

					<div className="flex flex-col gap-5 overflow-y-auto px-4">
						<section className="flex flex-col gap-2">
							<h3 className="text-xs font-medium text-muted-foreground">
								{m.members_heading()}
							</h3>
							<ul className="flex flex-col gap-1">
								{members.map((mem) => {
									const name = mem.user?.name ?? mem.userId;
									const role = (mem.role as Role) ?? "member";
									return (
										<li
											key={mem.id}
											data-testid="member-row"
											className="group flex items-center gap-3 rounded-lg border p-2"
										>
											<MemberAvatar name={name} image={mem.user?.image} />
											<span className="min-w-0 flex-1 truncate text-sm">
												<bdi>{name}</bdi>
												{mem.userId === zero.userID && (
													<span className="text-muted-foreground">
														{" "}
														{m.person_you_suffix()}
													</span>
												)}
											</span>
											<Badge variant={ROLE_BADGE[role]}>
												{ROLE_LABELS[role]()}
											</Badge>
											<RowActions
												buttonRef={(button) => {
													if (button) rowButtons.current.set(mem.id, button);
													else rowButtons.current.delete(mem.id);
												}}
												label={m.row_actions_for({ name })}
												actions={memberActions({
													membershipId: mem.id,
													memberName: name,
													memberRole: role,
													isSelf: mem.userId === zero.userID,
													callerRole,
													ownerCount,
													workspaceKind: workspace?.kind,
													callerOwnsWorkspace:
														workspace?.ownerId === zero.userID,
													savingRole,
													handlers: {
														setRole: (id, r) =>
															void setRole({ id, role: r }, role),
														leave: (id) => void leaveWorkspace(id),
														remove: (id, n) => void removeMember(id, n),
													},
												})}
											/>
										</li>
									);
								})}
							</ul>
						</section>

						{/* Pending invites only sync for owners/admins (queries.ts admin
						    gate); the section is simply empty for other roles. */}
						{pending.length > 0 && (
							<section className="flex flex-col gap-2">
								<h3 className="text-xs font-medium text-muted-foreground">
									{m.members_pending_heading()}
								</h3>
								<ul className="flex flex-col gap-1">
									{pending.map((inv) => {
										const link = createdLinks[inv.id];
										return (
											<li
												key={inv.id}
												className="flex items-center gap-2 rounded-lg border p-2"
											>
												<span className="min-w-0 flex-1 truncate text-sm">
													{inv.email ?? m.invite_link_entry_fallback()}
												</span>
												{link && (
													<Button
														type="button"
														variant="ghost"
														size="icon-sm"
														aria-label={m.invite_copy_link_aria()}
														onClick={() => void copy(inv.id, link)}
													>
														<Copy />
													</Button>
												)}
												<Button
													type="button"
													variant="destructive"
													size="sm"
													data-testid="invite-revoke"
													onClick={() => void revoke(inv.id)}
												>
													{m.invite_revoke()}
												</Button>
											</li>
										);
									})}
								</ul>
								{copiedId && (
									<span role="status" className="text-xs text-muted-foreground">
										{m.copied_to_clipboard()}
									</span>
								)}
							</section>
						)}

						{savingRole && <SaveStatus state="saving" />}
						{browserNote && (
							<div role="alert">
								<NativeBrowserSettings
									section="security"
									note={m.member_role_browser_note()}
								/>
							</div>
						)}
						{error && (
							<p role="alert" className="text-sm text-destructive">
								{error}
							</p>
						)}
					</div>

					{canInvite && callerRole && (
						<SheetFooter>
							<Button
								type="button"
								data-testid="invite-open"
								onClick={() => setInviteOpen(true)}
							>
								<UserPlus />
								{m.invite_people_action()}
							</Button>
							<Button
								type="button"
								variant="outline"
								data-testid="add-kid-open"
								onClick={() => setAddKidOpen(true)}
							>
								<Baby />
								{m.add_kid_action()}
							</Button>
						</SheetFooter>
					)}
				</SheetContent>
				{confirming && (
					<ConfirmSignInFactor
						action="raise-member-role"
						returnFocus={promptedFrom}
						onClose={() => setConfirming(null)}
						onConfirmed={() => {
							// The password can be accepted after the panel was closed.
							if (confirming.signal.aborted) return;
							setConfirming(null);
							void raiseRole(confirming.change);
						}}
					/>
				)}
			</Sheet>

			{canInvite && callerRole && (
				<InviteDialog
					workspaceId={workspaceId}
					callerRole={callerRole}
					open={inviteOpen}
					onOpenChange={setInviteOpen}
					onCreated={({ id, link }) =>
						setCreatedLinks((links) => ({ ...links, [id]: link }))
					}
				/>
			)}

			{canInvite && callerRole && (
				<AddKid
					workspaceId={workspaceId}
					open={addKidOpen}
					onOpenChange={setAddKidOpen}
				/>
			)}
		</>
	);
}
