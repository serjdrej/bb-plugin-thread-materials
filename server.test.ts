import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import type { MaterialsSnapshot } from "./rpc.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));

function makeRow(seq: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    kind: "conversation",
    id: `msg_${seq}`,
    threadId: "thr_1",
    turnId: `turn_${seq}`,
    role: "assistant",
    initiator: "agent",
    messageSeq: seq,
    text,
    createdAt: seq * 1000,
    attachments: null,
    mentions: [],
    ...extra,
  };
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findOrigin(snapshot: MaterialsSnapshot, path: string) {
  return snapshot.origins.find(entry => entry.path === path);
}

describe("server plugin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes public SDK-only import scan", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^@radix-ui\/react-(?:context-menu|dialog|dropdown-menu|popover|select)$/,
        /^@testing-library\/react$/,
        /^react$/,
        /^remark-(?:gfm|parse)$/,
        /^sonner$/,
        /^unified$/,
        /^vitest$/,
      ],
    });
    expect(report.violations).toEqual([]);
    expect(report.privateDependencies).toEqual([]);
  });

  it("indexes files, prototype-safe origins, repeated seqs, trusted BB origins, and degrades cleanly on partial source failures", async () => {
    const root = "/Users/dev/.bb/thread-storage/thr_1";
    const listMock = vi.fn()
      .mockResolvedValueOnce({
        files: [
          { path: "a:b.md", name: "a:b.md" },
          { path: "npm-cache/foo.json", name: "foo.json" },
          { path: "notes/summary.md", name: "summary.md" },
          { path: "constructor", name: "constructor" },
          { path: "__proto__", name: "__proto__" },
          { path: "pub.txt", name: "pub.txt" },
          { path: "evil.txt", name: "evil.txt" },
        ],
        truncated: false,
      })
      .mockRejectedValueOnce(new experimental_BbHttpError({
        status: 404,
        code: "ENOENT",
        message: "Not found",
        body: null,
      }))
      .mockRejectedValueOnce(new Error("host offline"))
      .mockResolvedValueOnce({
        files: [{ path: "notes/summary.md", name: "summary.md" }],
        truncated: false,
      });

    const timelineMock = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          makeRow(1, "See [Docs](https://getbb.app/docs) and `__proto__`", {
            role: "user",
            initiator: "user",
            attachments: {
              localFilePaths: [`${root}/notes/summary.md`],
              localImagePaths: ["/Users/dev/Desktop/shot.png"],
              localFileDetails: [],
              imageUrls: [],
            },
          }),
          makeRow(2, [
            "Run:",
            "```bash",
            "npm test",
            "```",
            "Also https://getbb.app/docs",
            "Trusted: https://bb.example/api/v1/threads/thr_1/thread-storage/files/pub.txt",
            "Untrusted: https://evil.example/api/v1/threads/thr_1/thread-storage/files/evil.txt",
          ].join("\n")),
          {
            kind: "work",
            workKind: "command",
            id: "work_cmd_1",
            threadId: "thr_1",
            turnId: "turn_2",
            createdAt: 2100,
            command: "vitest run",
            status: "completed",
            exitCode: 0,
            description: "Run unit tests",
          },
        ],
        timelinePage: { olderCursor: null },
      })
      .mockRejectedValueOnce(new Error("timeline unavailable"));

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      appUrl: "https://bb.example",
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: root }),
          timeline: timelineMock,
        },
        files: { list: listMock },
      },
    });
    try {
      await plugin(bb);
      const first = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;

      expect(first.files.map(f => f.path)).toEqual([
        "a:b.md",
        "notes/summary.md",
        "constructor",
        "__proto__",
        "pub.txt",
        "evil.txt",
      ]);
      expect(findOrigin(first, "notes/summary.md")?.seq).toBe(1);
      expect(findOrigin(first, "__proto__")?.seq).toBe(1);
      expect(findOrigin(first, "constructor")).toBeUndefined();
      // Trusted BB appUrl matches; external origin URL is rejected.
      expect(findOrigin(first, "pub.txt")?.seq).toBe(2);
      expect(findOrigin(first, "evil.txt")).toBeUndefined();
      expect(first.attachments).toHaveLength(1);
      expect(first.links).toEqual([
        expect.objectContaining({ url: "https://getbb.app/docs", title: "Docs", count: 2, seq: 2, seqs: [1, 2] }),
        expect.objectContaining({ url: "https://bb.example/api/v1/threads/thr_1/thread-storage/files/pub.txt", seq: 2, seqs: [2] }),
        expect.objectContaining({ url: "https://evil.example/api/v1/threads/thr_1/thread-storage/files/evil.txt", seq: 2, seqs: [2] }),
      ]);
      expect(first.commands).toHaveLength(2);
      expect(first.commands[0]).toMatchObject({ code: "npm test", shell: "posix", source: "suggested" });
      expect(first.commands[1]).toMatchObject({
        code: "vitest run",
        shell: "posix",
        source: "executed",
        status: "completed",
        exitCode: 0,
        description: "Run unit tests",
      });
      expect(first.messageSeqs).toEqual([1, 2]);
      expect(first.storageError).toBe(false);
      expect(first.historyError).toBe(false);
      expect(first.hasMore).toBe(false);
      expect(first.historyTruncated).toBe(false);

      // ENOENT storage is not an error and keeps cached history materials.
      const missingStorage = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(missingStorage.files).toEqual([]);
      expect(missingStorage.storageError).toBe(false);
      expect(missingStorage.links).toHaveLength(3);
      expect(timelineMock).toHaveBeenCalledTimes(1);

      // Host offline sets storageError: true while STILL returning cached history links & commands.
      const offlineStorage = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(offlineStorage.files).toEqual([]);
      expect(offlineStorage.storageError).toBe(true);
      expect(offlineStorage.historyError).toBe(false);
      expect(offlineStorage.commands).toHaveLength(2);

      // Timeline error on a fresh thread degrades gracefully with historyError: true and files intact.
      const partial = await harness.behavior.callRpc("listMaterials", { threadId: "thr_2" }) as MaterialsSnapshot;
      expect(partial.files).toEqual([{ path: "notes/summary.md", name: "summary.md" }]);
      expect(partial.storageError).toBe(false);
      expect(partial.historyError).toBe(true);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("reads 1 page on cold start, coalesces concurrent cold reads, and serializes concurrent findFileOrigin + loadEarlier without rollback", async () => {
    const root = "/Users/dev/.bb/thread-storage/thr_1";
    const c5Entered = deferred<void>();
    const c5Release = deferred<{ rows: unknown[]; timelinePage: { olderCursor: { anchorId: string; anchorSeq: number } | null } }>();
    const timelineCalls: (string | null)[] = [];

    const pages = new Map<string | null, { rows: unknown[]; cursor: { anchorId: string; anchorSeq: number } | null }>([
      [null, { rows: [makeRow(60, "page 1")], cursor: { anchorId: "c5", anchorSeq: 50 } }],
      ["c5", { rows: [makeRow(50, "page 2")], cursor: { anchorId: "c4", anchorSeq: 40 } }],
      ["c4", { rows: [makeRow(40, "Found old-file.md and https://older.example")], cursor: { anchorId: "c3", anchorSeq: 30 } }],
      ["c3", { rows: [makeRow(30, "page 4")], cursor: null }],
    ]);

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: root }),
          timeline: async ({ beforeAnchorId }: { beforeAnchorId?: string }) => {
            const key = beforeAnchorId ?? null;
            timelineCalls.push(key);
            if (key === "c5") {
              c5Entered.resolve();
              return c5Release.promise;
            }
            const hit = pages.get(key)!;
            return { rows: hit.rows, timelinePage: { olderCursor: hit.cursor } };
          },
        },
        files: {
          list: async () => ({
            files: [{ path: "old-file.md", name: "old-file.md" }],
            truncated: false,
          }),
        },
      },
    });
    try {
      await plugin(bb);

      // Two concurrent cold listMaterials calls share ONE timeline call and index 1 page initially.
      const [initialA, initialB] = await Promise.all([
        harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as Promise<MaterialsSnapshot>,
        harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as Promise<MaterialsSnapshot>,
      ]);
      expect(initialA.messageCount).toBe(1);
      expect(initialB.messageCount).toBe(1);
      expect(initialA.hasMore).toBe(true);
      expect(timelineCalls).toEqual([null]);

      // Start findFileOrigin (will scan c5 -> c4 and find old-file.md) concurrently with loadEarlier(1).
      const findPromise = harness.behavior.callRpc("findFileOrigin", {
        threadId: "thr_1",
        path: "old-file.md",
      }) as Promise<{ origin: { seq: number } | null; status: string }>;

      // Wait until findFileOrigin is actually inside reading c5, then launch concurrent loadEarlier.
      await c5Entered.promise;
      const loadPromise = harness.behavior.callRpc("loadEarlier", {
        threadId: "thr_1",
        pages: 1,
      }) as Promise<{ loadedPages: number; messageCount: number; hasMore: boolean }>;

      // Release c5 -> findFileOrigin reads c4, finds seq 40, then loadEarlier resumes from c3 (never re-reads c5 or rolls back!).
      c5Release.resolve({ rows: [makeRow(50, "page 2")], timelinePage: { olderCursor: { anchorId: "c4", anchorSeq: 40 } } });

      const [found, loaded] = await Promise.all([findPromise, loadPromise]);
      expect(found).toEqual({ origin: expect.objectContaining({ seq: 40 }), status: "found" });
      expect(loaded.loadedPages).toBe(1);
      expect(loaded.messageCount).toBe(4);
      expect(loaded.hasMore).toBe(false);
      // Each page read exactly once in strict cursor order!
      expect(timelineCalls).toEqual([null, "c5", "c4", "c3"]);

      const after = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(after.messageCount).toBe(4);
      expect(after.hasMore).toBe(false);
      expect(findOrigin(after, "old-file.md")?.seq).toBe(40);
      expect(after.links[0]?.url).toBe("https://older.example/");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("retries replace on in-flight history-rewritten, discards stale loadEarlier, and blocks cache resurrection on in-flight thread.deleted", async () => {
    let subscribedCallback: ((event: { changes: string[] }) => void) | null = null;
    const olderEntered = deferred<void>();
    const olderGate = deferred<unknown>();
    const replaceEntered = deferred<void>();
    const replaceGate = deferred<unknown>();
    const deleteEntered = deferred<void>();
    const deleteGate = deferred<unknown>();
    let headCall = 0;
    let thr2Call = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_1" }),
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: "/tmp/storage" }),
          timeline: async ({ threadId, beforeAnchorId }: { threadId: string; beforeAnchorId?: string }) => {
            if (threadId === "thr_2") {
              thr2Call += 1;
              if (thr2Call === 1) {
                deleteEntered.resolve();
                return deleteGate.promise;
              }
              return { rows: [makeRow(1, "https://after-delete.example", { threadId: "thr_2" })], timelinePage: { olderCursor: null } };
            }
            if (beforeAnchorId === "c2") {
              olderEntered.resolve();
              return olderGate.promise;
            }
            headCall += 1;
            if (headCall === 1) {
              return { rows: [makeRow(60, "head1")], timelinePage: { olderCursor: { anchorId: "c2", anchorSeq: 50 } } };
            }
            if (headCall === 2) {
              // Second head read (replace after rewrite #1) pauses so rewrite #2 arrives mid-flight!
              replaceEntered.resolve();
              return replaceGate.promise;
            }
            return { rows: [makeRow(1, "https://rewritten-v2.example")], timelinePage: { olderCursor: null } };
          },
        },
        files: { list: async () => ({ files: [], truncated: false }) },
        subscribe: ((args: { callback: (event: unknown) => void }) => {
          subscribedCallback = args.callback as typeof subscribedCallback;
          return () => {};
        }) as never,
      },
    });
    try {
      await plugin(bb);
      const unwatch = harness.behavior.experimental_watchRpc("listMaterials", { input: { threadId: "thr_1" } });
      const initial = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(initial.hasMore).toBe(true);

      // 1. Confirmed in-flight loadEarlier on c2 is discarded when history-rewritten arrives.
      const loadPromise = harness.behavior.callRpc("loadEarlier", { threadId: "thr_1", pages: 1 }) as Promise<{ loadedPages: number }>;
      await olderEntered.promise;
      subscribedCallback!({ changes: ["history-rewritten"] });
      olderGate.resolve({ rows: [makeRow(50, "https://stale-older.example")], timelinePage: { olderCursor: null } });
      const loadResult = await loadPromise;
      expect(loadResult.loadedPages).toBe(0);

      // 2. Confirmed in-flight replace (listMaterials) retries and NEVER returns stale pre-rewrite data!
      const freshPromise = harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as Promise<MaterialsSnapshot>;
      await replaceEntered.promise;
      subscribedCallback!({ changes: ["history-rewritten"] });
      replaceGate.resolve({ rows: [makeRow(1, "https://stale-replace.example")], timelinePage: { olderCursor: null } });
      const fresh = await freshPromise;
      expect(fresh.historyError).toBe(false);
      expect(fresh.links.map(l => l.url)).toEqual(["https://rewritten-v2.example/"]);

      // 3. Confirmed in-flight thread.deleted cancels active request and NEVER resurrects cache!
      const delPromise = harness.behavior.callRpc("listMaterials", { threadId: "thr_2" });
      await deleteEntered.promise;
      await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_2" }) });
      deleteGate.resolve({ rows: [makeRow(99, "https://zombie.example", { threadId: "thr_2" })], timelinePage: { olderCursor: null } });
      await expect(delPromise).rejects.toThrow();

      // Next read for thr_2 hits timeline again (cache was not populated by zombie response).
      const afterDelete = await harness.behavior.callRpc("listMaterials", { threadId: "thr_2" }) as MaterialsSnapshot;
      expect(thr2Call).toBe(2);
      expect(afterDelete.links.map(l => l.url)).toEqual(["https://after-delete.example/"]);
      unwatch();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("handles combined storage-changed + events-appended, unwatched gap replace, and retries failed projectId lookups", async () => {
    vi.useFakeTimers();
    let subscribedCallback: ((event: {
      changes: string[];
      metadata?: { eventTypes?: string[] };
    }) => void) | null = null;
    const unsubscribeSpy = vi.fn();

    let version = 1;
    let projectGetCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        threads: {
          get: async () => {
            projectGetCalls += 1;
            if (projectGetCalls === 1) throw new Error("transient threads.get error");
            return makeThreadResponse({ id: "thr_1", projectId: "proj_1" });
          },
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: "/tmp/storage" }),
          timeline: async () => ({
            rows: version === 1
              ? [makeRow(1, "https://v1.example", {
                  role: "user",
                  initiator: "user",
                  attachments: {
                    localFilePaths: [],
                    localImagePaths: ["rel/pic.png"],
                    localFileDetails: [],
                    imageUrls: [],
                  },
                })]
              : version === 2
                ? [
                    makeRow(1, "https://v1.example", {
                      role: "user",
                      initiator: "user",
                      attachments: {
                        localFilePaths: [],
                        localImagePaths: ["rel/pic.png"],
                        localFileDetails: [],
                        imageUrls: [],
                      },
                    }),
                    makeRow(2, "https://v2.example"),
                  ]
                : [makeRow(1, "https://after-unwatch.example")],
            timelinePage: { olderCursor: null },
          }),
        },
        files: {
          list: async () => ({ files: [], truncated: false }),
        },
        subscribe: ((args: { callback: (event: unknown) => void }) => {
          subscribedCallback = args.callback as typeof subscribedCallback;
          return unsubscribeSpy;
        }) as never,
      },
    });

    try {
      await plugin(bb);
      const unwatch = harness.behavior.experimental_watchRpc("listMaterials", { input: { threadId: "thr_1" } });

      // First read: threads.get fails -> historyError: true, relative attachment hidden until projectId recovers.
      const snap1 = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(snap1.historyError).toBe(true);
      expect(snap1.attachments).toHaveLength(0);
      expect(snap1.storageVersion).toBe(0);

      // Next read retries threads.get cleanly even within FRESH_HISTORY_MS and recovers project attachment!
      const snapRecovered = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(snapRecovered.historyError).toBe(false);
      expect(snapRecovered.attachments).toHaveLength(1);
      expect(snapRecovered.attachments[0]!.url).toContain("/api/v1/projects/proj_1/attachments/content");

      // Combined storage-changed + events-appended bumps storageVersion AND marks history dirty (merge) at 100ms!
      version = 2;
      subscribedCallback!({
        changes: ["storage-changed", "events-appended"],
        metadata: { eventTypes: ["item/completed"] },
      });
      vi.advanceTimersByTime(100);
      expect(harness.inspection.experimental_rpcInvalidations).toEqual([["thread-materials:thr_1"]]);

      // Reading 120ms later (still within 1500ms FRESH_HISTORY_MS!) MUST see the newly appended v2 link & bumped storageVersion!
      vi.advanceTimersByTime(20);
      const snap2 = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(snap2.storageVersion).toBe(1);
      expect(snap2.links.map(l => l.url)).toEqual(["https://v1.example/", "https://v2.example/"]);

      // Unwatch marks entry dirty=replace so a rewrite missed while unwatched replaces stale links on reopen.
      unwatch();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
      version = 3;
      const snap3 = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(snap3.links.map(l => l.url)).toEqual(["https://after-unwatch.example/"]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("preserves partial loadEarlier progress on mid-batch error, surfaces 50-page historyTruncated, and short-circuits missing findFileOrigin", async () => {
    const root = "/Users/dev/.bb/thread-storage/thr_1";
    let failPage3 = true;
    const timelineMock = vi.fn(async ({ beforeAnchorId }: { beforeAnchorId?: string }) => {
      const idx = beforeAnchorId ? Number(beforeAnchorId.slice(1)) : 1;
      if (idx === 3 && failPage3) {
        throw new Error("transient page 3 error");
      }
      const next = idx < 60 ? { anchorId: `p${idx + 1}`, anchorSeq: 1000 - idx } : null;
      return {
        rows: [makeRow(1000 - idx, `page ${idx}`)],
        timelinePage: { olderCursor: next },
      };
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: root }),
          timeline: timelineMock,
        },
        files: {
          list: async () => ({
            files: [{ path: "present.md", name: "present.md" }],
            truncated: false,
          }),
        },
      },
    });
    try {
      await plugin(bb);

      // Initial load: page 1 loaded, cursor = p2.
      const initial = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(initial.messageCount).toBe(1);
      expect(initial.hasMore).toBe(true);
      expect(initial.historyTruncated).toBe(false);

      // findFileOrigin for a path absent from storage short-circuits with 0 timeline calls!
      const callsBefore = timelineMock.mock.calls.length;
      const missing = await harness.behavior.callRpc("findFileOrigin", {
        threadId: "thr_1",
        path: "does-not-exist.md",
      }) as { origin: null; status: string };
      expect(missing).toEqual({ origin: null, status: "not-found" });
      expect(timelineMock.mock.calls.length).toBe(callsBefore);

      // loadEarlier(3) loads p2 successfully, then p3 fails -> p2 and cursor p3 MUST be preserved!
      await expect(harness.behavior.callRpc("loadEarlier", { threadId: "thr_1", pages: 3 })).rejects.toThrow("transient page 3 error");
      const afterPartial = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(afterPartial.messageCount).toBe(2);
      expect(afterPartial.hasMore).toBe(true);

      // Now let remaining pages succeed and scan via findFileOrigin up to the 50-page cap -> limit-reached + historyTruncated!
      failPage3 = false;
      const scan = await harness.behavior.callRpc("findFileOrigin", {
        threadId: "thr_1",
        path: "present.md",
      }) as { origin: null; status: string };
      expect(scan).toEqual({ origin: null, status: "limit-reached" });

      const atLimit = await harness.behavior.callRpc("listMaterials", { threadId: "thr_1" }) as MaterialsSnapshot;
      expect(atLimit.messageCount).toBe(50);
      expect(atLimit.hasMore).toBe(false);
      expect(atLimit.historyTruncated).toBe(true);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("updates pending executed commands to completed on item/completed and skips denied commands", async () => {
    const root = "/Users/dev/.bb/thread-storage/thr_live";
    let completed = false;
    let threadCallback: ((event: { changes: string[]; metadata?: { eventTypes?: string[] } }) => void) | null = null;

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        subscribe: ((args: { callback: (event: { changes: string[]; metadata?: { eventTypes?: string[] } }) => void }) => {
          threadCallback = args.callback;
          return () => { threadCallback = null; };
        }) as never,
        threads: {
          get: async () => makeThreadResponse({ id: "thr_live", projectId: "proj_1" }),
          storageLocation: async () => ({ hostId: "host_1", storageRootPath: root }),
          timeline: async () => ({
            rows: [
              {
                kind: "work",
                workKind: "command",
                id: "work_denied",
                threadId: "thr_live",
                turnId: "turn_1",
                createdAt: 1000,
                command: "rm -rf /",
                status: "error",
                approvalStatus: "denied",
                exitCode: null,
              },
              {
                kind: "work",
                workKind: "command",
                id: "work_run",
                threadId: "thr_live",
                turnId: "turn_1",
                createdAt: 1001,
                command: "npm test",
                status: completed ? "completed" : "pending",
                approvalStatus: null,
                exitCode: completed ? 0 : null,
                description: "Run tests",
              },
              makeRow(1, "Running tests now.", { threadId: "thr_live", turnId: "turn_1", role: "assistant" }),
            ],
            timelinePage: { olderCursor: null },
          }),
        },
        files: {
          list: async () => ({ files: [], truncated: false }),
        },
      },
    });
    try {
      await plugin(bb);
      const unwatch = harness.behavior.experimental_watchRpc("listMaterials", { input: { threadId: "thr_live" } });
      try {
        const before = await harness.behavior.callRpc("listMaterials", { threadId: "thr_live" }) as MaterialsSnapshot;
        expect(before.commands).toHaveLength(1);
        expect(before.commands[0]).toMatchObject({
          code: "npm test",
          source: "executed",
          status: "pending",
          exitCode: null,
        });

        completed = true;
        expect(threadCallback).not.toBeNull();
        threadCallback!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });

        const after = await harness.behavior.callRpc("listMaterials", { threadId: "thr_live" }) as MaterialsSnapshot;
        expect(after.commands).toHaveLength(1);
        expect(after.commands[0]).toMatchObject({
          code: "npm test",
          source: "executed",
          status: "completed",
          exitCode: 0,
        });
      } finally {
        unwatch();
      }
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
