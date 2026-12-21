"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";
import { api, type VoiceModelStatus } from "@/lib/api";
import { formatBytes } from "@/lib/everyday";
import { readPointEnabled, savePointEnabled, subscribePointPrefs } from "@/lib/point-preferences";
import { Applies } from "./Applies";
import { SavedConfirmation, useSavedConfirmation } from "./SavedConfirmation";
import { SettingsCard } from "./SettingsCard";

/** Point and ask: the device switch for the Point button, and the speech model it listens with. */
export function PointAndAskSettings() {
  const confirmation = useSavedConfirmation();
  const enabled = useSyncExternalStore(subscribePointPrefs, () => readPointEnabled(), () => false);
  const [model, setModel] = useState<VoiceModelStatus | null>(null);
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.voiceModel().then((status) => live && setModel(status)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  async function remove() {
    setRemoving(true);
    setProblem(null);
    try {
      setModel(await api.removeVoiceModel());
    } catch {
      setProblem("The speech model could not be removed. Try again when its download has finished.");
    } finally {
      setRemoving(false);
    }
  }

  return (
    <>
      <SettingsCard
        title="Point and ask (experimental)"
        description="Share a screen, window or tab, click or drag on it to show what you mean, and say what you want. The picture, with your mark drawn on it, is attached to your message. You choose what to share each time, and sharing stops as soon as the picture is taken."
      >
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => {
              savePointEnabled(event.target.checked);
              confirmation.showSaved("point-and-ask");
            }}
          />
          Show the Point button in the message box on this device
        </label>
        <div className="flex items-center gap-3">
          <Applies when="now" />
          <SavedConfirmation visible={confirmation.saved.has("point-and-ask")} />
        </div>
        <p className="mt-3 text-xs text-muted">
          The picture and your words go to the computer where this app runs, like any attachment. If that is a server, they go to that server.
        </p>
        <div className="mt-3 border-t border-line pt-3">
          <p className="text-sm font-medium text-ink">Speech model</p>
          {model === null ? (
            <p className="mt-1 text-xs text-muted">Speech to text is not available right now.</p>
          ) : model.installed ? (
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted">Installed ({formatBytes(model.bytes)}, {model.licence} licence). It runs on the computer where this app runs.</p>
              <Button size="sm" variant="secondary" onClick={() => void remove()} loading={removing}>Remove</Button>
            </div>
          ) : (
            <p className="mt-1 text-xs text-muted">
              Not installed. The first time you press Speak you are asked before anything is downloaded ({formatBytes(model.bytes)}, {model.licence} licence).
            </p>
          )}
          {problem ? <p role="alert" className="mt-1 text-xs text-danger">{problem}</p> : null}
        </div>
      </SettingsCard>
    </>
  );
}
