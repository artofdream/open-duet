"use client";

import type { ThreadFilter, ThreadOwnerOption, ThreadStatusFilter } from "@/lib/inbox";
import { Select } from "@/components/ui/Select";

export function ThreadFilterBar({
  owners,
  filter,
  onChange,
}: {
  owners: readonly ThreadOwnerOption[];
  filter: ThreadFilter;
  onChange: (filter: ThreadFilter) => void;
}) {
  return (
    <div className="flex items-center gap-2 border-t border-line/60 px-3 py-2">
      <Select
        aria-label="Filter threads by owner"
        value={filter.ownerKey ?? ""}
        onChange={(e) => onChange({ ...filter, ownerKey: e.target.value || undefined })}
        className="h-7 min-w-0 flex-1 rounded-field border border-line bg-surface px-2 text-xs"
      >
        <option value="">All agents</option>
        {owners.map((owner) => (
          <option key={owner.key} value={owner.key}>
            {owner.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter threads by status"
        value={filter.status ?? ""}
        onChange={(e) =>
          onChange({
            ...filter,
            status: (e.target.value || undefined) as ThreadStatusFilter | undefined,
          })
        }
        className="h-7 min-w-0 flex-1 rounded-field border border-line bg-surface px-2 text-xs"
      >
        <option value="">All statuses</option>
        <option value="working">Working</option>
        <option value="waiting">Waiting</option>
        <option value="finished">Finished</option>
      </Select>
    </div>
  );
}
