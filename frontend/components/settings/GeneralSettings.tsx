"use client";

import Link from "next/link";
import { AppUpdates } from "@/components/AppUpdates";
import { SettingsCard } from "./SettingsCard";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { LanguageSettings } from "./LanguageSettings";
import { Applies } from "./Applies";
import { SavedConfirmation, useSavedConfirmation } from "./SavedConfirmation";
import { PointAndAskSettings } from "./PointAndAskSettings";
import { RecordedRunsSettings } from "./RecordedRunsSettings";
import { useT } from "@/lib/use-i18n";

export function GeneralSettings() {
  const t = useT();
  const confirmation = useSavedConfirmation();
  return <div className="space-y-6">
    <div id="setting-general-appearance" data-setting-id="setting-general-appearance" data-setting-container tabIndex={-1}>
      <SettingsCard title={t("appSettings.general.appearance")} description={t("appSettings.general.appearanceHelp")} action={<ThemeToggle onChange={() => confirmation.showSaved("theme")} />}>
        <div className="flex items-center gap-3"><Applies when="now" /><SavedConfirmation visible={confirmation.saved.has("theme")} /></div>
      </SettingsCard>
    </div>
    <div id="setting-general-language" data-setting-id="setting-general-language" data-setting-container tabIndex={-1}>
      <div onChange={() => confirmation.showSaved("language")}>
        <LanguageSettings>
          <div className="flex items-center gap-3"><Applies when="now" /><SavedConfirmation visible={confirmation.saved.has("language")} /></div>
        </LanguageSettings>
      </div>
    </div>
    <div id="setting-general-updates" data-setting-id="setting-general-updates" data-setting-container tabIndex={-1}>
      <AppUpdates />
    </div>
    <div id="setting-general-setup" data-setting-id="setting-general-setup" data-setting-container tabIndex={-1}>
      <SettingsCard title={t("appSettings.general.gettingStarted")} description={t("appSettings.general.gettingStartedHelp")} action={<Link className="shrink-0 text-sm font-medium text-accent hover:underline" href="/onboarding/">{t("appSettings.general.openSetup")}</Link>} />
    </div>
    <div id="setting-general-point-and-ask" data-setting-id="setting-general-point-and-ask" data-setting-container tabIndex={-1}>
      <PointAndAskSettings />
    </div>
    <div id="setting-general-recorded-runs" data-setting-id="setting-general-recorded-runs" data-setting-container tabIndex={-1}>
      <RecordedRunsSettings />
    </div>
    <SettingsCard title={t("appSettings.general.agentSettings")} description={t("appSettings.general.agentSettingsHelp")}>
      <ul className="divide-y divide-line">
        <li className="py-2.5 first:pt-0">
          <Link className="text-sm font-medium text-accent hover:underline" href="/chat/?panel=agent&section=permissions">{t("appSettings.general.agentsApprovals")}</Link>
          <p className="mt-1 text-xs text-muted">{t("appSettings.general.agentsApprovalsHelp")}</p>
        </li>
        <li className="py-2.5">
          <Link className="text-sm font-medium text-accent hover:underline" href="/chat/?panel=agent&section=skills">{t("appSettings.general.skills")}</Link>
          <p className="mt-1 text-xs text-muted">{t("appSettings.general.skillsHelp")}</p>
        </li>
        <li className="py-2.5">
          <Link className="text-sm font-medium text-accent hover:underline" href="/chat/?panel=agent&section=memory">{t("appSettings.general.memory")}</Link>
          <p className="mt-1 text-xs text-muted">{t("appSettings.general.memoryHelp")}</p>
        </li>
        <li className="py-2.5">
          <Link className="text-sm font-medium text-accent hover:underline" href="/chat/?view=routines">{t("appSettings.general.routines")}</Link>
        </li>
        <li id="setting-general-apps" data-setting-id="setting-general-apps" className="flex flex-wrap items-center justify-between gap-2 py-2.5 last:pb-0">
          <span className="text-sm font-medium text-ink">{t("appSettings.general.connectedApps")}</span>
          <Link className="text-sm font-medium text-accent hover:underline" href="/apps/">{t("appSettings.general.openApps")}</Link>
        </li>
      </ul>
    </SettingsCard>
  </div>;
}
