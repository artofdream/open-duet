"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { TeamMapComputerSnapshot } from "@/lib/collaboration";

const SCREEN_POLL_MS = 3_000;

/**
 * Polls live screenshots for running desktop sandboxes while "Show screens" is enabled on the Team Map.
 * Cleans up revoked object URLs automatically to prevent memory leaks.
 */
export function useMapScreens(
  enabled: boolean,
  computers: readonly TeamMapComputerSnapshot[],
): Record<number, string> {
  const [frames, setFrames] = useState<Record<number, string>>({});
  const framesRef = useRef<Record<number, string>>({});
  const retiredRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  const runningKey = computers
    .filter((c) => c.kind === "desktop" && c.state === "running")
    .map((c) => `${c.agent_id}:${c.id}`)
    .join(",");

  useEffect(() => {
    mountedRef.current = true;
    const retired = retiredRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of Object.values(framesRef.current)) URL.revokeObjectURL(url);
      for (const url of retired) URL.revokeObjectURL(url);
      framesRef.current = {};
      retired.clear();
    };
  }, []);

  useEffect(() => {
    if (!enabled || !runningKey) return;
    let stopped = false;
    let inFlight = false;

    const pairs = runningKey.split(",").map((entry) => {
      const [agentIdStr, compIdStr] = entry.split(":");
      return { agentId: Number(agentIdStr), computerId: Number(compIdStr) };
    });

    const poll = async () => {
      if (stopped || inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        await Promise.all(
          pairs.map(async ({ agentId, computerId }) => {
            try {
              const url = await api.computerScreenshot(computerId);
              if (stopped || !mountedRef.current) {
                URL.revokeObjectURL(url);
                return;
              }
              const previous = framesRef.current[agentId];
              framesRef.current = { ...framesRef.current, [agentId]: url };
              setFrames(framesRef.current);
              if (previous && previous !== url) {
                retiredRef.current.add(previous);
                window.setTimeout(() => {
                  URL.revokeObjectURL(previous);
                  retiredRef.current.delete(previous);
                }, 1_500);
              }
            } catch {
              // Screenshot unavailable right now; keep last frame or fallback icon.
            }
          }),
        );
      } finally {
        inFlight = false;
      }
    };

    void poll();
    const timer = window.setInterval(poll, SCREEN_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [enabled, runningKey]);

  return enabled ? frames : {};
}
