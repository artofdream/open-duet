"use client";

import { useSyncExternalStore } from "react";
import { readInterfaceMode, subscribeSidebarPrefs, type InterfaceMode } from "@/lib/sidebar-preferences";

// The Simple or Advanced interface the person chose (Simple until they switch). Simple hides tool commands and token counts.
export function useInterfaceMode(): InterfaceMode {
  return useSyncExternalStore<InterfaceMode>(subscribeSidebarPrefs, () => readInterfaceMode(), () => "simple");
}
