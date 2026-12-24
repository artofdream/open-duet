"use client";

import { useSyncExternalStore } from "react";
import { readRecordedRunsEnabled, saveRecordedRunsEnabled, subscribeRecordedRunsPrefs } from "@/lib/recorded-runs-preferences";
import { Applies } from "./Applies";
import { SavedConfirmation, useSavedConfirmation } from "./SavedConfirmation";
import { SettingsCard } from "./SettingsCard";

/** Recorded runs: the device switch for saving a turn's steps and repeating them later. */
export function RecordedRunsSettings() {
  const confirmation = useSavedConfirmation();
  const enabled = useSyncExternalStore(subscribeRecordedRunsPrefs, () => readRecordedRunsEnabled(), () => false);
  return (
    <SettingsCard
      title="Recorded runs (experimental)"
      description="Save the steps an agent took in one answer, then ask the agent to repeat them later with new values. A repeat is the agent following the saved steps, so it can still differ from the recording; every action still asks for your approval, and afterwards the run is checked against the recording."
    >
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            saveRecordedRunsEnabled(event.target.checked);
            confirmation.showSaved("recorded-runs");
          }}
        />
        Show Save as recorded run and Recorded runs in the Steps tab on this device
      </label>
      <div className="flex items-center gap-3">
        <Applies when="now" />
        <SavedConfirmation visible={confirmation.saved.has("recorded-runs")} />
      </div>
      <p className="mt-3 text-xs text-muted">
        Turning this off only hides the buttons. Recorded runs you already saved stay where they are, and a turn&apos;s steps are always visible in the Steps tab.
      </p>
    </SettingsCard>
  );
}
