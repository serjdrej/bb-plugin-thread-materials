import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import {
  attachmentImages, mergeHistoryPage, messageCommands, prependOlderPage, readHeadHistory,
  storageOrigins, threadLinks, threadMessages,
  type HistoryCursor, type HistoryState, type ThreadMessage,
} from "./materials.js";
import { excludedMaterialNames, isServicePath, isWindowsRoot, relativeFilePath } from "./paths.js";
import { fileLimit, materialsHostRpc, materialsRpc, type MaterialsSnapshot } from "./rpc.js";

const INITIAL_INDEX_PAGES = 1;
const LOAD_EARLIER_DEFAULT_PAGES = 5;
const MAX_INDEX_PAGES = 50;
const MAX_CACHED_MESSAGES = 1000;
const MAX_CACHED_THREADS = 24;
const FRESH_HISTORY_MS = 1500;
const MAX_REWRITE_RETRIES = 3;

interface CachedHistory {
  messages: ThreadMessage[];
  cursor: HistoryCursor | null;
  pagesLoaded: number;
  trimmed: boolean;
  projectId: string | null;
  projectIdError: boolean;
  dirty: "clean" | "merge" | "replace";
  syncedAt: number;
}

interface StorageListing {
  files: { path: string; name: string }[];
  root: string;
  truncated: boolean;
  storageError: boolean;
}

interface ActiveOp {
  controller: AbortController;
  invalidated: "none" | "rewritten" | "deleted";
  abortOnRewrite: boolean;
}

function opStatus(op: ActiveOp): ActiveOp["invalidated"] {
  return op.invalidated;
}

type EnsureOutcome =
  | { status: "ok"; entry: CachedHistory; error: boolean }
  | { status: "rewritten" }
  | { status: "deleted" };

interface SharedEnsure {
  op: ActiveOp;
  waiters: number;
  promise: Promise<EnsureOutcome>;
}

function createAbortError(message = "Aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}

function linkSignal(parent: AbortSignal | undefined, controller: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    controller.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return () => parent.removeEventListener("abort", onAbort);
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function emptyHistory(): CachedHistory {
  return {
    messages: [],
    cursor: null,
    pagesLoaded: 0,
    trimmed: false,
    projectId: null,
    projectIdError: false,
    dirty: "replace",
    syncedAt: 0,
  };
}

function isHistoryTruncated(
  messageCount: number,
  cursor: HistoryCursor | null,
  pagesLoaded: number,
  trimmed: boolean,
): boolean {
  return trimmed || (cursor !== null && (pagesLoaded >= MAX_INDEX_PAGES || messageCount >= MAX_CACHED_MESSAGES));
}

function boundMessages(
  messages: ThreadMessage[],
  prevTrimmed: boolean,
): { messages: ThreadMessage[]; trimmed: boolean } {
  if (messages.length <= MAX_CACHED_MESSAGES) {
    return { messages, trimmed: prevTrimmed };
  }
  return { messages: messages.slice(-MAX_CACHED_MESSAGES), trimmed: true };
}

function trustedOrigins(bb: BbPluginApi): string[] {
  const candidates: (string | null | undefined)[] = [];
  try {
    candidates.push(bb.server.experimental_appUrl);
  } catch {
    // Ignore when appUrl is unavailable.
  }
  try {
    candidates.push(bb.server.loopbackBaseUrl);
  } catch {
    // loopbackBaseUrl throws before server bind.
  }
  const origins = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      origins.add(parsed.origin);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") {
        const alias = new URL(parsed.origin);
        alias.hostname = "localhost";
        origins.add(alias.origin);
      } else if (parsed.hostname === "localhost") {
        const alias = new URL(parsed.origin);
        alias.hostname = "127.0.0.1";
        origins.add(alias.origin);
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return [...origins];
}

export default function plugin(bb: BbPluginApi): void {
  const host = bb.hosts.experimental_client({ contract: materialsHostRpc });
  const pendingInvalidations = new Map<string, { timer: ReturnType<typeof setTimeout>; deadline: number }>();
  const watchedThreads = new Map<string, number>();
  const historyCache = new Map<string, CachedHistory>();
  const storageVersions = new Map<string, number>();
  const threadLocks = new Map<string, Promise<void>>();
  const activeOps = new Map<string, Set<ActiveOp>>();
  const inFlightEnsure = new Map<string, SharedEnsure>();

  function getStorageVersion(threadId: string): number {
    return storageVersions.get(threadId) ?? 0;
  }

  function bumpStorageVersion(threadId: string): void {
    storageVersions.set(threadId, getStorageVersion(threadId) + 1);
  }

  function createActiveOp(threadId: string, abortOnRewrite = true): ActiveOp {
    const op: ActiveOp = { controller: new AbortController(), invalidated: "none", abortOnRewrite };
    let set = activeOps.get(threadId);
    if (!set) {
      set = new Set();
      activeOps.set(threadId, set);
    }
    set.add(op);
    return op;
  }

  function removeActiveOp(threadId: string, op: ActiveOp): void {
    const set = activeOps.get(threadId);
    if (!set) return;
    set.delete(op);
    if (set.size === 0) activeOps.delete(threadId);
  }

  function invalidateActiveOps(threadId: string, reason: "rewritten" | "deleted"): void {
    const set = activeOps.get(threadId);
    if (set) {
      for (const op of set) {
        if (reason === "deleted") {
          op.invalidated = "deleted";
          op.controller.abort();
        } else if (op.abortOnRewrite && op.invalidated === "none") {
          op.invalidated = "rewritten";
          op.controller.abort();
        }
      }
    }
    inFlightEnsure.delete(threadId);
  }

  async function runExclusive<T>(
    threadId: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw createAbortError();
    const prev = threadLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => current);
    threadLocks.set(threadId, tail);
    void tail.finally(() => {
      if (threadLocks.get(threadId) === tail) {
        threadLocks.delete(threadId);
      }
    });
    try {
      await raceWithSignal(prev, signal);
      return await task();
    } finally {
      release();
    }
  }

  function touchCache(threadId: string, entry: CachedHistory): void {
    historyCache.delete(threadId);
    historyCache.set(threadId, entry);
    while (historyCache.size > MAX_CACHED_THREADS) {
      const oldestKey = historyCache.keys().next().value;
      if (oldestKey === undefined) break;
      historyCache.delete(oldestKey);
      if (!watchedThreads.has(oldestKey)) {
        storageVersions.delete(oldestKey);
      }
    }
  }

  function markHistoryDirty(threadId: string, mode: "merge" | "replace"): void {
    if (mode === "replace") {
      invalidateActiveOps(threadId, "rewritten");
      const entry = historyCache.get(threadId);
      if (entry) entry.dirty = "replace";
      return;
    }
    const entry = historyCache.get(threadId);
    if (entry && entry.dirty === "clean") {
      entry.dirty = "merge";
    }
  }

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
      bb.rpc.experimental_invalidate([`thread-materials:${threadId}`]);
    }, delayMs);
    pendingInvalidations.set(threadId, { timer, deadline: target });
  }

  async function readStorageListing(threadId: string, signal?: AbortSignal): Promise<StorageListing> {
    let root = "";
    try {
      const location = await bb.sdk.threads.storageLocation({ threadId, signal });
      root = location.storageRootPath;
      const windows = isWindowsRoot(root);
      const result = await bb.sdk.files.list({
        hostId: location.hostId,
        path: root,
        limit: fileLimit,
        includeHidden: false,
        excludeNames: excludedMaterialNames,
        signal,
      });
      const files = result.files.flatMap(file => {
        const path = relativeFilePath(file.path, { windows });
        return path && !isServicePath(path) ? [{ path, name: file.name }] : [];
      });
      return { files, root, truncated: result.truncated, storageError: false };
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (error instanceof experimental_BbHttpError && error.code === "ENOENT") {
        return { files: [], root, truncated: false, storageError: false };
      }
      return { files: [], root, truncated: false, storageError: true };
    }
  }

  async function readTimelinePage(
    threadId: string,
    signal: AbortSignal | undefined,
    cursor: HistoryCursor | null = null,
  ): Promise<HistoryState> {
    const page = await bb.sdk.threads.timeline({
      threadId,
      signal,
      segmentLimit: "20",
      includeNestedRows: "true",
      deferContent: "false",
      ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
    });
    return {
      messages: threadMessages(page.rows, threadId),
      cursor: page.timelinePage.olderCursor,
    };
  }

  async function readThreadProjectId(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<{ projectId: string | null; error: boolean }> {
    try {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      return { projectId: thread.projectId ?? null, error: false };
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      return { projectId: null, error: true };
    }
  }

  function effectiveHistoryMode(threadId: string, existing: CachedHistory | undefined): "clean" | "merge" | "replace" {
    if (!existing) return "replace";
    if (existing.dirty !== "clean") return existing.dirty;
    if (Date.now() - existing.syncedAt <= FRESH_HISTORY_MS) return "clean";
    // Unwatched entries may have missed history-rewritten events between subscriptions.
    return watchedThreads.has(threadId) ? "merge" : "replace";
  }

  async function executeEnsureHistoryLocked(threadId: string, op: ActiveOp): Promise<EnsureOutcome> {
    const signal = op.controller.signal;
    if (opStatus(op) === "deleted") return { status: "deleted" };
    if (opStatus(op) === "rewritten") return { status: "rewritten" };
    if (signal.aborted) throw createAbortError();

    const existing = historyCache.get(threadId);
    const mode = effectiveHistoryMode(threadId, existing);

    if (existing && mode === "clean") {
      if (existing.projectId === null && existing.projectIdError) {
        const proj = await readThreadProjectId(threadId, signal);
        if (opStatus(op) === "deleted") return { status: "deleted" };
        if (opStatus(op) === "rewritten") return { status: "rewritten" };
        if (!proj.error) {
          const updated: CachedHistory = { ...existing, projectId: proj.projectId, projectIdError: false };
          touchCache(threadId, updated);
          return { status: "ok", entry: updated, error: false };
        }
        touchCache(threadId, existing);
        return { status: "ok", entry: existing, error: true };
      }
      touchCache(threadId, existing);
      return { status: "ok", entry: existing, error: false };
    }

    try {
      if (mode === "replace") {
        const [proj, firstPage] = await Promise.all([
          readThreadProjectId(threadId, signal),
          readTimelinePage(threadId, signal, null),
        ]);
        if (opStatus(op) === "deleted") return { status: "deleted" };
        if (opStatus(op) === "rewritten") return { status: "rewritten" };
        if (signal.aborted) throw createAbortError();

        let state = firstPage;
        let pagesLoaded = 1;
        let partialError = proj.error;
        while (state.cursor && pagesLoaded < INITIAL_INDEX_PAGES && state.messages.length < MAX_CACHED_MESSAGES) {
          const cursor = state.cursor;
          try {
            const older = await readTimelinePage(threadId, signal, cursor);
            if (opStatus(op) === "deleted") return { status: "deleted" };
            if (opStatus(op) === "rewritten") return { status: "rewritten" };
            if (signal.aborted) throw createAbortError();
            state = prependOlderPage(state, older, cursor);
            pagesLoaded += 1;
          } catch (error) {
            if (opStatus(op) === "deleted") return { status: "deleted" };
            if (opStatus(op) === "rewritten") return { status: "rewritten" };
            if (isAbortError(error, signal)) throw error;
            partialError = true;
            break;
          }
        }

        const bounded = boundMessages(state.messages, false);
        const nextEntry: CachedHistory = {
          messages: bounded.messages,
          cursor: state.cursor,
          pagesLoaded,
          trimmed: bounded.trimmed,
          projectId: proj.projectId,
          projectIdError: proj.error,
          dirty: "clean",
          syncedAt: Date.now(),
        };
        touchCache(threadId, nextEntry);
        return { status: "ok", entry: nextEntry, error: partialError };
      }

      // Merge mode on existing cached history
      const prevState: HistoryState = { messages: existing!.messages, cursor: existing!.cursor };
      const needProjectId = existing!.projectId === null && existing!.projectIdError;
      const [head, proj] = await Promise.all([
        readHeadHistory(
          cursor => readTimelinePage(threadId, signal, cursor),
          prevState,
          signal,
        ),
        needProjectId
          ? readThreadProjectId(threadId, signal)
          : Promise.resolve({ projectId: existing!.projectId, error: false }),
      ]);
      if (opStatus(op) === "deleted") return { status: "deleted" };
      if (opStatus(op) === "rewritten") return { status: "rewritten" };
      if (signal.aborted) throw createAbortError();

      const merged = mergeHistoryPage(prevState, head);
      const replacedAll = merged === head;
      const bounded = boundMessages(merged.messages, replacedAll ? false : existing!.trimmed);
      const nextEntry: CachedHistory = {
        messages: bounded.messages,
        cursor: merged.cursor,
        pagesLoaded: replacedAll ? 1 : existing!.pagesLoaded,
        trimmed: bounded.trimmed,
        projectId: proj.projectId,
        projectIdError: proj.error,
        dirty: "clean",
        syncedAt: Date.now(),
      };
      touchCache(threadId, nextEntry);
      return { status: "ok", entry: nextEntry, error: proj.error };
    } catch (error) {
      if (opStatus(op) === "deleted") return { status: "deleted" };
      if (opStatus(op) === "rewritten") return { status: "rewritten" };
      if (isAbortError(error, signal)) throw error;
      if (existing) {
        return { status: "ok", entry: existing, error: true };
      }
      return { status: "ok", entry: emptyHistory(), error: true };
    }
  }

  function awaitSharedEnsure(shared: SharedEnsure, signal?: AbortSignal): Promise<EnsureOutcome> {
    if (signal?.aborted) return Promise.reject(createAbortError());
    shared.waiters += 1;
    return new Promise<EnsureOutcome>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        shared.waiters -= 1;
        if (shared.waiters <= 0) {
          shared.op.controller.abort();
        }
        reject(createAbortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        value => {
          if (settled) return;
          settled = true;
          shared.waiters -= 1;
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          shared.waiters -= 1;
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async function ensureHistory(threadId: string, signal?: AbortSignal): Promise<{ entry: CachedHistory; error: boolean }> {
    for (let attempt = 0; attempt < MAX_REWRITE_RETRIES; attempt += 1) {
      if (signal?.aborted) throw createAbortError();

      if (!threadLocks.has(threadId) && !inFlightEnsure.has(threadId)) {
        const existing = historyCache.get(threadId);
        if (existing && effectiveHistoryMode(threadId, existing) === "clean" && !existing.projectIdError) {
          touchCache(threadId, existing);
          return { entry: existing, error: false };
        }
      }

      let shared = inFlightEnsure.get(threadId);
      if (!shared || shared.op.invalidated !== "none" || shared.op.controller.signal.aborted) {
        const op = createActiveOp(threadId);
        const created: SharedEnsure = {
          op,
          waiters: 0,
          promise: runExclusive(
            threadId,
            () => executeEnsureHistoryLocked(threadId, op),
            op.controller.signal,
          ).catch(error => {
            if (op.invalidated === "deleted") return { status: "deleted" as const };
            if (op.invalidated === "rewritten") return { status: "rewritten" as const };
            throw error;
          }).finally(() => {
            removeActiveOp(threadId, op);
            if (inFlightEnsure.get(threadId) === created) {
              inFlightEnsure.delete(threadId);
            }
          }),
        };
        inFlightEnsure.set(threadId, created);
        shared = created;
      }

      const outcome = await awaitSharedEnsure(shared, signal);
      if (outcome.status === "deleted") throw createAbortError("Thread deleted");
      if (outcome.status === "rewritten") continue;
      return { entry: outcome.entry, error: outcome.error };
    }
    return { entry: emptyHistory(), error: true };
  }

  function buildSnapshot(
    threadId: string,
    storage: StorageListing,
    history: CachedHistory,
    historyError: boolean,
    originsList: readonly string[],
  ): MaterialsSnapshot {
    const paths = new Set(storage.files.map(file => file.path));
    const originsMap = storageOrigins(history.messages, paths, storage.root, threadId, originsList);
    const origins = [...originsMap.entries()].map(([path, entry]) => ({
      path,
      seq: entry.seq,
      date: entry.date,
      role: entry.role,
      seqs: entry.seqs,
    }));
    const attachments = attachmentImages(history.messages, history.projectId, threadId, paths, storage.root);
    const links = threadLinks(history.messages);
    const commands = history.messages.flatMap(messageCommands);

    const seqSet = new Set<number>();
    for (const origin of origins) {
      for (const seq of origin.seqs) seqSet.add(seq);
    }
    for (const img of attachments) {
      for (const seq of img.seqs) seqSet.add(seq);
    }
    for (const link of links) {
      for (const seq of link.seqs) seqSet.add(seq);
    }
    for (const cmd of commands) seqSet.add(cmd.seq);
    const messageSeqs = [...seqSet].sort((a, b) => a - b);
    const historyTruncated = isHistoryTruncated(
      history.messages.length,
      history.cursor,
      history.pagesLoaded,
      history.trimmed,
    );

    return {
      files: storage.files,
      root: storage.root,
      truncated: storage.truncated,
      storageError: storage.storageError,
      storageVersion: getStorageVersion(threadId),
      origins,
      attachments,
      links,
      commands,
      messageCount: history.messages.length,
      hasMore: history.cursor !== null && !historyTruncated,
      historyTruncated,
      historyError,
      messageSeqs,
    };
  }

  bb.onDispose(() => {
    for (const entry of pendingInvalidations.values()) clearTimeout(entry.timer);
    pendingInvalidations.clear();
    for (const ops of activeOps.values()) {
      for (const op of ops) {
        op.invalidated = "deleted";
        op.controller.abort();
      }
    }
    activeOps.clear();
    inFlightEnsure.clear();
    threadLocks.clear();
    watchedThreads.clear();
    historyCache.clear();
    storageVersions.clear();
  });

  bb.rpc.register(materialsRpc, {
    async listMaterials({ threadId }, { experimental_signal: signal }) {
      const originsList = trustedOrigins(bb);
      for (let attempt = 0; attempt < MAX_REWRITE_RETRIES; attempt += 1) {
        if (signal?.aborted) throw createAbortError();
        const requestOp = createActiveOp(threadId);
        const unlink = linkSignal(signal, requestOp.controller);
        try {
          const [storage, historyResult] = await Promise.all([
            readStorageListing(threadId, requestOp.controller.signal),
            ensureHistory(threadId, requestOp.controller.signal),
          ]);
          if (requestOp.invalidated === "deleted") throw createAbortError("Thread deleted");
          if (requestOp.invalidated === "rewritten") continue;
          return buildSnapshot(threadId, storage, historyResult.entry, historyResult.error, originsList);
        } catch (error) {
          if (requestOp.invalidated === "deleted") throw createAbortError("Thread deleted");
          if (requestOp.invalidated === "rewritten" && !signal?.aborted) continue;
          throw error;
        } finally {
          unlink();
          removeActiveOp(threadId, requestOp);
        }
      }
      const storage = await readStorageListing(threadId, signal);
      return buildSnapshot(threadId, storage, emptyHistory(), true, originsList);
    },

    async loadEarlier({ threadId, pages = LOAD_EARLIER_DEFAULT_PAGES }, { experimental_signal: signal }) {
      const outerOp = createActiveOp(threadId, false);
      const unlinkOuter = linkSignal(signal, outerOp.controller);
      try {
        return await runExclusive(threadId, async () => {
          if (outerOp.invalidated === "deleted") throw createAbortError("Thread deleted");
          const op = createActiveOp(threadId);
          const unlink = linkSignal(signal, op.controller);
          try {
            const ensured = await executeEnsureHistoryLocked(threadId, op);
            if (ensured.status === "deleted") throw createAbortError("Thread deleted");
            if (ensured.status === "rewritten") {
              return { loadedPages: 0, messageCount: 0, hasMore: false, historyTruncated: false };
            }
            if (ensured.error && ensured.entry.messages.length === 0 && ensured.entry.cursor === null) {
              throw new Error("Failed to load thread history");
            }
            const entry = ensured.entry;
            let state: HistoryState = { messages: entry.messages, cursor: entry.cursor };
            let pagesLoaded = entry.pagesLoaded;
            let trimmed = entry.trimmed;
            let loadedNow = 0;
            let pageError: unknown = null;

            while (
              state.cursor &&
              loadedNow < pages &&
              pagesLoaded < MAX_INDEX_PAGES &&
              !trimmed &&
              state.messages.length < MAX_CACHED_MESSAGES
            ) {
              const cursor = state.cursor;
              try {
                const older = await readTimelinePage(threadId, op.controller.signal, cursor);
                if (op.invalidated === "deleted") throw createAbortError("Thread deleted");
                if (op.invalidated === "rewritten") {
                  return { loadedPages: 0, messageCount: 0, hasMore: false, historyTruncated: false };
                }
                if (op.controller.signal.aborted) throw createAbortError();
                const next = prependOlderPage(state, older, cursor);
                pagesLoaded += 1;
                loadedNow += 1;
                const bounded = boundMessages(next.messages, trimmed);
                state = { messages: bounded.messages, cursor: next.cursor };
                trimmed = bounded.trimmed;
              } catch (error) {
                if (op.invalidated === "deleted") throw createAbortError("Thread deleted");
                if (op.invalidated === "rewritten") {
                  return { loadedPages: 0, messageCount: 0, hasMore: false, historyTruncated: false };
                }
                if (isAbortError(error, op.controller.signal)) throw error;
                pageError = error;
                break;
              }
            }

            if (loadedNow > 0 && op.invalidated === "none") {
              touchCache(threadId, {
                ...entry,
                messages: state.messages,
                cursor: state.cursor,
                pagesLoaded,
                trimmed,
                dirty: "clean",
                syncedAt: Date.now(),
              });
              bb.rpc.experimental_invalidate([`thread-materials:${threadId}`]);
            }

            if (pageError) throw pageError;

            const truncated = isHistoryTruncated(state.messages.length, state.cursor, pagesLoaded, trimmed);
            return {
              loadedPages: loadedNow,
              messageCount: state.messages.length,
              hasMore: state.cursor !== null && !truncated,
              historyTruncated: truncated,
            };
          } finally {
            unlink();
            removeActiveOp(threadId, op);
          }
        }, outerOp.controller.signal);
      } finally {
        unlinkOuter();
        removeActiveOp(threadId, outerOp);
      }
    },

    async findFileOrigin({ threadId, path }, { experimental_signal: signal }) {
      const originsList = trustedOrigins(bb);
      const outerOp = createActiveOp(threadId, false);
      const unlinkOuter = linkSignal(signal, outerOp.controller);
      try {
        const storage = await readStorageListing(threadId, outerOp.controller.signal);
        if (outerOp.invalidated === "deleted") throw createAbortError("Thread deleted");
        if (storage.storageError) return { origin: null, status: "error" as const };

        const paths = new Set(storage.files.map(file => file.path));
        if (!paths.has(path)) {
          return { origin: null, status: "not-found" as const };
        }

        return await runExclusive(threadId, async () => {
          if (outerOp.invalidated === "deleted") throw createAbortError("Thread deleted");
          const op = createActiveOp(threadId);
          const unlink = linkSignal(signal, op.controller);
          try {
            const ensured = await executeEnsureHistoryLocked(threadId, op);
            if (ensured.status === "deleted") throw createAbortError("Thread deleted");
            if (ensured.status === "rewritten") return { origin: null, status: "superseded" as const };

            const entry = ensured.entry;
            const existing = storageOrigins(entry.messages, paths, storage.root, threadId, originsList).get(path);
            if (existing) {
              return {
                origin: { seq: existing.seq, date: existing.date, role: existing.role },
                status: "found" as const,
              };
            }
            if (ensured.error && entry.messages.length === 0 && entry.cursor === null) {
              return { origin: null, status: "error" as const };
            }

            let state: HistoryState = { messages: entry.messages, cursor: entry.cursor };
            let pagesLoaded = entry.pagesLoaded;
            let trimmed = entry.trimmed;
            let loadedNow = 0;
            let found: { seq: number; date: number; role: "user" | "assistant" } | null = null;
            let hadError = false;

            while (
              state.cursor &&
              pagesLoaded < MAX_INDEX_PAGES &&
              !trimmed &&
              state.messages.length < MAX_CACHED_MESSAGES
            ) {
              const cursor = state.cursor;
              try {
                const older = await readTimelinePage(threadId, op.controller.signal, cursor);
                if (op.invalidated === "deleted") throw createAbortError("Thread deleted");
                if (op.invalidated === "rewritten") return { origin: null, status: "superseded" as const };
                if (op.controller.signal.aborted) throw createAbortError();

                const next = prependOlderPage(state, older, cursor);
                pagesLoaded += 1;
                loadedNow += 1;
                const bounded = boundMessages(next.messages, trimmed);
                state = { messages: bounded.messages, cursor: next.cursor };
                trimmed = bounded.trimmed;

                const match = storageOrigins(older.messages, paths, storage.root, threadId, originsList).get(path);
                if (match) {
                  found = { seq: match.seq, date: match.date, role: match.role };
                  break;
                }
              } catch (error) {
                if (op.invalidated === "deleted") throw createAbortError("Thread deleted");
                if (op.invalidated === "rewritten") return { origin: null, status: "superseded" as const };
                if (isAbortError(error, op.controller.signal)) throw error;
                hadError = true;
                break;
              }
            }

            if (loadedNow > 0 && op.invalidated === "none") {
              touchCache(threadId, {
                ...entry,
                messages: state.messages,
                cursor: state.cursor,
                pagesLoaded,
                trimmed,
                dirty: "clean",
                syncedAt: Date.now(),
              });
              bb.rpc.experimental_invalidate([`thread-materials:${threadId}`]);
            }

            if (found) return { origin: found, status: "found" as const };
            if (hadError) return { origin: null, status: "error" as const };
            const truncated = isHistoryTruncated(state.messages.length, state.cursor, pagesLoaded, trimmed);
            return { origin: null, status: truncated ? "limit-reached" as const : "not-found" as const };
          } finally {
            unlink();
            removeActiveOp(threadId, op);
          }
        }, outerOp.controller.signal);
      } finally {
        unlinkOuter();
        removeActiveOp(threadId, outerOp);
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
    bumpStorageVersion(thread.id);
    markHistoryDirty(thread.id, "merge");
    if (watchedThreads.has(thread.id)) {
      scheduleInvalidate(thread.id, 150);
    } else {
      bb.rpc.experimental_invalidate([`thread-materials:${thread.id}`]);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    invalidateActiveOps(thread.id, "deleted");
    historyCache.delete(thread.id);
    storageVersions.delete(thread.id);
    clearPendingInvalidation(thread.id);
  });

  bb.rpc.experimental_whileWatched("listMaterials", (read, signal) => {
    if (!("input" in read)) return;
    const parsed = materialsRpc.listMaterials.input.safeParse(read.input);
    if (!parsed.success) return;
    const { threadId } = parsed.data;
    return new Promise<void>(resolve => {
      watchedThreads.set(threadId, (watchedThreads.get(threadId) ?? 0) + 1);
      const unsubscribe = bb.sdk.subscribe({
        event: "thread:changed",
        threadId,
        callback: event => {
          const rewritten = event.changes.includes("history-rewritten") || event.changes.includes("history-compacted");
          const storageChanged = event.changes.includes("storage-changed");
          const eventsAppended = event.changes.includes("events-appended");

          if (storageChanged) {
            bumpStorageVersion(threadId);
          }
          if (rewritten) {
            markHistoryDirty(threadId, "replace");
            scheduleInvalidate(threadId, 100);
            return;
          }

          let delayMs: number | null = storageChanged ? 100 : null;
          if (eventsAppended) {
            const types = event.metadata?.eventTypes;
            if (!types || types.some(type =>
              type === "turn/completed" || type === "item/completed" || type === "client/turn/start"
            )) {
              markHistoryDirty(threadId, "merge");
              delayMs = delayMs === null ? 400 : Math.min(delayMs, 400);
            }
          }
          if (delayMs !== null) {
            scheduleInvalidate(threadId, delayMs);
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
          bumpStorageVersion(threadId);
          const cached = historyCache.get(threadId);
          if (cached) cached.dirty = "replace";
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
