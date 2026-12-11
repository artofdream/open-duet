import { useSyncExternalStore } from "react";

interface WebKitVideo {
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
}

interface ActivePictureInPicture {
  readonly agentId: number;
  readonly stop: () => void;
}

let active: ActivePictureInPicture | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function supportsBrowserPictureInPicture(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof HTMLCanvasElement.prototype.captureStream !== "function") return false;
  const video = HTMLVideoElement.prototype as HTMLVideoElement & WebKitVideo;
  return (
    (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") ||
    typeof video.webkitSetPresentationMode === "function"
  );
}

export function useBrowserPictureInPicture(): number | null {
  return useSyncExternalStore(
    subscribe,
    () => active?.agentId ?? null,
    () => null,
  );
}

export function closeBrowserPictureInPicture(): void {
  const current = active;
  active = null;
  current?.stop();
  emit();
}

export async function openBrowserPictureInPicture(input: {
  readonly agentId: number;
  readonly sourceCanvas: HTMLCanvasElement;
}): Promise<void> {
  closeBrowserPictureInPicture();
  const stream = input.sourceCanvas.captureStream(10);
  const video = document.createElement("video") as HTMLVideoElement & WebKitVideo;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  video.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.append(video);

  let stopped = false;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    video.removeEventListener("leavepictureinpicture", onLeave);
    video.removeEventListener("webkitpresentationmodechanged", onWebKitChange);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
    video.remove();
  };

  const onLeave = () => {
    if (active === current) closeBrowserPictureInPicture();
  };
  const onWebKitChange = () => {
    if (video.webkitPresentationMode !== "picture-in-picture" && active === current) {
      closeBrowserPictureInPicture();
    }
  };

  const current: ActivePictureInPicture = {
    agentId: input.agentId,
    stop: () => {
      cleanup();
      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(() => undefined);
      } else if (video.webkitPresentationMode === "picture-in-picture") {
        video.webkitSetPresentationMode?.("inline");
      }
    },
  };

  active = current;
  emit();

  try {
    await video.play();
    video.addEventListener("leavepictureinpicture", onLeave);
    video.addEventListener("webkitpresentationmodechanged", onWebKitChange);
    if (typeof video.requestPictureInPicture === "function") {
      await video.requestPictureInPicture();
    } else if (typeof video.webkitSetPresentationMode === "function") {
      video.webkitSetPresentationMode("picture-in-picture");
    } else {
      throw new Error("Picture-in-Picture is not supported.");
    }
  } catch (err) {
    if (active === current) {
      active = null;
      emit();
    }
    cleanup();
    throw err;
  }
}
