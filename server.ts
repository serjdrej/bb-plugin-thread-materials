import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { excludedMaterialNames, isServicePath, isWindowsRoot, relativeFilePath } from "./paths.js";
import { fileLimit, materialsHostRpc, materialsRpc } from "./rpc.js";

export default function plugin(bb: BbPluginApi): void {
  const host = bb.hosts.experimental_client({ contract: materialsHostRpc });
  const pendingInvalidations = new Map<string, { timer: ReturnType<typeof setTimeout>; deadline: number }>();
  const watchedThreads = new Map<string, number>();

  function clearPendingInvalidation(threadId: string): void {
    const existing = pendingInvalidations.get(threadId);
    if (!existing) return;
    clearTimeout(existing.timer);
    pendingInvalidations.delete(threadId);
  }

  function scheduleInvalidate(threadId: string, delayMs: number): void {
    const target = Date.now() + delayMs;
    const existing = pendingInvalidations.get(threadId);
    if (existing && existing.deadline <= target) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      pendingInvalidations.delete(threadId);
      bb.rpc.experimental_invalidate([`thread-files:${threadId}`]);
    }, delayMs);
    pendingInvalidations.set(threadId, { timer, deadline: target });
  }

  bb.onDispose(() => {
    for (const entry of pendingInvalidations.values()) clearTimeout(entry.timer);
    pendingInvalidations.clear();
    watchedThreads.clear();
  });

  bb.rpc.register(materialsRpc, {
    async listFiles({ threadId }, { experimental_signal: signal }) {
      const { hostId, storageRootPath: root } = await bb.sdk.threads.storageLocation({ threadId, signal });
      const windows = isWindowsRoot(root);
      try {
        const result = await bb.sdk.files.list({
          hostId, path: root, limit: fileLimit, includeHidden: false, excludeNames: excludedMaterialNames, signal,
        });
        const files = result.files.flatMap(file => {
          const path = relativeFilePath(file.path, { windows });
          return path && !isServicePath(path) ? [{ path, name: file.name }] : [];
        });
        return { files, root, truncated: result.truncated };
      } catch (error) {
        if (!(error instanceof experimental_BbHttpError && error.code === "ENOENT")) throw error;
        return { files: [], root, truncated: false };
      }
    },
    async fileMetadata({ threadId, paths }, { experimental_signal: signal }) {
      const location = await bb.sdk.threads.storageLocation({ threadId, signal });
      return host.call("statFiles", {
        root: location.storageRootPath,
        paths,
      }, { hostId: location.hostId, signal, timeoutMs: 10_000 });
    },
  });

  bb.events.on("thread.idle", ({ thread }) => {
    if (watchedThreads.has(thread.id)) {
      scheduleInvalidate(thread.id, 150);
    } else {
      bb.rpc.experimental_invalidate([`thread-files:${thread.id}`]);
    }
  });

  bb.rpc.experimental_whileWatched("listFiles", (read, signal) => {
    if (!("input" in read)) return;
    const parsed = materialsRpc.listFiles.input.safeParse(read.input);
    if (!parsed.success) return;
    const { threadId } = parsed.data;
    return new Promise<void>(resolve => {
      watchedThreads.set(threadId, (watchedThreads.get(threadId) ?? 0) + 1);
      const unsubscribe = bb.sdk.subscribe({
        event: "thread:changed",
        threadId,
        callback: event => {
          if (event.changes.includes("storage-changed")) {
            scheduleInvalidate(threadId, 100);
            return;
          }
          if (event.changes.includes("events-appended")) {
            const types = event.metadata?.eventTypes;
            if (!types || types.some(type => type === "turn/completed" || type === "item/completed")) {
              scheduleInvalidate(threadId, 400);
            }
          }
        },
      });
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unsubscribe();
        const remaining = (watchedThreads.get(threadId) ?? 1) - 1;
        if (remaining <= 0) {
          watchedThreads.delete(threadId);
          clearPendingInvalidation(threadId);
        } else {
          watchedThreads.set(threadId, remaining);
        }
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    });
  });
}
