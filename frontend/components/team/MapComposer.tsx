"use client";

import { ArrowUp, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { collaboration, type MapDispatchTarget } from "@/lib/collaboration";
import { cn } from "@/lib/cn";
import { parseMapMentions, type ComposerTeam } from "@/lib/map-composer";
import { isAgentLeadForMap, type TeamMapAgentLike } from "@/lib/team-map";
import { Avatar } from "@/components/ui/Avatar";

type MentionSuggestion =
  | {
      id: string;
      name: string;
      token: string;
      description: string;
      kindLabel: "Group chat";
      type: "everyone";
    }
  | {
      id: string;
      name: string;
      token: string;
      description: string;
      kindLabel: "Department";
      type: "department";
    }
  | {
      id: string;
      name: string;
      token: string;
      description?: string;
      kindLabel: "Agent";
      type: "agent";
      agent: TeamMapAgentLike;
    };

export function MapComposer({
  agents,
  teams,
  globalLeadId,
  onTaggedChange,
  onDispatched,
  onOpenThread,
}: {
  agents: readonly TeamMapAgentLike[];
  teams: readonly ComposerTeam[];
  globalLeadId: number | null;
  onTaggedChange: (agentIds: number[]) => void;
  onDispatched: (agentIds: number[]) => void;
  onOpenThread?: (threadId: number) => void;
}) {
  const [text, setText] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<{ label: string; threadId?: number } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const mentionMatch = useMemo(() => {
    const m = /(?:^|\s)@([^\s]*)$/.exec(text);
    return m ? m[1]!.toLowerCase() : null;
  }, [text]);

  const suggestions = useMemo(() => {
    if (mentionMatch === null || mentionMatch === dismissedQuery) return [];
    const items: MentionSuggestion[] = [];
    if (agents.length > 0) {
      items.push({
        id: "__everyone__",
        name: "everyone",
        token: "@everyone",
        description: `All ${agents.length} ${agents.length === 1 ? "agent" : "agents"}`,
        kindLabel: "Group chat",
        type: "everyone",
      });
    }
    for (const team of teams) {
      if (team.count <= 0) continue;
      items.push({
        id: `team:${team.key || "__general__"}`,
        name: team.name,
        token: `@${team.name}`,
        description: `${team.count} ${team.count === 1 ? "agent" : "agents"} in this department`,
        kindLabel: "Department",
        type: "department",
      });
    }
    for (const agent of agents) {
      const roleDesc = agent.title?.trim() || (isAgentLeadForMap(agent, globalLeadId) ? "Team Lead" : "");
      items.push({
        id: `agent:${agent.id}`,
        name: agent.name,
        token: `@${agent.name}`,
        description: roleDesc || undefined,
        kindLabel: "Agent",
        type: "agent",
        agent,
      });
    }
    return items.filter((item) => item.name.toLowerCase().includes(mentionMatch));
  }, [mentionMatch, dismissedQuery, teams, agents, globalLeadId]);

  const resolved = useMemo(
    () => parseMapMentions(text, agents, teams, globalLeadId),
    [text, agents, teams, globalLeadId],
  );

  const activeSuggestionIdx = suggestions.length > 0 ? highlight % suggestions.length : 0;

  useEffect(() => {
    if (suggestions.length > 0) {
      listRef.current
        ?.querySelector<HTMLElement>(`[data-mention-index="${activeSuggestionIdx}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [activeSuggestionIdx, suggestions.length]);

  const updateText = (next: string) => {
    setText(next);
    setHighlight(0);
    setDismissedQuery(null);
    setError(null);
    const target = parseMapMentions(next, agents, teams, globalLeadId);
    onTaggedChange(next.trim() ? (target?.targetAgentIds ?? []) : []);
  };

  const applySuggestion = (token: string) => {
    const replaced = text.replace(/(^|\s)@[^\s]*$/, `$1${token} `);
    updateText(replaced);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const send = async () => {
    const trimmed = text.trim();
    if (!trimmed || !resolved || sending) return;
    setSending(true);
    setError(null);
    try {
      const payload: MapDispatchTarget =
        resolved.kind === "everyone"
          ? { target_kind: "everyone" }
          : resolved.kind === "department"
            ? { target_kind: "department", target_section: resolved.section }
            : { target_kind: "agent", target_agent_id: resolved.agentId };
      const res = await collaboration.dispatchMapMessage(trimmed, payload);
      const sentIds = res.dispatched.map((d) => d.agent_id);
      onDispatched(sentIds);
      onTaggedChange([]);
      setText("");
      setLastSummary({
        label: `Sent to ${res.dispatched.map((d) => d.agent_name).join(", ")}`,
        threadId: res.dispatched[0]?.thread_id,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not dispatch message.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      data-canvas-controls
      className="pointer-events-none absolute inset-x-0 bottom-5 z-20 flex flex-col items-center px-4"
    >
      <div className="pointer-events-auto relative w-full max-w-[620px]">
        {(error || lastSummary) && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-raised/95 px-3 py-1.5 text-xs shadow-sm">
            {error ? (
              <span className="text-danger">{error}</span>
            ) : (
              <span className="text-muted">
                {lastSummary?.label}
                {lastSummary?.threadId && onOpenThread && (
                  <button
                    type="button"
                    onClick={() => onOpenThread(lastSummary.threadId!)}
                    className="ml-2 cursor-pointer font-medium text-accent hover:underline"
                  >
                    Open chat →
                  </button>
                )}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setError(null);
                setLastSummary(null);
              }}
              aria-label="Dismiss notification"
              className="rounded p-0.5 text-muted hover:bg-hover hover:text-ink"
            >
              <X size={12} />
            </button>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          className="relative flex items-end gap-2 rounded-full border border-line bg-raised/95 px-4 py-2 shadow-lg backdrop-blur-xs focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20"
        >
          {suggestions.length > 0 && (
            <div
              ref={listRef}
              role="listbox"
              aria-label="Mention targets"
              className="animate-pop-in absolute bottom-full left-0 z-30 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-2xl border border-line bg-raised py-1.5 shadow-xl sm:w-80"
            >
              {suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  data-mention-index={idx}
                  role="option"
                  aria-selected={idx === activeSuggestionIdx}
                  type="button"
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={() => applySuggestion(item.token)}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-3 px-3.5 py-2 text-start transition-colors",
                    idx === activeSuggestionIdx ? "bg-hover" : "hover:bg-hover/60",
                  )}
                >
                  <span className="shrink-0">
                    {item.type === "agent" ? (
                      <Avatar name={item.agent.name} agentId={item.agent.id} size="md" />
                    ) : (
                      <span className="flex size-8 items-center justify-center rounded-full bg-inset text-muted">
                        <Users size={15} aria-hidden="true" />
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-medium leading-tight text-ink">
                      {item.name}
                    </span>
                    {item.description ? (
                      <span className="mt-0.5 block truncate text-xs leading-tight text-muted">
                        {item.description}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-end text-xs text-muted">{item.kindLabel}</span>
                </button>
              ))}
            </div>
          )}

          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            onChange={(e) => updateText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (suggestions.length > 0) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const dir = e.key === "ArrowDown" ? 1 : -1;
                  setHighlight((prev) => (prev + dir + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const chosen = suggestions[activeSuggestionIdx];
                  if (chosen) applySuggestion(chosen.token);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissedQuery(mentionMatch);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Message your agents: tag with @Agent, @Department, or @everyone"
            aria-label="Send task from team map"
            className="max-h-32 min-h-7 flex-1 resize-none bg-transparent py-1 text-[14px] text-ink placeholder:text-muted outline-none"
          />
          <button
            type="submit"
            disabled={!text.trim() || sending}
            aria-label="Dispatch message"
            className={cn(
              "mb-0.5 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors",
              text.trim() && !sending
                ? "bg-accent text-surface hover:opacity-90"
                : "bg-inset text-muted opacity-60",
            )}
          >
            <ArrowUp size={15} />
          </button>
        </form>
      </div>
    </div>
  );
}
