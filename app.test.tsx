// @vitest-environment jsdom
import type { ComponentType } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { experimental_makeActionContext, experimental_makePanelController } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot, type CapturedPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { materialsRpc } from "./rpc.js";

function threadTabSlot(app: CapturedPluginApp): { component: ComponentType<ExperimentalThreadTabProps> } {
  const tab = app.tabs[0];
  if (!tab || tab.context.kind !== "thread" || tab.availability !== "action") {
    throw new Error("Expected materials thread action tab");
  }
  return { component: tab.component as ComponentType<ExperimentalThreadTabProps> };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConversationRow(seq: number, text: string, extra: Record<string, unknown> = {}) {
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

describe("Thread Materials app", () => {
  afterEach(() => {
    cleanup();
    globalThis.localStorage?.clear();
    vi.useRealTimers();
  });

  it("registers tab, card+banner context item, and command with shortcut", async () => {
    const app = await loadPluginApp(() => import("./app.js"));

    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]!.id).toBe("materials");

    expect(app.threadContextItems).toHaveLength(1);
    expect(app.threadContextItems[0]!.id).toBe("materials");
    expect(app.threadContextItems[0]!.banner).not.toBeNull();
    expect(app.threadContextItems[0]!.card).not.toBeNull();

    expect(app.commands).toHaveLength(1);
    const cmd = app.commands[0]!;
    expect(cmd.id).toBe("toggle-materials");
    expect(cmd.defaultShortcut).toMatchObject({ key: "m", mod: true, shift: true });

    const toggleTab = vi.fn(() => true);
    const panel = experimental_makePanelController({ toggleTab });
    const ctx = experimental_makeActionContext({ panel });
    expect(cmd.isAvailable?.({ ...ctx, threadId: null, projectId: null })).toBe(false);
    expect(cmd.isAvailable?.({ ...ctx, threadId: "thr_1", projectId: "proj_1" })).toBe(true);
    await cmd.run({ ...ctx, threadId: "thr_1", projectId: "proj_1" });
    expect(toggleTab).toHaveBeenCalledTimes(1);
  });

  it("renders grouped files cleanly, separates '-' extension from No extension, and exposes visible actions menu with real Download href", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const openFilePreview = vi.fn(({ target }) => target.kind === "thread-storage" && target.path !== " report.md");

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listFiles: () => ({
          root: "/Users/dev/.bb/thread-storage/thr_1",
          truncated: false,
          files: [
            { path: "a.1", name: "a.1" },
            { path: "b.01", name: "b.01" },
            { path: "c.1", name: "c.1" },
            { path: "dash.-", name: "dash.-" },
            { path: "README", name: "README" },
            { path: " report.md", name: " report.md" },
          ],
        }),
        fileMetadata: (input: unknown) => (input as { paths: string[] }).paths.map((path, index) => ({
          path,
          size: (index + 1) * 100,
          modified: 1700000000000 + index * 1000,
        })),
      },
      sdk: {
        subscribe: () => () => {},
        threads: {
          timeline: async () => ({
            rows: [],
            timelinePage: { olderCursor: null },
          }),
        },
      } as never,
      openFilePreview,
    });

    await slot.findByText("a.1");

    // .1 and .01 must each have exactly one group header (never split).
    const headers = Array.from(slot.container.querySelectorAll("h3.tm-group")).map(el => el.textContent);
    expect(headers.filter(text => text === "1")).toHaveLength(1);
    expect(headers.filter(text => text === "01")).toHaveLength(1);

    // Format select distinguishes '-' extension from 'No extension'.
    const formatSelect = slot.getByLabelText("File format") as HTMLSelectElement;
    const optionValues = Array.from(formatSelect.options).map(o => ({ value: o.value, label: o.textContent }));
    expect(optionValues).toContainEqual({ value: "ext:-", label: "-" });
    expect(optionValues).toContainEqual({ value: "__no_extension__", label: "No extension" });

    fireEvent.change(formatSelect, { target: { value: "ext:-" } });
    expect(slot.queryByText("dash.-")).not.toBeNull();
    expect(slot.queryByText("README")).toBeNull();

    fireEvent.change(formatSelect, { target: { value: "__no_extension__" } });
    expect(slot.queryByText("README")).not.toBeNull();
    expect(slot.queryByText("dash.-")).toBeNull();

    // Reset format filter and verify preview refusal on ' report.md' does not throw.
    fireEvent.change(formatSelect, { target: { value: "" } });
    const spacedButton = slot.container.querySelector<HTMLButtonElement>('button.tm-file[title=" report.md"]');
    expect(spacedButton).not.toBeNull();
    fireEvent.click(spacedButton!);
    expect(openFilePreview).toHaveBeenCalled();

    // Open visible ⋯ actions menu for a.1 and verify Download is a real anchor with href + download.
    const menuTrigger = slot.getByLabelText("Actions for a.1");
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);
    const downloadLink = await waitFor(() => {
      const el = document.querySelector<HTMLAnchorElement>('a[download="a.1"]');
      if (!el) throw new Error("waiting for download link");
      return el;
    });
    expect(downloadLink.getAttribute("href")).toBe("/api/v1/threads/thr_1/thread-storage/files/a.1");

    slot.lifecycle.unmount();
  });

  it("opens unified ImageLightbox across storage and attachment images and deduplicates Links", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const timelineDeferred = deferred<{ rows: unknown[]; timelinePage: { olderCursor: null } }>();

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      context: { projectId: "proj_1", threadId: "thr_1" },
      experimental_rpcContract: materialsRpc,
      rpc: {
        listFiles: () => ({
          root: "/Users/dev/.bb/thread-storage/thr_1",
          truncated: false,
          files: [{ path: "chart.png", name: "chart.png" }],
        }),
        fileMetadata: () => [{ path: "chart.png", size: 2048, modified: 1700000001000 }],
      },
      sdk: {
        subscribe: () => () => {},
        threads: {
          timeline: () => timelineDeferred.promise,
        },
      } as never,
    });

    await slot.findByText("chart.png");
    fireEvent.click(slot.getByRole("tab", { name: /Images/i }));

    await act(async () => {
      timelineDeferred.resolve({
        rows: [
          makeConversationRow(1, "See [Docs](https://getbb.app/docs)", {
            role: "user",
            initiator: "user",
            attachments: {
              localImagePaths: ["/Users/dev/Desktop/shot.png"],
              localFilePaths: [],
              localFileDetails: [],
              imageUrls: [],
            },
          }),
          makeConversationRow(2, "Again https://getbb.app/docs"),
        ],
        timelinePage: { olderCursor: null },
      });
    });

    await slot.findByText("shot.png");
    expect(slot.getByText("Attachment")).not.toBeNull();

    // Clicking storage image opens lightbox (not File Preview) with full image src.
    fireEvent.click(slot.getByRole("button", { name: "Open chart.png" }));
    expect(slot.inspection.navigateCalls).toHaveLength(0);
    const lightboxImg = await slot.findByAltText("chart.png");
    expect(lightboxImg.getAttribute("src")).toBe("/api/v1/threads/thr_1/thread-storage/files/chart.png");

    // Switch to Links and check deduplication + insert in chat.
    fireEvent.click(slot.getByRole("tab", { name: /Links/i }));
    await slot.findByText("Docs");
    expect(slot.getByText("×2")).not.toBeNull();
    fireEvent.click(slot.getByLabelText("Insert link Docs in chat"));
    expect(slot.inspection.composer.text).toContain("[Docs](https://getbb.app/docs)");

    slot.lifecycle.unmount();
  });

  it("does not show false 'No images yet' while history is still loading", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const timelineDeferred = deferred<{ rows: unknown[]; timelinePage: { olderCursor: null } }>();

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listFiles: () => ({ root: "/Users/dev/.bb/thread-storage/thr_1", truncated: false, files: [] }),
        fileMetadata: () => [],
      },
      sdk: {
        subscribe: () => () => {},
        threads: { timeline: () => timelineDeferred.promise },
      } as never,
    });

    await slot.findByText("No files in thread storage yet");
    fireEvent.click(slot.getByRole("tab", { name: /Images/i }));
    expect(slot.queryByText("No images yet")).toBeNull();
    expect(slot.getByRole("status", { name: "Loading" })).not.toBeNull();

    await act(async () => {
      timelineDeferred.resolve({ rows: [], timelinePage: { olderCursor: null } });
    });
    await slot.findByText("No images yet");
    slot.lifecycle.unmount();
  });

  it("flushes queued events-appended refresh after loadOlder completes", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    let threadChangeCb: ((event: { changes: string[]; metadata?: { eventTypes?: string[] } }) => void) | null = null;
    const olderDeferred = deferred<{ rows: unknown[]; timelinePage: { olderCursor: null } }>();
    let headReads = 0;

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listFiles: () => ({ root: "/Users/dev/.bb/thread-storage/thr_1", truncated: false, files: [] }),
        fileMetadata: () => [],
      },
      sdk: {
        subscribe: ({ callback }: { callback: typeof threadChangeCb }) => {
          threadChangeCb = callback;
          return () => { threadChangeCb = null; };
        },
        threads: {
          timeline: (params: { beforeAnchorId?: string }) => {
            if (params.beforeAnchorId) return olderDeferred.promise;
            headReads += 1;
            if (headReads === 1) {
              return Promise.resolve({
                rows: [makeConversationRow(2, "First https://first.example")],
                timelinePage: { olderCursor: { anchorId: "c1", anchorSeq: 1 } },
              });
            }
            return Promise.resolve({
              rows: [
                makeConversationRow(2, "First https://first.example"),
                makeConversationRow(3, "Appended https://appended.example"),
              ],
              timelinePage: { olderCursor: { anchorId: "c1", anchorSeq: 1 } },
            });
          },
        },
      } as never,
    });

    fireEvent.click(slot.getByRole("tab", { name: /Links/i }));
    await slot.findByText("https://first.example");

    fireEvent.click(slot.getByRole("button", { name: "Load earlier messages" }));
    await act(async () => {
      threadChangeCb!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
    });
    // Wait past the 400ms debounce while loadOlder is still in flight.
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(headReads).toBe(1);

    // Resolve loadOlder -> queued merge must flush immediately, preserving older + adding appended!
    await act(async () => {
      olderDeferred.resolve({
        rows: [makeConversationRow(1, "Older https://older.example")],
        timelinePage: { olderCursor: null },
      });
    });

    await waitFor(() => {
      expect(slot.queryByText("https://older.example")).not.toBeNull();
      expect(slot.queryByText("https://first.example")).not.toBeNull();
      expect(slot.queryByText("https://appended.example")).not.toBeNull();
    }, { timeout: 2000 });
    expect(headReads).toBe(2);

    slot.lifecycle.unmount();
  });

  it("renders Thread Context card row and mobile banner using the same listFiles RPC count", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const item = app.threadContextItems[0]!;
    if (!item.card || item.card.kind !== "row" || !item.banner) {
      throw new Error("Expected card row and banner");
    }

    const openTab = vi.fn(() => true);
    const cardSlot = renderSlot(
      { component: item.card.component },
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      {
        experimental_rpcContract: materialsRpc,
        rpc: {
          listFiles: () => ({
            root: "/Users/dev/.bb/thread-storage/thr_1",
            truncated: true,
            files: [{ path: "a.md", name: "a.md" }, { path: "b.md", name: "b.md" }],
          }),
        },
        experimental_panel: { openTab },
      },
    );
    const cardRow = await cardSlot.findByTestId("bb-thread-context-card-row");
    expect(cardRow.textContent).toContain("Materials");
    expect(cardRow.textContent).toContain("2+");
    fireEvent.click(cardRow);
    expect(openTab).toHaveBeenCalledTimes(1);
    cardSlot.lifecycle.unmount();

    const bannerSlot = renderSlot(
      { component: item.banner.summary },
      {
        threadId: "thr_1",
        projectId: "proj_1",
        environment: null,
        segments: [],
        isExpanded: false,
        onToggle: () => {},
        toggleRef: () => {},
        collapseRef: () => {},
      },
      {
        experimental_rpcContract: materialsRpc,
        rpc: {
          listFiles: () => ({
            root: "/Users/dev/.bb/thread-storage/thr_1",
            truncated: false,
            files: [{ path: "a.md", name: "a.md" }],
          }),
        },
        experimental_panel: { openTab },
      },
    );
    await bannerSlot.findByText("Materials");
    expect(bannerSlot.getByText("1")).not.toBeNull();
    fireEvent.click(bannerSlot.getByRole("button", { name: /Materials/i }));
    expect(openTab).toHaveBeenCalledTimes(2);
    bannerSlot.lifecycle.unmount();
  });

  it("handles history-rewritten over events-appended and during loadOlder, and avoids duplicate stale fileMetadata calls", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    let threadChangeCb: ((event: {
      changes: string[];
      metadata?: { eventTypes?: string[] };
    }) => void) | null = null;
    const metadataInputs: string[][] = [];
    let filesVersion = 1;

    const olderDeferred = deferred<{ rows: unknown[]; timelinePage: { olderCursor: null } }>();
    let timelineCall = 0;

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listFiles: () => ({
          root: "/Users/dev/.bb/thread-storage/thr_1",
          truncated: false,
          files: filesVersion === 1
            ? [{ path: "one.md", name: "one.md" }]
            : [{ path: "one.md", name: "one.md" }, { path: "two.md", name: "two.md" }],
        }),
        fileMetadata: (input: unknown) => {
          const { paths } = input as { paths: string[] };
          metadataInputs.push([...paths]);
          return paths.map(path => ({ path, size: 10, modified: 1700000000000 }));
        },
      },
      sdk: {
        subscribe: ({ callback }: { callback: typeof threadChangeCb }) => {
          threadChangeCb = callback;
          return () => {
            threadChangeCb = null;
          };
        },
        threads: {
          timeline: (params: { beforeAnchorId?: string; signal?: AbortSignal }) => {
            timelineCall += 1;
            if (params.beforeAnchorId) {
              return new Promise((resolve, reject) => {
                params.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
                void olderDeferred.promise.then(resolve, reject);
              });
            }
            if (timelineCall === 1) {
              return Promise.resolve({
                rows: [makeConversationRow(2, "Old https://old.example/a")],
                timelinePage: { olderCursor: { anchorId: "a1", anchorSeq: 1 } },
              });
            }
            return Promise.resolve({
              rows: [makeConversationRow(1, "Rewritten https://new.example/b")],
              timelinePage: { olderCursor: null },
            });
          },
        },
      } as never,
    });

    await slot.findByText("one.md");
    await waitFor(() => expect(metadataInputs).toEqual([["one.md"]]));

    // Invalidating thread-files updates listFiles -> triggers fileMetadata ONCE with the NEW paths (never stale ["one.md"]).
    filesVersion = 2;
    await slot.behavior.experimental_invalidateRpc(["thread-files:thr_1"]);
    await slot.findByText("two.md");
    await waitFor(() => expect(metadataInputs).toEqual([["one.md"], ["one.md", "two.md"]]));

    // Switch to Links, start Load earlier messages, then fire history-rewritten followed by events-appended.
    fireEvent.click(slot.getByRole("tab", { name: /Links/i }));
    await slot.findByText("https://old.example/a");

    fireEvent.click(slot.getByRole("button", { name: "Load earlier messages" }));
    expect(threadChangeCb).not.toBeNull();

    await act(async () => {
      threadChangeCb!({ changes: ["history-rewritten"] });
      threadChangeCb!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
    });

    // Wait for the 100ms rewrite timer to execute and replace history (not merge old link!).
    await waitFor(() => {
      expect(slot.queryByText("https://new.example/b")).not.toBeNull();
      expect(slot.queryByText("https://old.example/a")).toBeNull();
    }, { timeout: 2000 });

    slot.lifecycle.unmount();
  });
});
