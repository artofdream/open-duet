"use client";

import { Hand, Loader2, Maximize2, Minimize2, RefreshCw, Send } from "lucide-react";
import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { api, desktopViewerUrl, type Computer } from "@/lib/api";
import { DesktopRfb, DESKTOP_KEYS } from "@/lib/desktop-rfb";
import { takeover } from "@/lib/takeover";
import { DesktopPicture } from "./DesktopPicture";

export function LiveDesktop({
  computer,
  agentName,
  extraActions,
}: {
  computer: Computer;
  agentName?: string;
  extraActions?: ReactNode;
}) {
  const computerId = computer.id;
  const [state, dispatch] = useReducer(takeover, "watching");
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [expanded, setExpanded] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const lease = useRef<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const client = useRef<DesktopRfb | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const active = state !== "watching" && state !== "taking";
  const label = agentName ? `Screen of ${agentName}` : "Computer desktop";

  const release = useCallback(() => {
    generation.current++;
    const token = lease.current;
    lease.current = null;
    socket.current?.close();
    socket.current = null;
    client.current = null;
    if (token) void api.releaseComputerControl(computerId, token).catch(() => {});
    dispatch("release");
    setExpanded(false);
    opener.current?.focus();
  }, [computerId]);

  useEffect(() => {
    mounted.current = true;
    window.addEventListener("pagehide", release);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [release]);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (lease.current) {
        void api.computerControlHeartbeat(computerId, lease.current).catch(() => {
          setError("Control was handed back or this view lost its lease.");
          release();
        });
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [active, computerId, release]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !(event.target instanceof HTMLCanvasElement)) {
        event.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded]);

  const connect = (ticket: string, version: number) => {
    socket.current?.close();
    const ws = new WebSocket(desktopViewerUrl(computerId, ticket, location.href), "binary");
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    let firstFrame = false;
    let refresh: ReturnType<typeof setTimeout>;
    const timeout = setTimeout(() => {
      if (!firstFrame && version === generation.current) {
        setError("The desktop could not be shown. Try again.");
        release();
      }
    }, 15000);
    const rfb = new DesktopRfb({
      send: (bytes) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(bytes as Uint8Array<ArrayBuffer>);
      },
      ready: (width, height) => {
        if (canvas.current) {
          canvas.current.width = width;
          canvas.current.height = height;
        }
      },
      rectangle: (x, y, width, height, rgba) => {
        canvas.current
          ?.getContext("2d")
          ?.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height), x, y);
      },
      frame: () => {
        firstFrame = true;
        clearTimeout(timeout);
        if (version === generation.current) dispatch("frame");
        refresh = setTimeout(() => rfb.request(), 100);
      },
    });
    client.current = rfb;
    ws.onmessage = (event) => {
      if (version !== generation.current) return;
      try {
        rfb.push(new Uint8Array(event.data));
      } catch (err) {
        setError(err instanceof Error ? err.message : "The desktop stream failed.");
        release();
      }
    };
    ws.onclose = () => {
      clearTimeout(timeout);
      clearTimeout(refresh);
      if (version === generation.current && lease.current) {
        dispatch("disconnect");
        setError("Connection lost. Reconnect within 20 seconds to keep control.");
      }
    };
    ws.onerror = () => {
      ws.close();
    };
  };

  const take = async (openFullscreen = false) => {
    const version = ++generation.current;
    dispatch("take");
    setError(null);
    try {
      const result = await api.takeComputerControl(computerId, lease.current ?? undefined);
      const token = result.lease_id ?? lease.current;
      if (!mounted.current || generation.current !== version) {
        if (result.lease_id) void api.releaseComputerControl(computerId, result.lease_id).catch(() => {});
        return;
      }
      if (!result.owned || !token || !result.ticket) {
        setError("Another view has control. Ask it to hand control back.");
        dispatch("failed");
        return;
      }
      lease.current = token;
      dispatch("taken");
      if (openFullscreen) setExpanded(true);
      connect(result.ticket, version);
    } catch (err) {
      if (generation.current === version) {
        setError(err instanceof Error ? err.message : "Could not take control.");
        release();
      }
    }
  };

  const pointer = (event: React.PointerEvent<HTMLCanvasElement>, buttons = event.buttons) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const mask = (buttons & 1 ? 1 : 0) | (buttons & 4 ? 2 : 0) | (buttons & 2 ? 4 : 0);
    client.current?.pointer(
      ((event.clientX - rect.left) * event.currentTarget.width) / rect.width,
      ((event.clientY - rect.top) * event.currentTarget.height) / rect.height,
      mask,
    );
  };

  if (!active) {
    return (
      <div className="space-y-2">
        <DesktopPicture
          computer={computer}
          agentName={agentName}
          opening={state === "taking"}
          onTakeControl={(openFs) => void take(Boolean(openFs))}
          extraActions={extraActions}
        />
        {error && <p role="status" className="text-xs text-warning">{error}</p>}
      </div>
    );
  }

  const statusPill = (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white">
      <span
        className={`size-1.5 rounded-full ${
          state === "live" ? "bg-success" : state === "lost" ? "bg-warning" : "bg-accent"
        }`}
        aria-hidden="true"
      />
      {state === "live" ? "You have control" : state === "lost" ? "Connection lost" : "Connecting…"}
    </span>
  );

  const quickTypeForm = (
    <form
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text) return;
        client.current?.text(text);
        setText("");
      }}
    >
      <input
        aria-label="Text to type on the desktop"
        placeholder="Send text to desktop…"
        maxLength={2000}
        className="min-w-0 flex-1 rounded-lg border border-line bg-inset px-2.5 py-1.5 text-xs text-ink outline-none focus:border-focus"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <button
        type="submit"
        disabled={!text || state !== "live"}
        title="Type text"
        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-raised px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
      >
        <Send size={12} aria-hidden="true" />
        Type
      </button>
      {["Escape", "Tab", "Enter"].map((key) => (
        <button
          type="button"
          key={key}
          disabled={state !== "live"}
          className="cursor-pointer rounded-lg border border-line bg-raised px-2 py-1.5 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-50"
          onClick={() => {
            client.current?.key(DESKTOP_KEYS[key], true);
            client.current?.key(DESKTOP_KEYS[key], false);
          }}
        >
          {key}
        </button>
      ))}
    </form>
  );

  return (
    <section
      className={expanded ? "fixed inset-0 z-[65] flex flex-col bg-app" : "space-y-2.5"}
    >
      {expanded && (
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2.5">
          <span className="min-w-0 truncate text-sm font-medium text-ink">{label}</span>
          {statusPill}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {state === "lost" && (
              <button
                type="button"
                onClick={() => void take(true)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
              >
                <RefreshCw size={13} aria-hidden="true" />
                Reconnect
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
            >
              <Minimize2 size={13} aria-hidden="true" />
              Exit full screen
            </button>
            <button
              type="button"
              onClick={release}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:brightness-110"
            >
              <Hand size={13} aria-hidden="true" />
              Hand back
            </button>
          </div>
        </header>
      )}

      <div
        className={
          expanded
            ? "relative min-h-0 flex-1 overflow-hidden bg-black p-2"
            : "relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-line bg-black"
        }
      >
        <canvas
          ref={canvas}
          tabIndex={0}
          role="application"
          aria-label="Computer desktop. Click to focus; Hand control back returns control to the agent."
          className="h-full w-full touch-none bg-black object-contain outline-none focus-visible:ring-2 focus-visible:ring-focus"
          onPointerDown={(event) => {
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            pointer(event);
          }}
          onPointerMove={(event) => pointer(event)}
          onPointerUp={(event) => pointer(event, 0)}
          onPointerCancel={(event) => pointer(event, 0)}
          onContextMenu={(event) => event.preventDefault()}
          onWheel={(event) => {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            const x = ((event.clientX - rect.left) * event.currentTarget.width) / rect.width;
            const y = ((event.clientY - rect.top) * event.currentTarget.height) / rect.height;
            client.current?.pointer(x, y, event.deltaY < 0 ? 8 : 16);
            client.current?.pointer(x, y, 0);
          }}
          onKeyDown={(event) => {
            const key = DESKTOP_KEYS[event.key] ?? (event.key.length === 1 ? event.key.codePointAt(0) : undefined);
            if (key) {
              event.preventDefault();
              client.current?.key(key, true);
            }
          }}
          onKeyUp={(event) => {
            const key = DESKTOP_KEYS[event.key] ?? (event.key.length === 1 ? event.key.codePointAt(0) : undefined);
            if (key) {
              event.preventDefault();
              client.current?.key(key, false);
            }
          }}
        />
        {state === "connecting" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-black/55 text-xs text-white">
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            <span>Connecting to desktop…</span>
          </div>
        )}
      </div>

      {!expanded ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {statusPill}
            <button
              type="button"
              onClick={release}
              className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg hover:brightness-110"
            >
              <Hand size={13} aria-hidden="true" />
              Hand back
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-raised px-3 py-2 text-xs font-medium text-ink hover:bg-hover"
            >
              <Maximize2 size={13} aria-hidden="true" />
              Full screen
            </button>
            {state === "lost" && (
              <button
                type="button"
                onClick={() => void take(false)}
                className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-2 text-xs font-medium text-ink hover:bg-hover"
              >
                <RefreshCw size={13} aria-hidden="true" />
                Reconnect
              </button>
            )}
            {extraActions}
          </div>
          {quickTypeForm}
        </>
      ) : (
        <div className="shrink-0 border-t border-line bg-surface px-4 py-2">{quickTypeForm}</div>
      )}

      {error && <p role="status" className="text-xs text-warning">{error}</p>}
    </section>
  );
}
