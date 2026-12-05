import { useSyncExternalStore } from "react";

export type MaterialsView = "files" | "images" | "links" | "commands";

export interface MaterialsTargetRequest {
  id: number;
  view?: MaterialsView;
  messageSeq?: number | null;
}

let nextRequestId = 1;
const targets = new Map<string, MaterialsTargetRequest>();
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

export function clearAllMaterialsTargets(): void {
  if (targets.size === 0) return;
  targets.clear();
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
