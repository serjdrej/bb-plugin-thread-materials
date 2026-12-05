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

const packageRoot = dirname(fileURLToPath(import.meta.url));

describe("server plugin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes public SDK-only import scan", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^@radix-ui\/react-(?:context|dropdown)-menu$/,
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

  it("lists files excluding service paths, keeps valid POSIX colons, and handles ENOENT", async () => {
    const listMock = vi.fn()
      .mockResolvedValueOnce({
        files: [
          { path: "a:b.md", name: "a:b.md" },
          { path: "npm-cache/foo.json", name: "foo.json" },
          { path: "notes/summary.md", name: "summary.md" },
        ],
        truncated: false,
      })
      .mockRejectedValueOnce(new experimental_BbHttpError({
        status: 404,
        code: "ENOENT",
        message: "Not found",
        body: null,
      }));

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        threads: {
          storageLocation: async () => ({
            hostId: "host_1",
            storageRootPath: "/Users/dev/.bb/thread-storage/thr_1",
          }),
        },
        files: { list: listMock },
      },
    });
    try {
      await plugin(bb);
      const first = await harness.behavior.callRpc("listFiles", { threadId: "thr_1" });
      expect(first).toEqual({
        files: [
          { path: "a:b.md", name: "a:b.md" },
          { path: "notes/summary.md", name: "summary.md" },
        ],
        root: "/Users/dev/.bb/thread-storage/thr_1",
        truncated: false,
      });

      const missing = await harness.behavior.callRpc("listFiles", { threadId: "thr_1" });
      expect(missing).toEqual({
        files: [],
        root: "/Users/dev/.bb/thread-storage/thr_1",
        truncated: false,
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("coalesces whileWatched invalidations with bounded delay, cleans up on unwatch, and invalidates only listFiles tag", async () => {
    vi.useFakeTimers();
    let subscribedCallback: ((event: {
      changes: string[];
      metadata?: { eventTypes?: string[] };
    }) => void) | null = null;
    const unsubscribeSpy = vi.fn();

    const { bb, harness } = createFakePluginHost({
      pluginId: "thread-materials-panel",
      sdk: {
        subscribe: ((args: { callback: (event: unknown) => void }) => {
          subscribedCallback = args.callback as typeof subscribedCallback;
          return unsubscribeSpy;
        }) as never,
      },
    });

    try {
      await plugin(bb);

      // Extra unknown fields in strict input are ignored by whileWatched.
      const invalidUnwatch = harness.behavior.experimental_watchRpc("listFiles", {
        input: { threadId: "thr_1", extra: true },
      });
      expect(subscribedCallback).toBeNull();
      invalidUnwatch();

      const unwatch = harness.behavior.experimental_watchRpc("listFiles", {
        input: { threadId: "thr_1" },
      });
      expect(subscribedCallback).not.toBeNull();

      // storage-changed (100ms) followed at 90ms by item/completed (400ms) must NOT delay past 100ms.
      subscribedCallback!({ changes: ["storage-changed"] });
      vi.advanceTimersByTime(90);
      subscribedCallback!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      vi.advanceTimersByTime(10);
      expect(harness.inspection.experimental_rpcInvalidations).toEqual([["thread-files:thr_1"]]);

      // Stream of item/completed every 200ms fires at 400ms (no starvation).
      subscribedCallback!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      vi.advanceTimersByTime(200);
      subscribedCallback!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      vi.advanceTimersByTime(200);
      expect(harness.inspection.experimental_rpcInvalidations).toEqual([
        ["thread-files:thr_1"],
        ["thread-files:thr_1"],
      ]);

      // thread.idle while watched coalesces and then cancels if last watcher leaves before deadline.
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "thr_1" }),
        lastAssistantText: "done",
      });
      unwatch();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(harness.inspection.experimental_rpcInvalidations).toHaveLength(2);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
