// Whether Point and ask is switched on, kept on this device (class: device setting, like the sidebar's preferences).
// Off by default: it is experimental until it has been checked on a Mac and in Safari.
export const POINT_ENABLED_KEY = "od-point-and-ask";

const EVENT = "suparagent:point-prefs-changed";

type ReadStorage = Pick<Storage, "getItem"> | null;
type WriteStorage = Pick<Storage, "setItem"> | null;

const local = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

export function readPointEnabled(storage?: ReadStorage): boolean {
  try {
    return (storage === undefined ? local() : storage)?.getItem(POINT_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function savePointEnabled(enabled: boolean, storage?: WriteStorage): void {
  try {
    (storage === undefined ? local() : storage)?.setItem(POINT_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    // storage unavailable: the switch stays off
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

export function subscribePointPrefs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === POINT_ENABLED_KEY) listener();
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}
