"use client";

import { AuthGate } from "@/components/AuthGate";
import { KnowledgeBasePanel } from "@/components/chat/KnowledgeBasePanel";

export default function KnowledgeBaseRoutePage() {
  return (
    <AuthGate>
      <div className="h-[100dvh] w-full overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-3 p-6">
          <h1 className="text-lg font-semibold">Knowledge base</h1>
          <KnowledgeBasePanel />
        </div>
      </div>
    </AuthGate>
  );
}
