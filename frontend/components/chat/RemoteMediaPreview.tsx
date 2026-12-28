"use client";

import { useState } from "react";
import type { RemoteMediaKind } from "@/lib/markdown";

// A preview for an image or video at a web address, such as a generated picture or clip.
// It loads as soon as the message is shown, so whoever serves the address sees that request.
export function RemoteMediaPreview({ href, kind }: { href: string; kind: RemoteMediaKind }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span role="alert" className="block text-xs text-danger">
        Could not load the preview. The link may have expired.
      </span>
    );
  }
  return kind === "video" ? (
    <video src={href} controls preload="metadata" onError={() => setFailed(true)} className="my-2 block max-h-[28rem] max-w-full rounded-field bg-code" />
  ) : (
    // eslint-disable-next-line @next/next/no-img-element -- a remote address chosen at run time, shown as it is
    <img src={href} alt="Preview" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="my-2 block max-h-[28rem] max-w-full rounded-field object-contain" />
  );
}
