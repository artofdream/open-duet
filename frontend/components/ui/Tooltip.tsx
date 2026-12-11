"use client";

import * as RadixTooltip from "@radix-ui/react-tooltip";
import type { ReactElement, ReactNode } from "react";

// Hover and keyboard-focus hint. It never opens on touch screens, so nothing may depend on it:
// anything it says must also be in the control's accessible name.
export function Tooltip({
  content,
  description,
  shortcut,
  children,
  side = "top",
  disabled = false,
}: {
  content: ReactNode;
  description?: string;
  shortcut?: string;
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
  disabled?: boolean;
}) {
  if (disabled) return children;
  const hasDetails = Boolean(description || shortcut);

  return (
    <RadixTooltip.Provider delayDuration={180} skipDelayDuration={120}>
      <RadixTooltip.Root>
        <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
        <RadixTooltip.Portal>
          <RadixTooltip.Content
            side={side}
            sideOffset={8}
            collisionPadding={8}
            className="z-50 max-w-64 animate-fade-in rounded-field border border-line/20 bg-ink px-2.5 py-1.5 text-xs text-app shadow-lg"
          >
            {hasDetails ? (
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 font-medium leading-tight">
                  <span>{content}</span>
                  {shortcut && (
                    <kbd className="rounded bg-app/15 px-1 py-0.5 font-mono text-[10px] font-medium text-app/90">
                      {shortcut}
                    </kbd>
                  )}
                </div>
                {description && (
                  <p className="text-[11px] font-normal leading-snug text-app/75">
                    {description}
                  </p>
                )}
              </div>
            ) : (
              <span className="font-medium">{content}</span>
            )}
          </RadixTooltip.Content>
        </RadixTooltip.Portal>
      </RadixTooltip.Root>
    </RadixTooltip.Provider>
  );
}
