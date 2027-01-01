// Small JSON files in the app's own storage, for reading offline and for unsent messages. All of it is removed on
// sign-out. Every failure is swallowed: the app works without it.

import { Directory, File, Paths } from 'expo-file-system';

let generation = 0;
const listeners = new Set<() => void>();

const folder = () => new Directory(Paths.document, 'offline');
const file = (name: string) => new File(folder(), `${name}.json`);

/** Grows on every clear. A write that started before a sign-out carries the old number and is dropped. */
export const storeGeneration = () => generation;

export function onStoreCleared(listener: () => void): void {
  listeners.add(listener);
}

export function readStored(name: string): unknown {
  try {
    const target = file(name);
    return target.exists ? JSON.parse(target.textSync()) : null;
  } catch {
    return null;
  }
}

export function writeStored(name: string, value: unknown, from = generation): void {
  if (from !== generation) return;
  try {
    folder().create({ intermediates: true, idempotent: true });
    const target = file(name);
    if (!target.exists) target.create();
    target.writeSync(JSON.stringify(value));
  } catch {
    // not saved
  }
}

export function removeStored(name: string): void {
  try {
    const target = file(name);
    if (target.exists) target.delete();
  } catch {
    // already gone
  }
}

export function clearStored(): void {
  generation += 1;
  try {
    const all = folder();
    if (all.exists) all.delete();
  } catch {
    // nothing to remove
  }
  listeners.forEach((listener) => listener());
}
