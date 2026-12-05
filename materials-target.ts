import { useSyncExternalStore } from "react";

export type MaterialsView = "files" | "images" | "links" | "commands";

export interface MaterialsTargetRequest {
  id: number;
  view?: MaterialsView;
  messageSeq?: number | null;
}

let nextRequestId = 1;
const targets = new Map<string, MaterialsTargetRequest>();
const openedFiles = new Map<string, ReadonlySet<string>>();
const emptyOpenedSet: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function requestMaterialsTarget(
  threadId: string,
  target: { view?: MaterialsView; messageSeq?: number | null },
): void {
  targets.set(threadId, { id: nextRequestId++, ...target });
  notify();
}

export function consumeMaterialsTarget(threadId: string, id: number): void {
  if (targets.get(threadId)?.id !== id) return;
  targets.delete(threadId);
  notify();
}

export function recordMaterialsOpenedFile(threadId: string, path: string): void {
  const prev = openedFiles.get(threadId);
  if (prev?.has(path)) return;
  const next = new Set(prev ?? []);
  next.add(path);
  openedFiles.set(threadId, next);
  notify();
}

export function pruneMaterialsOpenedFiles(
  threadId: string,
  keep: (path: string) => boolean,
): void {
  const prev = openedFiles.get(threadId);
  if (!prev || prev.size === 0) return;
  let changed = false;
  const next = new Set<string>();
  for (const path of prev) {
    if (keep(path)) next.add(path);
    else changed = true;
  }
  if (!changed) return;
  if (next.size === 0) openedFiles.delete(threadId);
  else openedFiles.set(threadId, next);
  notify();
}

export function clearAllMaterialsTargets(): void {
  if (targets.size === 0 && openedFiles.size === 0) return;
  targets.clear();
  openedFiles.clear();
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMaterialsTarget(threadId: string): MaterialsTargetRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => targets.get(threadId) ?? null,
    () => null,
  );
}

export function useMaterialsOpenedFiles(threadId: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => openedFiles.get(threadId) ?? emptyOpenedSet,
    () => emptyOpenedSet,
  );
}
