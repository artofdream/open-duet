"use client";

import { AlertTriangle, Check } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { Routine } from "@/lib/api";
import {
  AUTOMATION_FIX_LABEL,
  automationHumanStatus,
  type AutomationHumanStatus,
} from "@/lib/automations";
import { cn } from "@/lib/cn";

export function StatusMark({
  status,
  className,
}: {
  status: AutomationHumanStatus;
  className?: string;
}) {
  if (status.state === "needs-you") {
    return (
      <AlertTriangle
        size={14}
        aria-hidden="true"
        className={cn("shrink-0 text-warning", className)}
      />
    );
  }
  if (status.state === "done") {
    return (
      <Check
        size={14}
        aria-hidden="true"
        className={cn("shrink-0 text-muted", className)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        status.state === "working" ? "bg-success" : "bg-muted",
        className
      )}
    />
  );
}

export function FixButton({
  routine,
  status: statusProp,
  busy = false,
  onAnswer,
  onOpenSettings,
  onReconnectApps,
  onEdit,
  onRunNow,
  className,
}: {
  routine: Routine;
  status?: AutomationHumanStatus;
  busy?: boolean;
  onAnswer?: (threadId: number) => void;
  onOpenSettings?: (section?: string) => void;
  onReconnectApps?: () => void;
  onEdit: () => void;
  onRunNow: () => void;
  className?: string;
}) {
  const status = statusProp ?? automationHumanStatus(routine);
  if (status.state !== "needs-you" || !status.fix) return null;

  const label = AUTOMATION_FIX_LABEL[status.fix];
  const waitingThreadId = routine.latest_run?.thread_id ?? null;

  const handleClick = () => {
    switch (status.fix) {
      case "answer":
        if (waitingThreadId && onAnswer) onAnswer(waitingThreadId);
        else onEdit();
        break;
      case "sign-in":
        onOpenSettings?.("engines");
        break;
      case "usage":
        onOpenSettings?.("usage");
        break;
      case "reconnect":
        onReconnectApps?.();
        break;
      case "run":
        onRunNow();
        break;
      case "edit":
      default:
        onEdit();
        break;
    }
  };

  return (
    <Button
      size="sm"
      variant="secondary"
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        handleClick();
      }}
      className={cn(
        "border-warning/40 bg-warning/15 text-warning hover:bg-warning/25",
        className
      )}
    >
      {label}
    </Button>
  );
}
