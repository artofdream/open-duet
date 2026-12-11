"use client";

import { X } from "lucide-react";
import { type ReactNode } from "react";
import { useT } from "@/lib/use-i18n";
import { RightPanelShell } from "@/components/chat/RightPanelShell";

const CLOSE = "inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-field text-muted hover:bg-hover hover:text-ink touch:size-11";

// The right-hand panel for something you look at beside the conversation: usage, skills.
// Wide screens put it next to the chat; narrower ones float or slide over the chat from the right.
export function Inspector({
  title,
  subtitle,
  inline,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  // True when the screen is wide enough to show it beside the conversation.
  inline: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useT();

  const header = (
    <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[15px] font-semibold">{title}</h2>
        {subtitle ? <p className="truncate text-xs text-muted">{subtitle}</p> : null}
      </div>
      <button type="button" aria-label={t("common.close")} title={t("common.close")} onClick={onClose} className={CLOSE}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
  );

  return (
    <RightPanelShell
      inline={inline}
      ariaLabel={title}
      resizeLabel={`Resize ${title} panel`}
      onClose={onClose}
      header={header}
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
    </RightPanelShell>
  );
}
