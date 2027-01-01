// What another app shared with this one. Text and links are read as they are (a link is never opened);
// files are resolved to something readable. Nothing is sent from here.

import { File } from 'expo-file-system';
import { clearSharedPayloads, getResolvedSharedPayloadsAsync, getSharedPayloads } from 'expo-sharing';

import { attachmentProblem, MAX_ATTACHMENTS } from './attachments';

export type SharedFile = { name: string; mime: string; size: number | undefined; read: () => Promise<Uint8Array> };
export type Shared = { text: string; files: SharedFile[]; problems: string[] };

export async function readShared(): Promise<Shared> {
  const found: Shared = { text: '', files: [], problems: [] };
  let payloads: ReturnType<typeof getSharedPayloads>;
  try {
    payloads = getSharedPayloads();
  } catch {
    return found; // This build cannot receive shares (Expo Go).
  }
  const isText = (type: string | undefined) => type === undefined || type === 'text' || type === 'url';
  found.text = payloads.filter((p) => isText(p.shareType) && p.value).map((p) => p.value).join('\n');
  if (!payloads.some((p) => !isText(p.shareType))) return found;

  try {
    for (const payload of await getResolvedSharedPayloadsAsync()) {
      if (isText(payload.shareType) || !payload.contentUri) continue;
      const uri = payload.contentUri;
      const name = payload.originalName || `shared-${found.files.length + 1}`;
      const mime = payload.contentMimeType || payload.mimeType || 'application/octet-stream';
      const size = payload.contentSize ?? undefined;
      const problem = found.files.length >= MAX_ATTACHMENTS ? `${name} was left out: at most ${MAX_ATTACHMENTS} files per message.` : attachmentProblem(name, mime, size);
      if (problem) found.problems.push(problem);
      else found.files.push({ name, mime, size, read: async () => new Uint8Array(await new File(uri).arrayBuffer()) });
    }
  } catch {
    found.problems.push('The shared files could not be read.');
  }
  return found;
}

/** Forgets what was shared, once it is sent or turned down. */
export function forgetShared(): void {
  try {
    clearSharedPayloads();
  } catch {
    // nothing to forget
  }
}
