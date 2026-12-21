import React, { useEffect, useState } from "react";

interface AgentItem {
  id: number;
  name: string;
  title?: string;
}

interface ThreadItem {
  id: number;
  title: string | null;
  agent_id: number | null;
}

interface ThreadEventItem {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

export function ChatScreen({ serverUrl, token }: { serverUrl: string; token: string }) {
  const [agents, setAgents] = useState<AgentItem[]>([]);
  const [threads, setThreads] = useState<ThreadItem[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<number | null>(null);
  const [events, setEvents] = useState<ThreadEventItem[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const apiBase = `${serverUrl.replace(/\/+$/, "")}/api/v1`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  useEffect(() => {
    void (async () => {
      try {
        const [aRes, tRes] = await Promise.all([
          fetch(`${apiBase}/agents`, { headers }),
          fetch(`${apiBase}/threads`, { headers }),
        ]);
        if (aRes.ok) setAgents(await aRes.json());
        if (tRes.ok) {
          const list = (await tRes.json()) as ThreadItem[];
          setThreads(list);
          if (list.length > 0 && activeThreadId === null) {
            setActiveThreadId(list[0].id);
          }
        }
      } catch {
        setError("Could not load conversations.");
      }
    })();
  }, [apiBase, token]);

  useEffect(() => {
    if (!activeThreadId) return;
    let alive = true;
    const loadEvents = async () => {
      const res = await fetch(`${apiBase}/threads/${activeThreadId}/events?limit=100`, { headers });
      if (res.ok && alive) {
        const page = await res.json();
        setEvents(page.events || []);
      }
    };
    void loadEvents();
    const timer = setInterval(() => void loadEvents(), 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeThreadId, apiBase, token]);

  const startNewChat = async (agentId: number) => {
    const res = await fetch(`${apiBase}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agent_id: agentId }),
    });
    if (res.ok) {
      const created = (await res.json()) as ThreadItem;
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.id);
    }
  };

  const sendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !activeThreadId) return;
    setDraft("");
    setError(null);
    const res = await fetch(`${apiBase}/threads/${activeThreadId}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt_text: text }),
    });
    if (!res.ok) {
      setError("Could not send message.");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", padding: 12, gap: 8 }}>
      {error && <div style={{ color: "#dc2626", fontSize: 12 }}>{error}</div>}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <select
          value={activeThreadId ?? ""}
          onChange={(e) => setActiveThreadId(Number(e.target.value) || null)}
          style={{ flex: 1, minWidth: 140 }}
        >
          {threads.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title || `Thread #${t.id}`}
            </option>
          ))}
        </select>
        {agents.length > 0 && (
          <button type="button" onClick={() => void startNewChat(agents[0].id)}>
            New chat
          </button>
        )}
      </div>

      <div style={{ flex: 1, overflowY: "auto", border: "1px solid #e5e7eb", borderRadius: 8, padding: 8 }}>
        {events.map((ev) => {
          const text =
            typeof ev.data?.text === "string"
              ? ev.data.text
              : typeof ev.data?.prompt_text === "string"
                ? ev.data.prompt_text
                : null;
          if (!text) return null;
          return (
            <div key={ev.seq} style={{ marginBottom: 8, fontSize: 13 }}>
              <strong>{ev.type === "turn.started" ? "You" : "Agent"}:</strong> {text}
            </div>
          );
        })}
      </div>

      <form onSubmit={(e) => void sendMessage(e)} style={{ display: "flex", gap: 6 }}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Message your agent..."
          style={{ flex: 1, padding: 6 }}
        />
        <button type="submit" disabled={!draft.trim() || !activeThreadId}>
          Send
        </button>
      </form>
    </div>
  );
}
