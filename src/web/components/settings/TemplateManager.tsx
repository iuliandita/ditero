"use client";

import { useQuery, useZero } from "@rocicorp/zero/react";
import { useMemo, useState } from "react";
import { randomId } from "../../../domain/random-id.ts";
import type { Role } from "../../../domain/role.ts";
import { keyBetween } from "../../../domain/sort-key.ts";
import { m } from "../../../paraglide/messages.js";
import { getLocale } from "../../../paraglide/runtime.js";
import { mutators } from "../../../zero/mutators.ts";
import { queries } from "../../../zero/queries.ts";
import type { schema, Template } from "../../../zero/schema.gen.ts";
import { isolated } from "../../lib/bidi.tsx";
import { runMutation } from "../../lib/run-mutation.ts";
import { useConfirm } from "../ui/confirm.tsx";
import { RowActions } from "../ui/row-actions.tsx";
import { templateActions } from "./templateActions.ts";

/**
 * Workspace-scoped template list: the only surface reaching template.delete, and
 * a second entry point to template.instantiateList beside the create-list form.
 * Templates cannot be created here -- they only exist via "Save as template" on
 * a list -- so there is no new-template control and the empty state says where
 * to go instead.
 */
export function TemplateManager({
	workspaceId,
	role,
	onUsed,
}: {
	workspaceId: string;
	role: Role | null;
	/** Opens the list a "Use" just created. */
	onUsed?: (listId: string) => void;
}) {
	const zero = useZero<typeof schema>();
	const confirm = useConfirm();
	const [error, setError] = useState<string | null>(null);
	const [allTemplates] = useQuery(queries.templates.mine());
	const [allLists] = useQuery(queries.lists.mine());

	const templates = useMemo(
		() =>
			allTemplates
				.filter((t) => t.workspaceId === workspaceId)
				.sort((a, b) => a.name.localeCompare(b.name)),
		[allTemplates, workspaceId],
	);

	// Same placement rule as the create-list form: a template lands after the
	// workspace's current last list.
	const nextSortKey = useMemo(() => {
		const last = allLists.reduce<string | null>(
			(max, l) =>
				l.workspaceId === workspaceId && (max == null || l.sortKey > max)
					? l.sortKey
					: max,
			null,
		);
		return keyBetween(last, null);
	}, [allLists, workspaceId]);

	async function instantiate(template: Template) {
		const listId = randomId();
		setError(null);
		const created = await runMutation(
			zero.mutate(
				mutators.template.instantiateList({
					templateId: template.id,
					workspaceId,
					listId,
					sortKey: nextSortKey,
				}),
			),
			setError,
		);
		if (created) onUsed?.(listId);
	}

	async function remove(template: Template) {
		const ok = await confirm({
			title: m.template_delete_title(),
			body: m.template_delete_confirm({ name: template.name }),
			confirmLabel: m.action_delete(),
			destructive: true,
		});
		if (!ok) return;
		void zero
			.mutate(mutators.template.delete({ id: template.id }))
			.client.catch((e) => console.error("template.delete failed", e));
	}

	return (
		<section
			aria-labelledby="template-manager-heading"
			data-testid="template-manager"
		>
			<h3 id="template-manager-heading" className="text-sm font-semibold">
				{m.templates_heading()}
			</h3>

			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}

			{templates.length === 0 ? (
				<p className="mt-4 py-6 text-center text-xs text-muted-foreground">
					{m.templates_empty()}
				</p>
			) : (
				<ul className="mt-3 flex flex-col">
					{templates.map((template) => (
						// `group` is what reveals the kebab on desktop: RowActions is
						// opacity-0 until group-hover/group-focus-within.
						<li
							key={template.id}
							data-testid="template-row"
							className="group flex items-center gap-2 rounded-lg px-1 py-1"
						>
							{template.importedAt != null ? (
								<details
									className="min-w-0 flex-1 text-sm"
									data-testid="template-attribution"
								>
									<summary className="min-h-11 cursor-pointer py-3 wrap-anywhere">
										<bdi>{template.name}</bdi>
									</summary>
									<div className="space-y-1 pb-3 text-xs text-muted-foreground wrap-anywhere">
										<p>
											{template.historicalCreatorKind === "source_claim" &&
											template.historicalCreatorName
												? isolated(
														(name) => m.template_imported_creator({ name }),
														template.historicalCreatorName,
													)
												: m.template_imported_creator_unknown()}
										</p>
										<p>
											{m.template_imported_time({
												time: new Intl.DateTimeFormat(getLocale(), {
													dateStyle: "medium",
													timeStyle: "short",
												}).format(template.importedAt),
											})}
										</p>
										{template.provenanceRedactedAt != null && (
											<p>{m.completion_history_imported_redacted()}</p>
										)}
									</div>
								</details>
							) : (
								<span className="min-w-0 flex-1 truncate text-sm">
									{template.name}
								</span>
							)}
							<RowActions
								label={m.row_actions_for({ name: template.name })}
								actions={templateActions({
									template,
									role,
									userId: zero.userID ?? "",
									handlers: {
										use: instantiate,
										remove: (t) => void remove(t),
									},
								})}
							/>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
