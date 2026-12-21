"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type VoiceModelStatus } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";
import { extensionFor, pickRecorderType, type HeardWord } from "@/lib/point-voice";

export type VoicePhase = "idle" | "asking" | "installing" | "recording" | "hearing";

export type Heard = { text: string; words: HeardWord[]; recordingStartedAt: number };

/** The overlay's microphone. Nothing is recorded until Speak is pressed, and the speech model is downloaded only
 * after the person agrees to it. The recording goes to this app's own backend, which hears it with the installed
 * local model; it is deleted there right after. */
export function usePointVoice() {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [model, setModel] = useState<VoiceModelStatus | null>(null);
  const [notice, setNotice] = useState<MessageKey | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startedAt = useRef(0);
  // A finished recording waiting to be written down.
  const held = useRef<{ blob: Blob; began: number } | null>(null);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);

  const release = useCallback(() => {
    if (poll.current) clearInterval(poll.current);
    poll.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    const active = recorder.current;
    recorder.current = null;
    if (active && active.state !== "inactive") {
      active.ondataavailable = null;
      active.onstop = null;
      try {
        active.stop();
      } catch {
        // Already stopped.
      }
    }
  }, []);

  // The mic and the poll end with the overlay.
  useEffect(() => release, [release]);

  const record = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setNotice("point.voiceUnavailable");
      setPhase("idle");
      return;
    }
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.current = media;
      const type = pickRecorderType((mime) => MediaRecorder.isTypeSupported(mime));
      const active = new MediaRecorder(media, type ? { mimeType: type.mime } : undefined);
      chunks.current = [];
      held.current = null;
      active.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.current.push(event.data);
      };
      recorder.current = active;
      startedAt.current = performance.now();
      active.start();
      setNotice(null);
      setPhase("recording");
    } catch {
      release();
      setNotice("point.micDenied");
      setPhase("idle");
    }
  }, [release]);

  const watchInstall = useCallback(() => {
    if (poll.current) clearInterval(poll.current);
    poll.current = setInterval(() => {
      api
        .voiceModel()
        .then((status) => {
          setModel(status);
          if (status.installed) {
            release();
            setNotice("point.voiceReady");
            setPhase("idle");
          } else if (!status.installing) {
            release();
            setNotice("point.voiceInstallFailed");
            setPhase("idle");
          }
        })
        .catch(() => {});
    }, 1000);
  }, [release]);

  /** Speak was pressed: record if the model is there, otherwise ask first. */
  const begin = useCallback(async () => {
    setNotice(null);
    try {
      const status = await api.voiceModel();
      setModel(status);
      if (status.installed) await record();
      else if (status.installing) {
        setPhase("installing");
        watchInstall();
      } else setPhase("asking");
    } catch {
      setNotice("point.voiceUnavailable");
    }
  }, [record, watchInstall]);

  /** The person agreed to the download. */
  const accept = useCallback(async () => {
    setNotice(null);
    setPhase("installing");
    try {
      setModel(await api.installVoiceModel());
      watchInstall();
    } catch {
      setNotice("point.voiceInstallFailed");
      setPhase("idle");
    }
  }, [watchInstall]);

  const decline = useCallback(() => setPhase("idle"), []);

  /** Stops listening and keeps what was recorded, to be written down by `finish`. */
  const halt = useCallback(async () => {
    const active = recorder.current;
    if (!active) return;
    const type = active.mimeType;
    const stopped = new Promise<void>((resolve) => {
      active.onstop = () => resolve();
    });
    try {
      active.stop();
    } catch {
      // Already stopped: the chunks are what there is.
    }
    await stopped;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    recorder.current = null;
    const blob = new Blob(chunks.current, { type: type || "audio/webm" });
    chunks.current = [];
    held.current = blob.size > 0 ? { blob, began: startedAt.current } : null;
    setPhase("idle");
  }, []);

  /** Has the recording written down (ending it first if it is still going). Null when nothing was recorded or said;
   * "failed" when it could not be heard. */
  const finish = useCallback(async (): Promise<Heard | null | "failed"> => {
    if (recorder.current) await halt();
    const kept = held.current;
    held.current = null;
    if (!kept) return null;
    setPhase("hearing");
    try {
      const heard = await api.dictateAudio(kept.blob, `recording.${extensionFor(kept.blob.type)}`, undefined, { wordTimestamps: true, installedOnly: true });
      setPhase("idle");
      const text = heard.text.trim();
      return text ? { text, words: heard.words ?? [], recordingStartedAt: kept.began } : null;
    } catch {
      setNotice("point.voiceFailed");
      setPhase("idle");
      return "failed";
    }
  }, [halt]);

  return { phase, model, notice, begin, accept, decline, halt, finish, stop: release };
}
