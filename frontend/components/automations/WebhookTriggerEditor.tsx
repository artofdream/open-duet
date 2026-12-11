"use client";

import { useState } from "react";
import type { Thread } from "@/lib/api";
import type { Room } from "@/lib/collaboration";
import { Select } from "@/components/ui/Select";

export type WebhookDraft = {
  eventTypesText: string;
  payloadFilterText: string;
  deliveryMode: "run" | "post";
  resultsThreadId: number | null;
  groupId: number | null;
  maxPending: string;
};

export function parseWebhookFilterJson(raw: string): {
  value: Record<string, string> | null;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { value: null, error: "Payload filter must be a JSON object." };
    }
    const normalized: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (val !== null && typeof val === "object") {
        return { value: null, error: `Filter value for "${key}" must be a string, number, or boolean.` };
      }
      normalized[key] = val === undefined ? "" : String(val);
    }
    return { value: normalized, error: null };
  } catch {
    return { value: null, error: "Payload filter must be valid JSON." };
  }
}

export function WebhookTriggerEditor({
  value,
  onChange,
  threads,
  rooms = [],
}: {
  value: WebhookDraft;
  onChange: (next: WebhookDraft) => void;
  threads: readonly Thread[];
  rooms?: readonly Room[];
}) {
  const [filterTouched, setFilterTouched] = useState(false);
  const filterCheck = parseWebhookFilterJson(value.payloadFilterText);

  return (
    <div className="space-y-3 rounded-field border border-line bg-inset/40 p-3">
      <div className="text-xs text-muted">
        External services can POST JSON to this automation&apos;s Bearer or GitHub HMAC (`X-Hub-Signature-256`) webhook URL. Manage &amp; test secrets in the automation details panel after saving.
      </div>

      <label className="block space-y-1 text-xs">
        <span className="font-medium text-ink">Event types (optional comma-separated)</span>
        <input
          type="text"
          value={value.eventTypesText}
          onChange={(e) => onChange({ ...value, eventTypesText: e.target.value })}
          placeholder="push, pull_request.opened (leave blank for all)"
          className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
        />
      </label>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-ink">Delivery behavior</span>
          <Select
            value={value.deliveryMode}
            onChange={(e) => onChange({ ...value, deliveryMode: e.target.value === "post" ? "post" : "run" })}
            aria-label="Webhook delivery behavior"
          >
            <option value="run">Run automation with payload</option>
            <option value="post">Post event summary directly</option>
          </Select>
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-ink">Max queued requests (1–50)</span>
          <input
            type="number"
            min={1}
            max={50}
            value={value.maxPending}
            onChange={(e) => onChange({ ...value, maxPending: e.target.value })}
            className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
          />
        </label>
      </div>

      {value.deliveryMode === "post" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-ink">Destination thread (optional)</span>
            <Select
              value={value.resultsThreadId ? String(value.resultsThreadId) : ""}
              onChange={(e) =>
                onChange({
                  ...value,
                  resultsThreadId: e.target.value ? Number(e.target.value) : null,
                  ...(e.target.value ? { groupId: null } : {}),
                })
              }
              aria-label="Destination conversation"
            >
              <option value="">Create or reuse automation thread automatically</option>
              {threads.map((thread) => (
                <option key={thread.id} value={String(thread.id)}>
                  {thread.title} (#{thread.id})
                </option>
              ))}
            </Select>
          </label>

          {rooms.length > 0 && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Or destination room</span>
              <Select
                value={value.groupId ? String(value.groupId) : ""}
                onChange={(e) =>
                  onChange({
                    ...value,
                    groupId: e.target.value ? Number(e.target.value) : null,
                    ...(e.target.value ? { resultsThreadId: null } : {}),
                  })
                }
                aria-label="Destination room"
              >
                <option value="">None (use conversation thread)</option>
                {rooms.map((room) => (
                  <option key={room.id} value={String(room.id)}>
                    {room.name} (#{room.id})
                  </option>
                ))}
              </Select>
            </label>
          )}
        </div>
      )}

      <label className="block space-y-1 text-xs">
        <span className="font-medium text-ink">JSON payload filter (optional subset match)</span>
        <textarea
          rows={3}
          value={value.payloadFilterText}
          onChange={(e) => {
            setFilterTouched(true);
            onChange({ ...value, payloadFilterText: e.target.value });
          }}
          placeholder='{"action": "opened"}'
          className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 font-mono text-xs text-ink"
        />
        {filterTouched && filterCheck.error && (
          <p className="text-xs text-danger">{filterCheck.error}</p>
        )}
      </label>
    </div>
  );
}
