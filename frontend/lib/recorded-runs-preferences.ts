// Whether saving and repeating recorded runs is switched on, kept on this device (class: device setting, like Point
// and ask). Off by default: it is experimental until repeating has been checked on more tasks and engines. Viewing a
// turn's steps is not affected; only "Save as recorded run" and the Recorded runs view sit behind it.
export const RECORDED_RUNS_ENABLED_KEY = "od-recorded-runs";

const EVENT = "suparagent:recorded-runs-prefs-changed";

type ReadStorage = Pick<Storage, "getItem"> | null;
type WriteStorage = Pick<Storage, "setItem"> | null;

const local = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

export function readRecordedRunsEnabled(storage?: ReadStorage): boolean {
  try {
    return (storage === undefined ? local() : storage)?.getItem(RECORDED_RUNS_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveRecordedRunsEnabled(enabled: boolean, storage?: WriteStorage): void {
  try {
    (storage === undefined ? local() : storage)?.setItem(RECORDED_RUNS_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    // storage unavailable: the switch stays off
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

export function subscribeRecordedRunsPrefs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === RECORDED_RUNS_ENABLED_KEY) listener();
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}
