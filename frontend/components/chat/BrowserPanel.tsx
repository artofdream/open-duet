"use client";

import { Download, FileUp, Globe, KeyRound, Loader2, LockKeyhole, Moon, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { api, browserDownloadUrl, browserViewerUrl, type BrowserProfileMode } from "@/lib/api";
import { passkeyWallAt, resolveAddressBarInput } from "@/lib/browser-address";
import {
  closeBrowserPictureInPicture,
  openBrowserPictureInPicture,
  supportsBrowserPictureInPicture,
  useBrowserPictureInPicture,
} from "@/lib/browser-pip";
import {
  EMPTY_NAV_STATE,
  browserUploadError,
  canDrive,
  historyMessage,
  keyMessage,
  mapToPage,
  navMessage,
  parseServerText,
  reloadMessage,
  retryDelayMs,
  shouldStream,
  tabActionMessage,
  textMessage,
  viewState,
  wheelMessage,
  type BrowserNavState,
  type BrowserTab,
  type DialogState,
  type DownloadItem,
  type FileChooserState,
  type FrameSize,
  type ViewEvent,
  type ViewState,
  type ViewportSetting,
} from "@/lib/browser-view";
import { cn } from "@/lib/cn";
import { BrowserMoreMenu } from "./BrowserMoreMenu";
import { BrowserToolbar } from "./BrowserToolbar";

const INPUT_SENTINEL = "\u200b";
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const WHEEL_LINE_PX = 16;

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

const MAX_DRIVE_RECONNECTS = 3;

export function BrowserPanel({
  agentId,
  agentName,
  onLiveChange,
}: {
  agentId: number;
  agentName: string;
  onLiveChange?: (live: boolean) => void;
  onAskAgent?: (prompt: string) => void;
}) {
  const [state, setState] = useState<ViewState>("starting");
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [painted, setPainted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [nav, setNav] = useState<BrowserNavState>(EMPTY_NAV_STATE);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [setting, setSetting] = useState<ViewportSetting>({ mode: "fill" });
  const [zoom, setZoom] = useState(1);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [promptText, setPromptText] = useState("");
  const [fileChooser, setFileChooser] = useState<FileChooserState | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [passkeyDismissed, setPasskeyDismissed] = useState("");

  // Typing & profiles modal states
  const [showTyping, setShowTyping] = useState(false);
  const [maskedTyping, setMaskedTyping] = useState(false);
  const [showProfiles, setShowProfiles] = useState(false);
  const [profileMode, setProfileMode] = useState<BrowserProfileMode>("persistent");
  const [profileBusy, setProfileBusy] = useState(false);
  const [shared, setShared] = useState(false);

  const pipAgentId = useBrowserPictureInPicture();
  const pipSupported = supportsBrowserPictureInPicture();

  const panelRef = useRef<HTMLDivElement>(null);
  const pageAreaRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingDialogRef = useRef<HTMLDialogElement>(null);
  const profilesDialogRef = useRef<HTMLDialogElement>(null);

  const current = useRef<ViewState>("starting");
  const lease = useRef<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const size = useRef<FrameSize>({ w: 1280, h: 800 });
  const panelCssSize = useRef<{ width: number; height: number } | null>(null);
  const generation = useRef(0);
  const attempt = useRef(0);
  const driveAttempt = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(false);
  const pausedRef = useRef(false);
  const panelShownRef = useRef(true);
  const autoStartedRef = useRef(false);
  const autoTakeRef = useRef(false);
  const pendingNavRef = useRef<string | null>(null);
  const pendingClickRef = useRef<{ x: number; y: number; button: number; buttons: number } | null>(null);
  const keySentRef = useRef(false);
  const mouseButtonsRef = useRef(0);
  const lastClickRef = useRef<{ button: number; time: number; x: number; y: number; count: number } | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const pendingWheelRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const downloadSeq = useRef(0);
  const onLiveChangeRef = useRef(onLiveChange);
  const watchingRef = useRef<() => Promise<void>>(async () => {});
  const takeRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    onLiveChangeRef.current = onLiveChange;
  }, [onLiveChange]);

  useEffect(() => {
    let active = true;
    void api.getBrowserProfile(agentId).then((info) => {
      if (active) { setProfileMode(info.mode); setShared(info.shared); }
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [agentId, showProfiles]);

  useEffect(() => {
    if (showProfiles) profilesDialogRef.current?.showModal();
    else profilesDialogRef.current?.close();
  }, [showProfiles]);

  useEffect(() => {
    if (showTyping) typingDialogRef.current?.showModal();
    else typingDialogRef.current?.close();
  }, [showTyping]);

  const dispatch = useCallback((event: ViewEvent) => {
    const next = viewState(current.current, event);
    current.current = next;
    setState(next);
    onLiveChangeRef.current?.(next === "watching" || next === "driving" || next === "taking");
  }, []);

  const sendRaw = useCallback((message: object | null) => {
    if (message && socket.current?.readyState === WebSocket.OPEN) {
      socket.current.send(JSON.stringify(message));
    }
  }, []);

  const send = useCallback((message: object | null) => {
    if (message && canDrive(current.current) && socket.current?.readyState === WebSocket.OPEN) {
      socket.current.send(JSON.stringify(message));
    }
  }, []);

  const closeSocket = () => {
    const ws = socket.current;
    socket.current = null;
    ws?.close();
  };

  const stopRetry = () => {
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
  };

  const dropLease = useCallback(() => {
    const token = lease.current;
    lease.current = null;
    if (token) void api.releaseBrowserControl(agentId, token).catch(() => {});
  }, [agentId]);

  const flushMotion = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    const move = pendingMoveRef.current;
    const wheel = pendingWheelRef.current;
    pendingMoveRef.current = null;
    pendingWheelRef.current = null;
    if (move) send({ t: "mouse", a: "move", x: move.x, y: move.y, b: "left" });
    if (wheel) send(wheelMessage({ x: wheel.x, y: wheel.y }, wheel.dx, wheel.dy));
  }, [send]);

  const scheduleFlush = useCallback(() => {
    if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushMotion);
  }, [flushMotion]);

  const open = useCallback(
    (ticket: string, version: number, driving: boolean, watchAgain: () => void) => {
      closeSocket();
      setPainted(false);
      const ws = new WebSocket(browserViewerUrl(agentId, ticket, location.href));
      ws.binaryType = "arraybuffer";
      socket.current = ws;
      let firstFrame = false;
      const timeout = setTimeout(() => {
        if (!firstFrame && version === generation.current) ws.close();
      }, 15000);

      ws.onopen = () => {
        if (version !== generation.current) return;
        if (driving && panelCssSize.current) {
          ws.send(JSON.stringify({ t: "resize", width: panelCssSize.current.width, height: panelCssSize.current.height }));
        }
      };

      ws.onmessage = (event) => {
        if (version !== generation.current) return;
        if (typeof event.data === "string") {
          const message = parseServerText(event.data);
          if (!message) return;
          if (message.kind === "size") {
            size.current = message.size;
            if (canvasRef.current) {
              canvasRef.current.width = Math.min(message.size.w, 8192);
              canvasRef.current.height = Math.min(message.size.h, 8192);
            }
          } else if (message.kind === "refused") {
            setError(message.text);
          } else if (message.kind === "nav") {
            setNav(message.nav);
          } else if (message.kind === "tabs") {
            setTabs(message.tabs);
          } else if (message.kind === "viewport") {
            setSetting(message.setting);
            setZoom(message.zoom);
          } else if (message.kind === "dialog") {
            setDialog(message.dialog);
            setPromptText(message.dialog.defaultPrompt);
          } else if (message.kind === "dialogClosed") {
            setDialog(null);
          } else if (message.kind === "fileChooser") {
            setFileChooser(message.fileChooser);
          } else if (message.kind === "download") {
            const id = ++downloadSeq.current;
            setDownloads((prev) => [...prev.slice(-2), { id, guid: message.guid, fileName: message.fileName }]);
          }
          return;
        }

        void createImageBitmap(new Blob([event.data as ArrayBuffer], { type: "image/jpeg" }))
          .then((bitmap) => {
            canvasRef.current?.getContext("2d")?.drawImage(bitmap, 0, 0, canvasRef.current.width, canvasRef.current.height);
            bitmap.close();
            if (version !== generation.current) return;
            firstFrame = true;
            setPainted(true);
            attempt.current = 0;
            driveAttempt.current = 0;
            clearTimeout(timeout);
            setError(null);
            dispatch("frame");

            if (autoTakeRef.current && current.current === "watching") {
              autoTakeRef.current = false;
              queueMicrotask(() => void takeRef.current());
            } else if (canDrive(current.current) && socket.current === ws && ws.readyState === WebSocket.OPEN) {
              if (pendingNavRef.current) {
                const targetUrl = pendingNavRef.current;
                pendingNavRef.current = null;
                const msg = navMessage(targetUrl);
                if (msg) ws.send(JSON.stringify(msg));
              }
              if (pendingClickRef.current) {
                const click = pendingClickRef.current;
                pendingClickRef.current = null;
                const btn = click.button === 1 ? "middle" : click.button === 2 ? "right" : "left";
                ws.send(JSON.stringify({ t: "mouse", a: "move", x: click.x, y: click.y, b: "none" }));
                ws.send(JSON.stringify({ t: "mouse", a: "down", x: click.x, y: click.y, b: btn, clickCount: 1, buttons: click.buttons || 1 }));
                ws.send(JSON.stringify({ t: "mouse", a: "up", x: click.x, y: click.y, b: btn, clickCount: 1, buttons: 0 }));
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            if (version === generation.current && socket.current === ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ t: "ack" }));
            }
          });
      };

      ws.onclose = () => {
        clearTimeout(timeout);
        if (version !== generation.current || !alive.current) return;
        setDialog(null);
        setFileChooser(null);
        dispatch("drop");
        if (driving) {
          // A dropped driving socket used to stay "lost" until the user clicked reconnect. Retry a few
          // times with backoff while this view still holds the lease; after that the reconnect button remains.
          if (lease.current && driveAttempt.current < MAX_DRIVE_RECONNECTS) {
            stopRetry();
            retry.current = setTimeout(() => {
              if (alive.current && current.current === "lost" && lease.current) void takeRef.current();
            }, retryDelayMs(driveAttempt.current++));
          }
          return;
        }
        stopRetry();
        retry.current = setTimeout(watchAgain, retryDelayMs(attempt.current++));
      };

      ws.onerror = () => {
        ws.close();
      };
    },
    [agentId, dispatch],
  );

  const watch = useCallback(async () => {
    stopRetry();
    const version = ++generation.current;
    const again = () => {
      if (alive.current && !canDrive(current.current) && current.current !== "taking") {
        void watchingRef.current();
      }
    };
    try {
      const result = await api.browserViewTicket(agentId);
      if (!alive.current || version !== generation.current) return;
      open(result.ticket, version, false, again);
    } catch (err) {
      if (!alive.current || version !== generation.current) return;
      const errorObj = err as { code?: string | null; status?: number; message?: string };
      const code = errorObj.code;
      const status = errorObj.status;
      const notRunning =
        status === 409 || status === 404 || code === "browser_not_running" || code === "browser_off" || code === "not_found";

      if (notRunning && code !== "browser_off" && !autoStartedRef.current) {
        autoStartedRef.current = true;
        autoTakeRef.current = true;
        try {
          await api.startBrowser(agentId);
          if (!alive.current || version !== generation.current) return;
          const started = await api.browserViewTicket(agentId);
          if (!alive.current || version !== generation.current) return;
          open(started.ticket, version, false, again);
          return;
        } catch (startErr) {
          if (!alive.current || version !== generation.current) return;
          autoTakeRef.current = false;
          setError(startErr instanceof Error ? startErr.message : "Could not start browser.");
          dispatch("notrunning");
        }
      } else if (notRunning) {
        setError(code === "browser_off" ? "Local browser is disabled on this machine." : null);
        setNav(EMPTY_NAV_STATE);
        setTabs([]);
        setPainted(false);
        dispatch("notrunning");
      } else {
        dispatch("drop");
      }
      stopRetry();
      retry.current = setTimeout(again, retryDelayMs(attempt.current++, notRunning));
    }
  }, [agentId, dispatch, open]);

  useEffect(() => {
    watchingRef.current = watch;
  }, [watch]);

  const take = useCallback(async () => {
    if (current.current === "waiting") {
      autoTakeRef.current = true;
      try {
        await api.startBrowser(agentId);
        await watch();
      } catch (err) {
        autoTakeRef.current = false;
        setError(err instanceof Error ? err.message : "Failed to wake browser.");
      }
      return;
    }

    const version = ++generation.current;
    stopRetry();
    closeSocket();
    dispatch("take");
    setError(null);
    try {
      const result = await api.takeBrowserControl(agentId, lease.current ?? undefined);
      const token = result.lease_id ?? lease.current;
      if (!alive.current || generation.current !== version) {
        if (result.lease_id) void api.releaseBrowserControl(agentId, result.lease_id).catch(() => {});
        return;
      }
      if (!result.owned || !token || !result.ticket) {
        setError("Another view currently holds control.");
        dispatch("failed");
        void watch();
        return;
      }
      lease.current = token;
      open(result.ticket, version, true, () => {});
    } catch (err) {
      if (generation.current !== version) return;
      setError(err instanceof Error ? err.message : "Could not take control.");
      dispatch("failed");
      void watch();
    }
  }, [agentId, dispatch, open, watch]);

  useEffect(() => {
    takeRef.current = take;
  }, [take]);

  const handBack = useCallback(() => {
    autoTakeRef.current = false;
    pendingNavRef.current = null;
    pendingClickRef.current = null;
    generation.current++;
    stopRetry();
    closeSocket();
    dropLease();
    setError(null);
    dispatch("release");
    void watch();
  }, [dispatch, dropLease, watch]);

  const reconnect = useCallback(() => {
    setError(null);
    autoStartedRef.current = false;
    generation.current++;
    stopRetry();
    closeSocket();
    if (canDrive(current.current) || current.current === "lost") {
      void take();
    } else {
      void watch();
    }
  }, [take, watch]);

  const restartBrowser = useCallback(async () => {
    if (!window.confirm("Restart the browser? Any unsaved work on open pages will be lost.")) return;
    setError(null);
    generation.current++;
    stopRetry();
    closeSocket();
    dropLease();
    autoTakeRef.current = true;
    dispatch("release");
    try {
      await api.restartBrowser(agentId);
      await watch();
    } catch (err) {
      autoTakeRef.current = false;
      setError(err instanceof Error ? err.message : "Could not restart browser.");
    }
  }, [agentId, dispatch, dropLease, watch]);

  // Mount & unmount lifecycle
  useEffect(() => {
    alive.current = true;
    const notifyChange = onLiveChangeRef;
    const start = setTimeout(() => void watch(), 0);
    const leave = () => {
      generation.current++;
      stopRetry();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      closeSocket();
      dropLease();
    };
    window.addEventListener("pagehide", leave);
    return () => {
      alive.current = false;
      clearTimeout(start);
      window.removeEventListener("pagehide", leave);
      leave();
      notifyChange.current?.(false);
    };
  }, [watch, dropLease]);

  // Lease heartbeat while driving
  useEffect(() => {
    if (state !== "driving") return;
    const timer = setInterval(() => {
      if (lease.current) {
        void api.browserControlHeartbeat(agentId, lease.current).catch(() => {
          setError("Control lease expired or was released.");
          handBack();
        });
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [state, agentId, handBack]);

  // Pause passive watching when hidden; never pause held control
  useEffect(() => {
    const apply = () => {
      const pageVisible = document.visibilityState !== "hidden";
      const stream = shouldStream(panelShownRef.current, pageVisible, current.current);
      if (!stream && !pausedRef.current) {
        pausedRef.current = true;
        setPaused(true);
        generation.current++;
        stopRetry();
        closeSocket();
        dispatch("drop");
      } else if (stream && pausedRef.current) {
        pausedRef.current = false;
        setPaused(false);
        if (alive.current && !canDrive(current.current) && current.current !== "taking") {
          void watchingRef.current();
        }
      }
    };
    const el = pageAreaRef.current;
    const observer =
      typeof IntersectionObserver !== "undefined" && el
        ? new IntersectionObserver((entries) => {
            panelShownRef.current = entries.some((entry) => entry.isIntersecting);
            apply();
          })
        : null;
    if (el) observer?.observe(el);
    document.addEventListener("visibilitychange", apply);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", apply);
    };
  }, [dispatch]);

  // ResizeObserver -> reports panel CSS size for dynamic fill viewport
  useEffect(() => {
    const el = pageAreaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      timer = null;
      const rect = el.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 100) return;
      const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
      const prev = panelCssSize.current;
      if (prev && prev.width === next.width && prev.height === next.height) return;
      panelCssSize.current = next;
      if (canDrive(current.current)) {
        sendRaw({ t: "resize", width: next.width, height: next.height });
      }
    };
    const observer = new ResizeObserver(() => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(measure, 150);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [sendRaw]);

  // Native Fullscreen tracking
  useEffect(() => {
    const onFullscreen = () => {
      setFullscreen(Boolean(panelRef.current) && document.fullscreenElement === panelRef.current);
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => document.removeEventListener("fullscreenchange", onFullscreen);
  }, []);

  const toggleFullscreen = () => {
    const leaving = Boolean(panelRef.current) && document.fullscreenElement === panelRef.current;
    if (leaving && maximized) setMaximized(false);
    const req = leaving ? document.exitFullscreen() : panelRef.current?.requestFullscreen();
    void req?.catch(() => setError("Fullscreen mode is not available here."));
  };

  const toggleMaximize = () => {
    if (fullscreen && document.fullscreenElement === panelRef.current) {
      void document.exitFullscreen().catch(() => {});
    }
    setMaximized((prev) => !prev);
  };

  useEffect(() => {
    if (!maximized) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (fullscreen && document.fullscreenElement === panelRef.current) {
        void document.exitFullscreen().catch(() => {});
      }
      setMaximized(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [maximized, fullscreen]);

  // Native non-passive wheel handler so page scrolls inside Chromium without scrolling container
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      if (!canDrive(current.current)) return;
      const point = mapToPage(canvas.getBoundingClientRect(), size.current, event.clientX, event.clientY, false);
      if (!point) return;
      event.preventDefault();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? size.current.h
            : 1;
      const prev = pendingWheelRef.current;
      pendingWheelRef.current = {
        x: point.x,
        y: point.y,
        dx: (prev?.dx ?? 0) + event.deltaX * unit,
        dy: (prev?.dy ?? 0) + event.deltaY * unit,
      };
      scheduleFlush();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [scheduleFlush]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const driving = canDrive(state);
  const connected = state === "watching" || state === "driving" || state === "taking";
  const passkeyWall = passkeyWallAt(nav.url);

  const handleNavigate = useCallback(
    (inputText: string) => {
      const resolved = resolveAddressBarInput(inputText);
      if (!resolved) {
        setError("Enter a website address or search query.");
        return;
      }
      setError(null);
      if (canDrive(current.current) && socket.current?.readyState === WebSocket.OPEN) {
        send(navMessage(resolved));
      } else {
        pendingNavRef.current = resolved;
        if (current.current !== "taking") {
          void take();
        }
      }
    },
    [send, take],
  );

  const countClick = (button: number, x: number, y: number, time: number) => {
    const last = lastClickRef.current;
    const count =
      last &&
      last.button === button &&
      time - last.time < MULTI_CLICK_MS &&
      Math.hypot(x - last.x, y - last.y) < MULTI_CLICK_SLOP_PX
        ? Math.min(3, last.count + 1)
        : 1;
    lastClickRef.current = { button, time, x, y, count };
    return count;
  };

  const handlePointer = (event: PointerEvent<HTMLCanvasElement>, kind: "down" | "move" | "up" | "cancel") => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const point = mapToPage(canvas.getBoundingClientRect(), size.current, event.clientX, event.clientY, kind !== "down");
    if (!point) return;

    if (!canDrive(current.current)) {
      if (kind === "down") {
        pendingClickRef.current = { x: point.x, y: point.y, button: event.button, buttons: event.buttons };
        if (current.current !== "taking") void take();
      }
      return;
    }

    const b = event.button === 1 ? "middle" : event.button === 2 ? "right" : "left";
    if (kind === "down") {
      event.preventDefault();
      inputRef.current?.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      flushMotion();
      mouseButtonsRef.current = event.buttons & 7;
      const clickCount = countClick(event.button, event.clientX, event.clientY, event.timeStamp);
      send({ t: "mouse", a: "down", x: point.x, y: point.y, b, clickCount, buttons: event.buttons & 7 });
    } else if (kind === "up" || kind === "cancel") {
      if (mouseButtonsRef.current === 0 && kind === "cancel") return;
      flushMotion();
      mouseButtonsRef.current = kind === "cancel" ? 0 : event.buttons & 7;
      const clickCount = lastClickRef.current?.count ?? 1;
      send({ t: "mouse", a: "up", x: point.x, y: point.y, b, clickCount, buttons: mouseButtonsRef.current });
    } else {
      pendingMoveRef.current = { x: point.x, y: point.y };
      scheduleFlush();
    }
  };

  const resetHiddenInput = (el: HTMLTextAreaElement) => {
    keySentRef.current = false;
    el.value = INPUT_SENTINEL;
    el.setSelectionRange(INPUT_SENTINEL.length, INPUT_SENTINEL.length);
  };

  const handleKey = (action: "down" | "up", event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!canDrive(current.current)) return;
    keySentRef.current = false;
    if (event.nativeEvent.isComposing || event.key === "Process" || event.key === "Unidentified") return;
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (action === "down") {
        event.currentTarget.blur();
        addressRef.current?.focus();
      }
      return;
    }
    const shortcut = event.ctrlKey || event.metaKey;
    if (shortcut && event.key.toLowerCase() === "v") return;
    if (event.shiftKey && event.key === "Insert") return;

    const msg = keyMessage(event, action);
    if (msg) {
      send(msg);
      keySentRef.current = action === "down" && !shortcut;
      if (!shortcut) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
  };

  const handleInput = (event: FormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (native instanceof InputEvent && native.isComposing) return;
    const el = event.currentTarget;
    const inputType = native instanceof InputEvent ? native.inputType : "";
    if (keySentRef.current) {
      keySentRef.current = false;
    } else if (inputType === "deleteContentBackward") {
      send(keyMessage({ key: "Backspace" }, "down"));
      send(keyMessage({ key: "Backspace" }, "up"));
    } else if (inputType === "deleteContentForward") {
      send(keyMessage({ key: "Delete" }, "down"));
      send(keyMessage({ key: "Delete" }, "up"));
    } else {
      const inserted = el.value.replace(/^\u200b/, "");
      if (inserted) send(textMessage(inserted));
    }
    resetHiddenInput(el);
  };

  const handleUploadFiles = async (files: File[]) => {
    const chooser = fileChooser;
    if (!chooser || files.length === 0) return;
    const validationError = browserUploadError(files);
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setFileChooser(null);
    try {
      const encoded = await Promise.all(
        files.map(async (f) => ({ name: f.name, data_base64: await fileToBase64(f) })),
      );
      const { paths } = await api.uploadBrowserFiles(agentId, encoded);
      sendRaw({ t: "fileChooserFiles", backendNodeId: chooser.backendNodeId, files: paths });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not upload selected file.");
    }
  };

  const togglePip = () => {
    if (pipAgentId === agentId) {
      closeBrowserPictureInPicture();
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      setError("Open the browser first before popping out Picture-in-Picture.");
      return;
    }
    void openBrowserPictureInPicture({ agentId, sourceCanvas: canvas }).catch(() => {
      setError("Picture-in-Picture is not available here.");
    });
  };

  const switchProfile = async (nextMode: BrowserProfileMode) => {
    setProfileBusy(true);
    setError(null);
    try {
      await api.updateBrowserProfile(agentId, { action: "switch", mode: nextMode });
      setProfileMode(nextMode);
      setShared(false);
      setShowProfiles(false);
      reconnect();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not switch browser profile.");
    } finally {
      setProfileBusy(false);
    }
  };

  const toggleShared = async (next: boolean) => {
    if (next && !window.confirm(`Let ${agentName} use every tab and signed-in site in this browser session?`)) return;
    setProfileBusy(true);
    setError(null);
    try {
      await api.updateBrowserProfile(agentId, { action: next ? "share" : "unshare" });
      setShared(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change sharing.");
    } finally {
      setProfileBusy(false);
    }
  };

  const resetProfile = async () => {
    if (!window.confirm("Clear all cookies, cache, and site data for this browser profile?")) return;
    setProfileBusy(true);
    setError(null);
    try {
      await api.updateBrowserProfile(agentId, { action: "reset" });
      setShowProfiles(false);
      reconnect();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reset browser profile.");
    } finally {
      setProfileBusy(false);
    }
  };

  return (
    <div
      ref={panelRef}
      className={cn(
        "flex flex-col overflow-hidden bg-surface text-ink",
        maximized
          ? "fixed inset-0 z-50"
          : "min-h-0 flex-1 rounded-2xl border border-line",
      )}
    >
      <BrowserToolbar
        ref={addressRef}
        agentName={agentName}
        tabs={tabs}
        nav={nav}
        driving={driving}
        state={state}
        paused={paused}
        fullscreen={fullscreen}
        maximized={maximized}
        profileTitle={
          profileMode === "guest"
            ? "Temporary guest profile (click to configure)"
            : `${agentName}'s persistent profile (click to configure)`
        }
        onTakeControl={() => void take()}
        onReleaseControl={handBack}
        onNavigate={handleNavigate}
        onHistory={(delta) => send(historyMessage(delta))}
        onReload={() => send(reloadMessage())}
        onTabAction={(action, id) => send(tabActionMessage(action, id))}
        onToggleFullscreen={toggleFullscreen}
        onToggleMaximize={toggleMaximize}
        onOpenProfiles={() => setShowProfiles(true)}
        menu={
          <BrowserMoreMenu
            ready={driving}
            setting={setting}
            zoom={zoom}
            pip={pipSupported ? { open: pipAgentId === agentId } : null}
            onViewport={(nextSetting) => sendRaw({ t: "viewport", setting: nextSetting })}
            onZoom={(factor) => sendRaw({ t: "zoom", factor })}
            onPip={togglePip}
            onType={() => {
              setMaskedTyping(false);
              setShowTyping(true);
            }}
            onSecret={() => {
              setMaskedTyping(true);
              setShowTyping(true);
            }}
            onReconnect={reconnect}
            onRestart={() => void restartBrowser()}
          />
        }
      />

      {error && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          <span>{error}</span>
          <div className="flex items-center gap-2">
            {!connected && (
              <button type="button" onClick={reconnect} className="cursor-pointer underline">
                Reconnect
              </button>
            )}
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="cursor-pointer rounded p-0.5 hover:bg-danger/20"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {passkeyWall && passkeyDismissed !== nav.url && (
        <section
          role="status"
          aria-label="Passkey sign-in tip"
          className="shrink-0 border-b border-line/60 bg-inset/60 px-3 py-2 text-xs text-muted"
        >
          <div className="flex items-start gap-2">
            <KeyRound size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-ink">Use another Google sign-in method</p>
              <p className="mt-0.5">
                Choose &ldquo;Try another way&rdquo; (password, 2FA code, or email link) when signing in to{" "}
                {passkeyWall === "google" ? "Google" : "Microsoft"}.
              </p>
            </div>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setPasskeyDismissed(nav.url)}
              className="cursor-pointer rounded p-1 hover:bg-hover hover:text-ink"
            >
              <X size={13} />
            </button>
          </div>
        </section>
      )}

      {/* Page canvas area */}
      <div ref={pageAreaRef} className="relative flex min-h-0 flex-1 flex-col bg-inset/40">
        <canvas
          ref={canvasRef}
          width={1280}
          height={800}
          aria-label={
            driving
              ? "The agent's browser. Click to interact; Shift+Escape returns to address bar."
              : "The agent's browser. Click anywhere to take control."
          }
          className="block size-full touch-none object-contain"
          style={{ cursor: driving ? "default" : "pointer" }}
          onPointerDown={(e) => handlePointer(e, "down")}
          onPointerMove={(e) => handlePointer(e, "move")}
          onPointerUp={(e) => handlePointer(e, "up")}
          onPointerCancel={(e) => handlePointer(e, "cancel")}
          onMouseDown={(e) => e.preventDefault()}
          onContextMenu={(e) => e.preventDefault()}
        />

        {/* Hidden keyboard/IME/paste relay */}
        <textarea
          ref={inputRef}
          aria-label="Browser keyboard input"
          aria-keyshortcuts="Shift+Escape"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={!driving}
          defaultValue={INPUT_SENTINEL}
          onFocus={(e) => resetHiddenInput(e.currentTarget)}
          className="sr-only left-0 top-0 text-base"
          onKeyDown={(e) => handleKey("down", e)}
          onKeyUp={(e) => handleKey("up", e)}
          onInput={handleInput}
          onCompositionEnd={(e) => {
            const text = e.data.replace(/^\u200b/, "");
            if (text) send(textMessage(text));
            resetHiddenInput(e.currentTarget);
          }}
          onCopy={(e) => e.preventDefault()}
          onCut={(e) => e.preventDefault()}
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain");
            if (text) send(textMessage(text));
          }}
        />

        {/* Connecting / Asleep / Disconnected overlay */}
        {(state === "waiting" || state === "lost" || !connected || !painted) && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-surface/95 p-6 text-center text-xs text-muted">
            {state === "waiting" ? (
              <>
                <Moon size={24} aria-hidden="true" />
                <span>The browser is asleep.</span>
                <button
                  type="button"
                  onClick={() => void take()}
                  className="cursor-pointer rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
                >
                  Wake browser
                </button>
              </>
            ) : state === "lost" ? (
              <>
                <Globe size={24} aria-hidden="true" />
                <span>Connection to the browser was lost.</span>
                <button
                  type="button"
                  onClick={reconnect}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
                >
                  <RotateCw size={12} aria-hidden="true" />
                  <span>Reconnect</span>
                </button>
              </>
            ) : (
              <>
                <Loader2 size={24} className="animate-spin text-accent" aria-hidden="true" />
                <span>{state === "taking" ? "Taking control…" : "Starting browser…"}</span>
              </>
            )}
          </div>
        )}

        {/* JS Alert / Confirm / Prompt dialog */}
        {dialog && (
          <div
            role="dialog"
            aria-label="Browser prompt dialog"
            className="absolute inset-x-3 top-3 z-20 mx-auto flex max-w-sm flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-ink shadow-xl"
          >
            <p className="break-words text-xs">{dialog.message}</p>
            {driving ? (
              <>
                {dialog.dialogType === "prompt" && (
                  <input
                    aria-label="Dialog response"
                    value={promptText}
                    onChange={(e) => setPromptText(e.target.value)}
                    className="rounded-lg border border-line bg-inset px-2.5 py-1.5 text-xs outline-none focus:border-accent"
                  />
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      sendRaw({ t: "dialog", accept: false });
                      setDialog(null);
                    }}
                    className="cursor-pointer rounded-lg px-3 py-1 text-xs text-muted hover:bg-hover"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sendRaw({
                        t: "dialog",
                        accept: true,
                        ...(dialog.dialogType === "prompt" ? { promptText } : {}),
                      });
                      setDialog(null);
                    }}
                    className="cursor-pointer rounded-lg bg-accent px-3 py-1 text-xs font-medium text-white"
                  >
                    Accept
                  </button>
                </div>
              </>
            ) : (
              <p className="text-[11px] text-muted">Take control to answer this dialog.</p>
            )}
          </div>
        )}

        {/* File upload chooser */}
        {fileChooser && driving && (
          <div
            role="dialog"
            aria-label="Choose files to upload"
            className="absolute inset-x-3 top-3 z-20 mx-auto flex max-w-sm flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-ink shadow-xl"
          >
            <p className="flex items-center gap-2 text-xs">
              <FileUp size={14} aria-hidden="true" />
              <span>{fileChooser.mode === "selectMultiple" ? "Page asks for files" : "Page asks for a file"}</span>
            </p>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              multiple={fileChooser.mode === "selectMultiple"}
              onChange={(e) => {
                const picked = [...(e.currentTarget.files ?? [])];
                e.currentTarget.value = "";
                void handleUploadFiles(picked);
              }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFileChooser(null)}
                className="cursor-pointer rounded-lg px-3 py-1 text-xs text-muted hover:bg-hover"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="cursor-pointer rounded-lg bg-accent px-3 py-1 text-xs font-medium text-white"
              >
                Choose file…
              </button>
            </div>
          </div>
        )}

        {/* Download notifications */}
        {downloads.length > 0 && (
          <div className="absolute inset-x-3 bottom-3 z-20 flex flex-col items-center gap-1.5" role="status">
            {downloads.map((dl) => (
              <div
                key={dl.id}
                className="flex max-w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-xs text-ink shadow-lg"
              >
                <Download size={13} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">Downloaded {dl.fileName}</span>
                <a
                  href={browserDownloadUrl(agentId, dl.guid, dl.fileName)}
                  download={dl.fileName}
                  className="shrink-0 rounded-md bg-accent px-2 py-0.5 text-white hover:brightness-110"
                >
                  Save
                </a>
                <button
                  type="button"
                  aria-label="Dismiss download"
                  onClick={() => setDownloads((prev) => prev.filter((item) => item.id !== dl.id))}
                  className="cursor-pointer rounded p-0.5 text-muted hover:bg-hover"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Profiles dialog */}
      <dialog
        ref={profilesDialogRef}
        onClose={() => setShowProfiles(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setShowProfiles(false);
        }}
        className="m-auto w-[min(420px,calc(100%-32px))] rounded-2xl border border-line bg-surface p-5 text-ink shadow-2xl backdrop:bg-black/40"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Browser Profiles</h2>
          <button
            type="button"
            aria-label="Close profiles"
            onClick={() => setShowProfiles(false)}
            className="cursor-pointer rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <p className="text-muted">
            Choose how cookies and sign-ins are kept for {agentName}&apos;s browser.
          </p>

          <div className="space-y-2">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line p-3 hover:bg-hover/40">
              <input
                type="radio"
                name="browser-profile-mode"
                disabled={profileBusy}
                checked={profileMode === "persistent"}
                onChange={() => void switchProfile("persistent")}
                className="mt-0.5"
              />
              <div>
                <div className="font-medium text-ink">{agentName}&apos;s own browser profile</div>
                <div className="text-[11px] text-muted">Keeps cookies, sessions, and site storage across restarts.</div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line p-3 hover:bg-hover/40">
              <input
                type="radio"
                name="browser-profile-mode"
                disabled={profileBusy}
                checked={profileMode === "guest"}
                onChange={() => void switchProfile("guest")}
                className="mt-0.5"
              />
              <div>
                <div className="font-medium text-ink">Temporary profile</div>
                <div className="text-[11px] text-muted">Starts fresh with clean cookies and no saved history.</div>
              </div>
            </label>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 border-t border-line pt-3">
            <input
              type="checkbox"
              disabled={profileBusy}
              checked={shared}
              onChange={(event) => void toggleShared(event.target.checked)}
              className="mt-0.5"
            />
            <span>
              <span className="block font-medium text-ink">Let {agentName} use this browser session</span>
              <span className="block text-[11px] text-muted">
                Gives it every tab and site you signed in to in this panel. Ends when the browser restarts or you switch profiles.
              </span>
              {error && <span role="alert" className="block text-[11px] text-danger">{error}</span>}
            </span>
          </label>

          <div className="flex items-center justify-between border-t border-line pt-3">
            <span className="text-[11px] text-muted">Need a fresh sign-in?</span>
            <button
              type="button"
              disabled={profileBusy}
              onClick={() => void resetProfile()}
              className="cursor-pointer rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
            >
              Clear profile data
            </button>
          </div>
        </div>
      </dialog>

      {/* Type text / Type secret dialog */}
      <dialog
        ref={typingDialogRef}
        onClose={() => {
          const input = typingDialogRef.current?.querySelector("input");
          if (input) input.value = "";
          setShowTyping(false);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) setShowTyping(false);
        }}
        className="m-auto w-[min(420px,calc(100%-32px))] rounded-2xl border border-line bg-surface p-5 text-ink shadow-2xl backdrop:bg-black/40"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold">
            {maskedTyping ? "Type password or secret" : "Type text into page"}
          </h2>
          <button
            type="button"
            aria-label="Close typing dialog"
            onClick={() => setShowTyping(false)}
            className="cursor-pointer rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const field = e.currentTarget.elements.namedItem("pageText") as HTMLInputElement;
            if (driving && field.value) {
              send(textMessage(field.value));
              field.value = "";
              setShowTyping(false);
            }
          }}
        >
          <input
            key={maskedTyping ? "secret" : "text"}
            name="pageText"
            type={maskedTyping ? "password" : "text"}
            aria-label={maskedTyping ? "Password or secret" : "Text to insert"}
            autoComplete={maskedTyping ? "new-password" : "off"}
            spellCheck={false}
            maxLength={2000}
            placeholder={maskedTyping ? "••••••••" : "Text to insert into focused element…"}
            className="rounded-lg border border-line bg-inset px-3 py-2 text-xs text-ink outline-none focus:border-accent"
          />
          {maskedTyping && (
            <p className="flex items-center gap-1.5 text-[11px] text-muted">
              <LockKeyhole size={12} aria-hidden="true" />
              <span>Typed directly to the focused field; never kept in state or logs.</span>
            </p>
          )}
          <button
            type="submit"
            disabled={!driving}
            className="cursor-pointer self-end rounded-lg bg-accent px-4 py-1.5 text-xs font-medium text-white disabled:opacity-40"
          >
            Insert
          </button>
        </form>
      </dialog>
    </div>
  );
}
