"use client";

import { Mic, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { useT } from "@/lib/use-i18n";
import type { CapturedFrame } from "@/lib/point-capture";
import { paintGesture, renderPicture } from "@/lib/point-draw";
import { toScreenPick, type PointSample, type ScreenPickDraft } from "@/lib/point";
import { tieWords } from "@/lib/point-voice";
import { usePointVoice } from "./usePointVoice";

/** The picture and pick to attach, and the words heard (to put in the message) when the person spoke. */
export type PointResult = { file: File; pick: ScreenPickDraft; spoken: string | null };

type Props = {
  frame: CapturedFrame;
  onDone: (result: PointResult) => void;
  onCancel: () => void;
};

/** Shows the frozen frame over the page. A click marks a spot, a drag draws a trail, and Speak records what the
 * person says while they point. "Use this" attaches the picture. */
export function PointOverlay({ frame, onDone, onCancel }: Props) {
  const t = useT();
  const voice = usePointVoice();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const samples = useRef<PointSample[]>([]);
  const drawing = useRef(false);
  const startedAt = useRef(0);
  const [marked, setMarked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const repaint = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(frame.canvas, 0, 0);
    const points = samples.current.map((s): [number, number] => [s.x, s.y]);
    if (points.length === 0) return;
    // The same classification the sent picture uses, so what is shown is what is sent.
    const what = toScreenPick({ samples: samples.current, display: frame }).what;
    paintGesture(ctx, what, points, canvas.width);
  }, [frame]);

  useEffect(() => {
    repaint();
  }, [repaint]);

  const reset = useCallback(() => {
    samples.current = [];
    drawing.current = false;
    setMarked(false);
    setFailed(false);
    repaint();
  }, [repaint]);

  const confirm = useCallback(async () => {
    if (!marked || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      // What was said, if Speak was on: the recording ends here and is written down on this computer.
      const heard = await voice.finish();
      if (heard === "failed") {
        setBusy(false);
        return;
      }
      let pick = toScreenPick({ samples: samples.current, display: frame, surface: frame.surface, label: frame.label });
      if (heard) {
        // The trail's clock starts at its first point; the recording's started when Speak was pressed.
        const said = tieWords(heard.text, heard.words, pick.path, startedAt.current - heard.recordingStartedAt);
        if (said) pick = { ...pick, said };
      }
      const points = samples.current.map((s): [number, number] => [s.x, s.y]);
      const blob = await renderPicture(frame.canvas, frame, pick.what, points);
      onDone({ file: new File([blob], "screen-pointed.jpg", { type: "image/jpeg" }), pick, spoken: heard ? heard.text : null });
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }, [busy, frame, marked, onDone, voice]);

  const cancel = useCallback(() => {
    voice.stop();
    onCancel();
  }, [onCancel, voice]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      } else if (event.key === "Enter") {
        event.preventDefault();
        void confirm();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm, cancel]);

  function position(event: React.PointerEvent<HTMLCanvasElement>): PointSample {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((event.clientY - rect.top) / rect.height) * canvas.height;
    return { x, y, t: performance.now() - startedAt.current };
  }

  function down(event: React.PointerEvent<HTMLCanvasElement>) {
    if (busy) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    startedAt.current = performance.now();
    drawing.current = true;
    samples.current = [position(event)];
    setMarked(true);
    repaint();
  }

  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    samples.current.push(position(event));
    repaint();
  }

  function up() {
    drawing.current = false;
  }

  const recording = voice.phase === "recording";
  const percent = voice.model?.installing ? Math.min(99, Math.round((voice.model.installing.done / Math.max(1, voice.model.installing.total)) * 100)) : 0;

  return (
    <div role="dialog" aria-modal="true" aria-label={t("point.title")} className="fixed inset-0 z-[90] flex flex-col items-center gap-3 bg-black/80 p-4">
      <p className="text-sm text-white">{recording ? t("point.listening") : t("point.hint")}</p>
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <canvas
          ref={canvasRef}
          width={frame.width}
          height={frame.height}
          aria-label={t("point.canvasLabel")}
          className="max-h-full max-w-full cursor-crosshair touch-none rounded-field object-contain"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        />
      </div>
      {voice.phase === "asking" ? (
        <div role="group" aria-label={t("point.voiceConsentTitle")} className="max-w-xl rounded-field bg-raised p-3 text-sm text-ink">
          <p className="font-medium">{t("point.voiceConsentTitle")}</p>
          <p className="mt-1 text-muted">
            {t("point.voiceConsentBody", { size: Math.round((voice.model?.bytes ?? 0) / 1_000_000), licence: voice.model?.licence ?? "" })}
          </p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="primary" onClick={() => void voice.accept()}>{t("point.voiceDownload")}</Button>
            <Button size="sm" variant="secondary" onClick={voice.decline}>{t("point.voiceNotNow")}</Button>
          </div>
        </div>
      ) : null}
      {voice.phase === "installing" ? <p role="status" className="text-sm text-white">{t("point.voiceDownloading", { percent })}</p> : null}
      {voice.phase === "hearing" ? <p role="status" className="text-sm text-white">{t("point.hearing")}</p> : null}
      {voice.notice ? <p role="status" className="text-sm text-white">{t(voice.notice)}</p> : null}
      {failed ? <p role="alert" className="text-sm text-white">{t("point.pictureFailed")}</p> : null}
      <div className="flex gap-2">
        <Button
          variant="secondary"
          icon={recording ? <Square size={14} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
          onClick={() => (recording ? void voice.halt() : void voice.begin())}
          disabled={busy || voice.phase === "asking" || voice.phase === "installing" || voice.phase === "hearing"}
        >
          {recording ? t("point.stopSpeaking") : t("point.speak")}
        </Button>
        <Button variant="secondary" onClick={reset} disabled={!marked || busy}>{t("point.startOver")}</Button>
        <Button variant="primary" onClick={() => void confirm()} disabled={!marked} loading={busy}>{t("point.useThis")}</Button>
      </div>
    </div>
  );
}
