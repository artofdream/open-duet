"use client";

import { useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { LoadingState } from "./PanelState";

// A video in the conversation's workspace, played from an object URL: the raw endpoint needs the app's own
// headers, so a plain <video src> cannot reach it. `autoLoad` fetches at once (the Files panel); otherwise a
// button loads it, so a message that names a large file does not download it just by being on screen.
export function WorkspaceVideo({ threadId, path, autoLoad = false }: { threadId: number; path: string; autoLoad?: boolean }) {
  const [wanted, setWanted] = useState(autoLoad);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    let made: string | null = null;
    api
      .workspaceMediaUrl(threadId, path)
      .then((value) => {
        if (!alive) {
          URL.revokeObjectURL(value);
          return;
        }
        made = value;
        setUrl(value);
      })
      .catch((err) => alive && setError(err instanceof ApiError ? err.message || "Could not load this video." : "Could not load this video."));
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [wanted, threadId, path]);

  if (error) {
    return (
      <span role="alert" className="block text-xs text-danger">
        {error}{" "}
        <button type="button" onClick={() => { setError(null); setWanted(false); }} className="cursor-pointer underline">
          Try again
        </button>
      </span>
    );
  }
  if (url) return <video src={url} controls preload="metadata" className="my-2 block max-h-[28rem] max-w-full rounded-field bg-code" />;
  if (wanted) return <span className="block py-2"><LoadingState rows={1} /></span>;
  return (
    <button
      type="button"
      onClick={() => setWanted(true)}
      className="my-1 block cursor-pointer rounded-field border border-line px-2 py-1 text-xs hover:bg-hover"
    >
      ▶ Play video
    </button>
  );
}
