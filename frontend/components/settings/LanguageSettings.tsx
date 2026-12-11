"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/use-i18n";
import { SettingsCard } from "./SettingsCard";
import { LanguageSelect } from "./LanguageSelect";

export function LanguageSettings({ children }: { children?: ReactNode }) {
  const t = useT();
  return (
    <SettingsCard
      title={t("language.title")}
      description={t("language.description")}
      action={<LanguageSelect />}
    >
      {children}
    </SettingsCard>
  );
}
