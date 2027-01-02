import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { NativeSettingsSection } from "../../domain/native-settings.ts";
import type { Role } from "../../domain/role.ts";
import { m } from "../../paraglide/messages.js";
import { EncryptedFilesPanel } from "../components/e2e/EncryptedFilesPanel.tsx";
import { KarmaPanel } from "../components/karma/KarmaPanel.tsx";
import { AccountDeletionPanel } from "../components/settings/AccountDeletionPanel.tsx";
import { AccountPanel } from "../components/settings/AccountPanel.tsx";
import { CalendarFeedsPanel } from "../components/settings/CalendarFeedsPanel.tsx";
import { DataPortabilityPanel } from "../components/settings/DataPortabilityPanel.tsx";
import { DisplaySettings } from "../components/settings/DisplaySettings.tsx";
import { FocusSettings } from "../components/settings/FocusSettings.tsx";
import { ImportPlanPanel } from "../components/settings/ImportPlanPanel.tsx";
import { KarmaSettings } from "../components/settings/KarmaSettings.tsx";
import { KeymapSettings } from "../components/settings/KeymapSettings.tsx";
import { LabelManager } from "../components/settings/LabelManager.tsx";
import { LanguageSwitcher } from "../components/settings/LanguageSwitcher.tsx";
import { NativeArchiveExportPanel } from "../components/settings/NativeArchiveExportPanel.tsx";
import { NativeBrowserSettings } from "../components/settings/NativeBrowserSettings.tsx";
import { NativePushSettings } from "../components/settings/NativePushSettings.tsx";
import { NotificationSettings } from "../components/settings/NotificationSettings.tsx";
import { PersonalAccessTokensPanel } from "../components/settings/PersonalAccessTokensPanel.tsx";
import {
	SettingsNav,
	type SettingsNavItem,
} from "../components/settings/SettingsNav.tsx";
import {
	SettingsSection,
	settingsSectionDomId,
} from "../components/settings/SettingsSection.tsx";
import { TemplateManager } from "../components/settings/TemplateManager.tsx";
import { ThemeSwitcher } from "../components/settings/ThemeSwitcher.tsx";
import { TimeZoneSetting } from "../components/settings/TimeZoneSetting.tsx";
import { SyncIndicator } from "../components/shell/SyncIndicator.tsx";
import { BackButton } from "../components/ui/back-button.tsx";
import type { Locale } from "../lib/locale.ts";
import { useNativeAccount } from "../lib/native-account.tsx";
import { SecurityPanel } from "./SecurityPanel.tsx";

export function SettingsSurface({
	activeId,
	activeRole,
	isDesktop,
	persistLocale,
	onBack,
	onOpenList,
	autoFocusBack,
	initialSection,
	setupPanel,
}: {
	activeId: string | null;
	activeRole: Role | null;
	isDesktop: boolean;
	persistLocale: (locale: Locale) => Promise<boolean>;
	onBack: () => void;
	onOpenList: (id: string) => void;
	// Phones arrive from a sheet that unmounts with its trigger; without a
	// deliberate target focus would fall to the document body.
	autoFocusBack?: boolean;
	initialSection?: "account" | "appearance" | NativeSettingsSection;
	setupPanel?: ReactNode;
}) {
	const native = useNativeAccount();
	const backRef = useRef<HTMLButtonElement>(null);
	// Decided once, at opening: resizing the window must not move focus.
	const [focusBackOnOpen] = useState(autoFocusBack);
	useEffect(() => {
		if (initialSection && initialSection !== "account") {
			const sectionId = settingsSectionDomId(initialSection);
			document.getElementById(sectionId)?.scrollIntoView({ block: "start" });
			document
				.getElementById(`${sectionId}-heading`)
				?.focus({ preventScroll: true });
			return;
		}
		if (focusBackOnOpen) backRef.current?.focus();
	}, [focusBackOnOpen, initialSection]);
	// Order is the reading order: who you are, how it looks, what reaches you,
	// how the account is protected, then the everyday tools, then your data,
	// and the irreversible action alone at the end.
	const nav = useMemo(() => {
		const items: SettingsNavItem[] = [
			{ id: "account", label: m.settings_section_account() },
			{ id: "appearance", label: m.settings_section_appearance() },
			{ id: "notifications", label: m.notifications_heading() },
			{ id: "security", label: m.security_heading() },
			{ id: "access-tokens", label: m.pat_heading() },
			{ id: "calendar-feeds", label: m.calendar_feed_heading() },
		];
		if (activeId)
			items.push({ id: "lists", label: m.settings_section_lists() });
		items.push({ id: "focus", label: m.settings_section_focus() });
		// Keyboard is a desktop feature (design 2.18).
		if (isDesktop) items.push({ id: "keyboard", label: m.keymap_heading() });
		items.push(
			{ id: "data", label: m.settings_section_data() },
			{ id: "danger", label: m.settings_section_danger() },
		);
		return items;
	}, [activeId, isDesktop]);

	return (
		<div data-testid="settings-surface">
			<div className="flex items-center gap-2 border-b p-3">
				<BackButton
					ref={backRef}
					data-testid="settings-back"
					onClick={onBack}
				/>
				<h1 className="truncate text-lg font-semibold">{m.nav_settings()}</h1>
				{!isDesktop && (
					<div className="ms-auto">
						<SyncIndicator placement="header" />
					</div>
				)}
			</div>
			<div className="px-4 py-6 md:px-6 xl:grid xl:grid-cols-[11rem_minmax(0,42rem)] xl:gap-12">
				<SettingsNav items={nav} />
				<div className="min-w-0 max-w-2xl [&_[data-section]]:scroll-mt-20 xl:[&_[data-section]]:scroll-mt-4">
					<SettingsSection id="account" title={m.settings_section_account()}>
						<AccountPanel />
						{setupPanel && <div className="mt-5">{setupPanel}</div>}
					</SettingsSection>

					<SettingsSection
						id="appearance"
						title={m.settings_section_appearance()}
					>
						<div className="flex flex-col gap-5">
							<LanguageSwitcher persistLocale={persistLocale} />
							<ThemeSwitcher />
							<DisplaySettings />
							<TimeZoneSetting />
						</div>
					</SettingsSection>

					<SettingsSection id="notifications" title={m.notifications_heading()}>
						{native ? (
							<div className="flex flex-col gap-8">
								<NativePushSettings />
								<NativeBrowserSettings section="notifications" />
							</div>
						) : (
							<NotificationSettings />
						)}
					</SettingsSection>

					<SettingsSection id="security" title={m.security_heading()}>
						{native ? (
							<div className="flex flex-col gap-8">
								<EncryptedFilesPanel userId={native.profile.id} />
								<NativeBrowserSettings section="security" />
							</div>
						) : (
							<SecurityPanel />
						)}
					</SettingsSection>

					<SettingsSection id="access-tokens" title={m.pat_heading()}>
						{native ? (
							<NativeBrowserSettings section="access-tokens" />
						) : (
							<PersonalAccessTokensPanel />
						)}
					</SettingsSection>

					<SettingsSection
						id="calendar-feeds"
						title={m.calendar_feed_heading()}
					>
						{native ? (
							<NativeBrowserSettings section="calendar-feeds" />
						) : (
							<CalendarFeedsPanel />
						)}
					</SettingsSection>
					{activeId && (
						<SettingsSection id="lists" title={m.settings_section_lists()}>
							<LabelManager workspaceId={activeId} role={activeRole} />
							<TemplateManager
								workspaceId={activeId}
								role={activeRole}
								onUsed={onOpenList}
							/>
						</SettingsSection>
					)}

					<SettingsSection id="focus" title={m.settings_section_focus()}>
						<FocusSettings />
						<KarmaPanel />
						<KarmaSettings />
					</SettingsSection>

					{isDesktop && (
						<SettingsSection id="keyboard" title={m.keymap_heading()}>
							<KeymapSettings />
						</SettingsSection>
					)}

					<SettingsSection id="data" title={m.settings_section_data()}>
						{native ? (
							<NativeArchiveExportPanel />
						) : (
							<>
								<DataPortabilityPanel />
								<ImportPlanPanel />
							</>
						)}
					</SettingsSection>

					<SettingsSection
						id="danger"
						title={m.settings_section_danger()}
						tone="danger"
					>
						{native ? (
							<NativeBrowserSettings section="danger" />
						) : (
							<AccountDeletionPanel />
						)}
					</SettingsSection>
				</div>
			</div>
		</div>
	);
}
