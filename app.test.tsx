// @vitest-environment jsdom
import type { ComponentType } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { experimental_makeActionContext, experimental_makePanelController } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot, type CapturedPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { clearAllMaterialsTargets, requestMaterialsTarget } from "./materials-target.js";
import { materialsRpc, type MaterialsSnapshot } from "./rpc.js";

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

function threadTabSlot(app: CapturedPluginApp): { component: ComponentType<ExperimentalThreadTabProps> } {
  const tab = app.tabs[0];
  if (!tab || tab.context.kind !== "thread" || tab.availability !== "action") {
    throw new Error("Expected materials thread action tab");
  }
  return { component: tab.component as ComponentType<ExperimentalThreadTabProps> };
}

function makeSnapshot(overrides: Partial<MaterialsSnapshot> = {}): MaterialsSnapshot {
  return {
    files: [],
    root: "/Users/dev/.bb/thread-storage/thr_1",
    truncated: false,
    storageError: false,
    storageVersion: 0,
    origins: [],
    attachments: [],
    links: [],
    commands: [],
    messageCount: 0,
    hasMore: false,
    historyTruncated: false,
    historyError: false,
    messageSeqs: [],
    ...overrides,
  };
}

async function pickSelectOption(triggerLabel: string, optionText: string) {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[aria-label="${triggerLabel}"]`);
    if (!el) throw new Error(`waiting for ${triggerLabel}`);
    return el;
  });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const option = await waitFor(() => {
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    const found = items.find(el => el.textContent?.includes(optionText));
    if (!found) throw new Error(`waiting for option ${optionText}`);
    return found;
  });
  fireEvent.pointerMove(option);
  fireEvent.pointerUp(option);
  fireEvent.click(option);
}

describe("Thread Materials app v0.3.0", () => {
  afterEach(() => {
    cleanup();
    clearAllMaterialsTargets();
    globalThis.localStorage?.clear();
    vi.useRealTimers();
  });

  it("registers tab, card+banner context item, Thread Info section, messageAction, and command shortcut", async () => {
    const app = await loadPluginApp(() => import("./app.js"));

    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]!.id).toBe("materials");

    expect(app.threadContextItems).toHaveLength(1);
    expect(app.threadContextItems[0]!.banner).not.toBeNull();
    expect(app.threadContextItems[0]!.card).not.toBeNull();

    expect(app.threadInfoSections).toHaveLength(1);
    expect(app.threadInfoSections[0]!.id).toBe("materials-summary");

    expect(app.messageActions).toHaveLength(1);
    const msgAction = app.messageActions[0]!;
    expect(msgAction.id).toBe("show-materials");
    const openTab = vi.fn(() => true);
    const actionCtx = experimental_makeActionContext({ panel: experimental_makePanelController({ openTab }) });
    const messageBase = {
      id: "m_1",
      threadId: "thr_1",
      role: "assistant" as const,
      text: "hi",
      sourceSeqEnd: 2,
      experimental_messageSeq: 2,
      experimental_settled: true,
      experimental_attachments: [],
      experimental_imageUrls: [],
    };
    const hiddenItem = msgAction.experimental_item?.({
      ...actionCtx,
      message: messageBase,
      composer: null,
      requestEdit: null,
      data: new Set([5]),
    });
    expect(hiddenItem).toBeNull();
    const visibleItem = msgAction.experimental_item?.({
      ...actionCtx,
      message: messageBase,
      composer: null,
      requestEdit: null,
      data: new Set([2]),
    });
    expect(visibleItem?.label).toBe("Show materials");
    visibleItem?.run({ invokedFrom: "menu", confirm: () => {} });
    expect(openTab).toHaveBeenCalledTimes(1);

    // When openTab declines (returns false), messageAction must not queue a stale target.
    clearAllMaterialsTargets();
    const declinedOpen = vi.fn(() => false);
    const declinedCtx = experimental_makeActionContext({ panel: experimental_makePanelController({ openTab: declinedOpen }) });
    const declinedItem = msgAction.experimental_item?.({
      ...declinedCtx,
      message: messageBase,
      composer: null,
      requestEdit: null,
      data: new Set([2]),
    });
    declinedItem?.run({ invokedFrom: "menu", confirm: () => {} });
    expect(declinedOpen).toHaveBeenCalledTimes(1);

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

  it("renders grouped files, exact open-file highlight (no workspace false positives), prototype-safe filenames, and preserves sort while searching", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const openFilePreview = vi.fn(({ target }) => target.kind === "thread-storage" && target.path !== " report.md");

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      experimental_panelTabs: {
        open: true,
        selectedKey: "tab-file-1",
        tabs: [
          {
            key: "tab-file-1",
            title: "a.1",
            status: null,
            closable: true,
            detail: { kind: "file", path: "/Users/dev/.bb/thread-storage/thr_1/a.1" },
          },
          {
            key: "tab-workspace",
            title: "q4.md",
            status: null,
            closable: true,
            detail: { kind: "file", path: "/workspace/reports/q4.md" },
          },
          {
            key: "tab-rel-unconfirmed",
            title: "c.1",
            status: null,
            closable: true,
            detail: { kind: "file", path: "c.1" },
          },
        ],
      },
      rpc: {
        listMaterials: () => makeSnapshot({
          files: [
            { path: "a.1", name: "a.1" },
            { path: "b.01", name: "b.01" },
            { path: "c.1", name: "c.1" },
            { path: "reports/q4.md", name: "q4.md" },
            { path: "constructor", name: "constructor" },
            { path: "__proto__", name: "__proto__" },
            { path: " report.md", name: " report.md" },
          ],
          origins: [
            { path: "__proto__", seq: 7, date: 7000, role: "assistant", seqs: [7] },
          ],
        }),
        fileMetadata: (input: unknown) => {
          const sizes = new Map<string, number>([
            ["a.1", 100],
            ["b.01", 900],
            ["c.1", 500],
            ["reports/q4.md", 200],
            ["constructor", 50],
            ["__proto__", 60],
            [" report.md", 70],
          ]);
          return (input as { paths: string[] }).paths.map((path, index) => ({
            path,
            size: sizes.get(path) ?? (index + 1) * 100,
            modified: 1700000000000 + index * 1000,
          }));
        },
      },
      openFilePreview,
    });

    await slot.findByText("a.1");

    // Exact storage full path marks a.1 as Open, while /workspace/reports/q4.md and unconfirmed relative c.1 do NOT!
    const openBadges = slot.getAllByText("Open");
    expect(openBadges).toHaveLength(1);
    const aRow = slot.container.querySelector('button.tm-file[title="a.1"]')?.closest(".tm-file-row");
    const q4Row = slot.container.querySelector('button.tm-file[title="reports/q4.md"]')?.closest(".tm-file-row");
    const c1Row = slot.container.querySelector('button.tm-file[title="c.1"]')?.closest(".tm-file-row");
    expect(aRow?.classList.contains("tm-file-row-open")).toBe(true);
    expect(q4Row?.classList.contains("tm-file-row-open")).toBe(false);
    expect(c1Row?.classList.contains("tm-file-row-open")).toBe(false);

    // Clicking c.1 in Materials confirms it was opened by Materials -> now matches relative tab path "c.1"!
    fireEvent.click(slot.container.querySelector('button.tm-file[title="c.1"]')!);
    await waitFor(() => expect(c1Row?.classList.contains("tm-file-row-open")).toBe(true));

    // Prototype keys: constructor has NO fake origin badge, __proto__ has Agent badge!
    const ctorRow = slot.container.querySelector('button.tm-file[title="constructor"]');
    const protoRow = slot.container.querySelector('button.tm-file[title="__proto__"]');
    expect(ctorRow?.textContent).not.toContain("Agent");
    expect(ctorRow?.textContent).not.toContain("You");
    expect(protoRow?.textContent).toContain("Agent");

    // .1 and .01 each have exactly one group header (never split).
    const headers = Array.from(slot.container.querySelectorAll("h3.tm-group")).map(el => el.textContent);
    expect(headers.filter(text => text === "1")).toHaveLength(1);
    expect(headers.filter(text => text === "01")).toHaveLength(1);

    // Preview refusal on ' report.md' is handled cleanly.
    const spacedButton = slot.container.querySelector<HTMLButtonElement>('button.tm-file[title=" report.md"]');
    expect(spacedButton).not.toBeNull();
    fireEvent.click(spacedButton!);
    expect(openFilePreview).toHaveBeenCalled();

    // Wait for host fileMetadata before testing Largest first sorting.
    await slot.findByText(/900 B/);

    // Open Filter & Sort popover, test Radix Select keyboard ArrowDown is NOT hijacked into list, and pick Largest first!
    fireEvent.click(slot.getByLabelText("Filter and sort"));
    const sortTrigger = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Sort"]');
      if (!el) throw new Error("waiting for sort trigger");
      return el;
    });
    sortTrigger.focus();
    fireEvent.keyDown(sortTrigger, { key: "ArrowDown" });
    // Focus must NOT have jumped to a.1 in the materials list!
    expect(document.activeElement).not.toBe(slot.container.querySelector('button.tm-file[title="a.1"]'));

    // Select Largest first via Radix Select, then search "1" -> order must respect Largest first (b.01=900, c.1=500, a.1=100)!
    const largestOption = await waitFor(() => {
      const items = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      const found = items.find(el => el.textContent?.includes("Largest first"));
      if (!found) throw new Error("waiting for Largest first option");
      return found;
    });
    fireEvent.pointerMove(largestOption);
    fireEvent.pointerUp(largestOption);
    fireEvent.click(largestOption);
    await waitFor(() => expect(sortTrigger.textContent).toContain("Largest first"));

    // Also verify Group by type toggle still works
    const groupToggle = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(groupToggle.checked).toBe(true);
    fireEvent.click(groupToggle);
    expect(slot.container.querySelectorAll("h3.tm-group")).toHaveLength(0);

    // Close popover and search "1" -> b.01 (900), c.1 (500), a.1 (100) ordered by Largest first!
    fireEvent.click(slot.getByLabelText("Filter and sort"));
    const searchInput = slot.getByLabelText("Search materials");
    fireEvent.change(searchInput, { target: { value: "1" } });
    const renderedTitles = Array.from(slot.container.querySelectorAll<HTMLButtonElement>("button.tm-file"))
      .map(btn => btn.getAttribute("title"));
    expect(renderedTitles).toEqual(["b.01", "c.1", "a.1"]);

    // Verify list keyboard navigation (ArrowDown / j / k) works INSIDE contentRef!
    const firstBtn = slot.container.querySelector<HTMLButtonElement>('button.tm-file[title="b.01"]')!;
    const secondBtn = slot.container.querySelector<HTMLButtonElement>('button.tm-file[title="c.1"]')!;
    firstBtn.focus();
    fireEvent.keyDown(firstBtn, { key: "j" });
    expect(document.activeElement).toBe(secondBtn);
    fireEvent.keyDown(secondBtn, { key: "k" });
    expect(document.activeElement).toBe(firstBtn);

    // Opened-by-Materials confirmation survives remount when switching away from Materials and back!
    cleanup();
    const remounted = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      experimental_panelTabs: {
        open: true,
        selectedKey: "tab-rel-unconfirmed",
        tabs: [{
          key: "tab-rel-unconfirmed",
          title: "c.1",
          status: null,
          closable: true,
          detail: { kind: "file", path: "c.1" },
        }],
      },
      rpc: {
        listMaterials: () => makeSnapshot({ files: [{ path: "c.1", name: "c.1" }] }),
        fileMetadata: () => [{ path: "c.1", size: 500, modified: 1700000000000 }],
      },
    });
    await remounted.findByText("c.1");
    expect(remounted.getByText("Open")).not.toBeNull();
  });

  it("closes ContextMenu locally without global Escape, preserves Cmd-click on Go to message, filters console PowerShell, and scopes cross-tab hints by target filters", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const escapeSpy = vi.fn();
    document.addEventListener("keydown", escapeSpy);

    try {
      const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
        context: { projectId: "proj_1", threadId: "thr_1" },
        experimental_rpcContract: materialsRpc,
        rpc: {
          listMaterials: () => makeSnapshot({
            files: [{ path: "chart.png", name: "chart.png" }],
            origins: [{ path: "chart.png", seq: 1, date: 1000, role: "assistant", seqs: [1] }],
            attachments: [{
              seq: 1,
              date: 1000,
              role: "user",
              name: "shot.png",
              url: "/api/v1/threads/thr_1/host-files/Users/dev/Desktop/shot.png",
              seqs: [1],
            }],
            links: [{
              seq: 2,
              date: 2000,
              role: "assistant",
              url: "https://getbb.app/docs",
              title: "BB Docs",
              count: 2,
              seqs: [1, 2],
            }],
            commands: [
              {
                seq: 3,
                date: 3000,
                role: "assistant",
                language: "console",
                shell: "powershell",
                index: 0,
                code: "Get-ChildItem\nline2\nline3\nline4\nline5\nline6",
              },
              {
                seq: 4,
                date: 4000,
                role: "assistant",
                language: "bash",
                shell: "posix",
                index: 0,
                code: "echo hello",
              },
            ],
            messageCount: 4,
            messageSeqs: [1, 2, 3, 4],
          }),
          fileMetadata: () => [{ path: "chart.png", size: 2048, modified: 1700000001000 }],
        },
      });

      await slot.findByText("chart.png");

      // Search for "BB Docs" while on Files -> cross-tab hint offers Links (1) and clicking switches tab!
      const searchInput = slot.getByLabelText("Search materials");
      fireEvent.change(searchInput, { target: { value: "BB Docs" } });
      const crossChip = await slot.findByRole("button", { name: "Links (1)" });
      fireEvent.click(crossChip);
      await slot.findByText("BB Docs");
      expect(slot.getByText("×2")).not.toBeNull();

      // Right-click ContextMenu on Link card -> Cmd-click Go to message closes menu locally, emits 0 document Escape, and does NOT call navigate.toThread!
      const linkArticle = slot.getByText("BB Docs").closest("article")!;
      fireEvent.contextMenu(linkArticle);
      const goLink = await waitFor(() => {
        const items = Array.from(document.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]'));
        const found = items.find(el => el.textContent === "Go to message");
        if (!found) throw new Error("waiting for context menu Go to message");
        return found;
      });
      expect(goLink.getAttribute("href")).toContain("msg=2");
      escapeSpy.mockClear();
      fireEvent.click(goLink, { metaKey: true, button: 0 });
      await waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0));
      expect(escapeSpy).not.toHaveBeenCalled();
      expect(slot.inspection.navigateCalls).toHaveLength(0);

      // Right-click ContextMenu -> normal click on Go to message closes menu without Escape AND navigates!
      fireEvent.contextMenu(linkArticle);
      const goLinkNormal = await waitFor(() => {
        const items = Array.from(document.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]'));
        const found = items.find(el => el.textContent === "Go to message");
        if (!found) throw new Error("waiting for context menu Go to message");
        return found;
      });
      escapeSpy.mockClear();
      fireEvent.click(goLinkNormal, { button: 0 });
      await waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0));
      expect(escapeSpy).not.toHaveBeenCalled();
      expect(slot.inspection.navigateCalls).toContainEqual(
        expect.objectContaining({ method: "toThread", threadId: "thr_1", options: { messageSeq: 2 } }),
      );

      // Set Links author filter to "You" -> now agent link "BB Docs" is hidden; switching to Files and searching "BB Docs" must NOT offer a misleading "Links (1)" chip!
      fireEvent.click(slot.getByLabelText("Clear search"));
      fireEvent.click(slot.getByLabelText("Filter and sort"));
      await pickSelectOption("Link author", "You");
      await waitFor(() => expect(slot.queryByText("BB Docs")).toBeNull());
      fireEvent.click(slot.getByLabelText("Filter and sort"));
      fireEvent.click(slot.getByRole("tab", { name: /Files/i }));
      fireEvent.change(slot.getByLabelText("Search materials"), { target: { value: "BB Docs" } });
      expect(slot.queryByRole("button", { name: /Links \(/i })).toBeNull();
      fireEvent.click(slot.getByLabelText("Clear search"));

      // Commands tab: PowerShell command inside `console` fence matches PowerShell filter and uses command.ps1 in SourceCode!
      fireEvent.click(slot.getByRole("tab", { name: /Commands/i }));
      await slot.findByText(/Get-ChildItem/);
      expect(slot.getByText(/echo hello/)).not.toBeNull();

      fireEvent.click(slot.getByLabelText("Filter and sort"));
      await pickSelectOption("Shell", "PowerShell");
      await waitFor(() => expect(slot.queryByText(/echo hello/)).toBeNull());
      expect(slot.getByText(/Get-ChildItem/)).not.toBeNull();
      fireEvent.click(slot.getByLabelText("Filter and sort"));

      // Expand to SourceCode -> verify .ps1 extension & '/' inside .tm-source-wrap is not hijacked to search input!
      const expandBtn = await slot.findByRole("button", { name: /Expand \(6\)/i });
      fireEvent.click(expandBtn);
      await slot.findByRole("button", { name: /Compact/i });
      const sourceWrap = slot.container.querySelector<HTMLElement>(".tm-source-wrap")!;
      expect(sourceWrap.innerHTML).toContain("Get-ChildItem");
      const searchEl = slot.getByLabelText("Search materials");
      fireEvent.keyDown(sourceWrap, { key: "/" });
      expect(document.activeElement).not.toBe(searchEl);
    } finally {
      document.removeEventListener("keydown", escapeSpy);
    }
  });

  it("matches repeated URLs in earlier messageSeq, re-auto-selects tab on repeated Show materials, and clears scope from Info", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    // Repeated URL mentioned in seq 1 and seq 2 (latest seq=2, seqs=[1, 2])
    requestMaterialsTarget("thr_1", { messageSeq: 1 });

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listMaterials: () => makeSnapshot({
          files: [{ path: "other.md", name: "other.md" }],
          origins: [{ path: "other.md", seq: 2, date: 2000, role: "user", seqs: [2] }],
          links: [
            { seq: 2, date: 2000, role: "assistant", url: "https://shared.example", title: "Shared", count: 2, seqs: [1, 2] },
          ],
          messageCount: 2,
          messageSeqs: [1, 2],
        }),
        fileMetadata: () => [{ path: "other.md", size: 10, modified: 1000 }],
      },
    });

    // Auto-switches from Files (0 matches for seq 1) to Links and displays Shared because seqs includes 1!
    await slot.findByText("Message #1");
    await slot.findByText("Shared");

    // User manually switches to empty Commands tab while still scoped to Message #1.
    fireEvent.click(slot.getByRole("tab", { name: /Commands/i }));
    await slot.findByText("No commands in message #1");

    // Repeated Show materials for the SAME seq=1 re-auto-selects Links!
    act(() => {
      requestMaterialsTarget("thr_1", { messageSeq: 1 });
    });
    await slot.findByText("Shared");

    // Transition from Thread Info (view + messageSeq: null) clears Message #1 scope!
    act(() => {
      requestMaterialsTarget("thr_1", { view: "files", messageSeq: null });
    });
    await slot.findByText("other.md");
    expect(slot.queryByText("Message #1")).toBeNull();
  });

  it("avoids redundant fileMetadata calls on history-only updates, refreshes on storageVersion bump, and aborts late findFileOrigin on unmount", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const metadataInputs: string[][] = [];
    let storageVersion = 0;
    let linkCount = 1;
    let capturedSignal: AbortSignal | undefined;
    let resolveOrigin!: (value: unknown) => void;

    const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
      experimental_rpcContract: materialsRpc,
      rpc: {
        listMaterials: () => makeSnapshot({
          files: [{ path: "one.md", name: "one.md" }],
          storageVersion,
          links: Array.from({ length: linkCount }, (_, i) => ({
            seq: i + 1,
            date: (i + 1) * 1000,
            role: "assistant" as const,
            url: `https://link-${i + 1}.example`,
            title: `Link ${i + 1}`,
            count: 1,
            seqs: [i + 1],
          })),
          hasMore: true,
          messageCount: 10,
        }),
        fileMetadata: (input: unknown) => {
          const { paths } = input as { paths: string[] };
          metadataInputs.push([...paths]);
          return paths.map(path => ({ path, size: 10, modified: 1700000000000 }));
        },
      },
      sdk: {
        plugins: {
          callRpc: vi.fn((args: { signal?: AbortSignal }) => {
            capturedSignal = args.signal;
            return new Promise(resolve => { resolveOrigin = resolve; });
          }) as never,
        },
      },
    });

    await slot.findByText("one.md");
    await waitFor(() => expect(metadataInputs).toEqual([["one.md"]]));

    // History-only invalidation (same files, same storageVersion) must NOT re-call fileMetadata!
    linkCount = 2;
    await slot.behavior.experimental_invalidateRpc(["thread-materials:thr_1"]);
    await waitFor(() => expect(slot.getByRole("tab", { name: /Links/i }).textContent).toContain("2"));
    expect(metadataInputs).toEqual([["one.md"]]);

    // Storage-changed invalidation (storageVersion bumped, same file paths) DOES refresh fileMetadata!
    storageVersion = 1;
    await slot.behavior.experimental_invalidateRpc(["thread-materials:thr_1"]);
    await waitFor(() => expect(metadataInputs).toEqual([["one.md"], ["one.md"]]));

    // Start findFileOrigin via ⋯ menu, then unmount panel BEFORE response arrives -> AbortSignal fires & 0 stale navigate calls!
    const menuTrigger = slot.getByLabelText("Actions for one.md");
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);
    const goItem = await waitFor(() => {
      const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      const found = items.find(el => el.textContent === "Go to message");
      if (!found) throw new Error("waiting for Go to message item");
      return found;
    });
    fireEvent.click(goItem);
    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal!.aborted).toBe(false);

    // Unmount (user switched to another thread) -> aborts in-flight RPC!
    cleanup();
    expect(capturedSignal!.aborted).toBe(true);

    // Even if server promise resolves late, navigate.toThread must NOT be called!
    await act(async () => {
      resolveOrigin({ origin: { seq: 42, date: 42000, role: "user" }, status: "found" });
      await Promise.resolve();
    });
    expect(slot.inspection.navigateCalls).toHaveLength(0);
  });

  it("shows non-double-counted tooltip in Context Card/Banner and Partial indicator + scope reset in Thread Info", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const item = app.threadContextItems[0]!;
    const infoSection = app.threadInfoSections[0]!;
    if (!item.card || item.card.kind !== "row" || !item.banner) {
      throw new Error("Expected card row and banner");
    }

    const openTab = vi.fn(() => true);
    const snapshot = makeSnapshot({
      files: [
        { path: "reports/q4.md", name: "q4.md" },
        { path: "chart.png", name: "chart.png" },
      ],
      links: [{ seq: 1, date: 1000, role: "assistant", url: "https://getbb.app", title: "BB", count: 1, seqs: [1] }],
      commands: [{ seq: 1, date: 1000, role: "assistant", language: "bash", shell: "posix", index: 0, code: "ls" }],
      historyTruncated: true,
      messageCount: 50,
      messageSeqs: [1],
    });

    const cardSlot = renderSlot(
      { component: item.card.component },
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      {
        experimental_rpcContract: materialsRpc,
        rpc: { listMaterials: () => snapshot },
        experimental_panel: { openTab },
      },
    );
    const cardRow = await cardSlot.findByTestId("bb-thread-context-card-row");
    expect(cardRow.textContent).toContain("Materials");
    expect(cardRow.textContent).toContain("4+");
    // Tooltip groups storage image inside files ("2 files (1 image)") instead of double-counting!
    expect(cardRow.getAttribute("title")).toBe("Open Thread Materials (2 files (1 image), 1 link, 1 command; partial index)");
    fireEvent.click(cardRow);
    expect(openTab).toHaveBeenCalledTimes(1);
    cleanup();

    const infoSlot = renderSlot(
      { component: infoSection.component },
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      {
        experimental_rpcContract: materialsRpc,
        rpc: { listMaterials: () => snapshot },
        experimental_panel: { openTab },
      },
    );
    await infoSlot.findByText("q4.md");
    expect(infoSlot.getByText("Partial")).not.toBeNull();
    expect(infoSlot.getByText("Images")).not.toBeNull();
    expect(infoSlot.getByText("Links")).not.toBeNull();
    expect(infoSlot.getByText("Commands")).not.toBeNull();
    fireEvent.click(infoSlot.getByRole("button", { name: "Open" }));
    expect(openTab).toHaveBeenCalledTimes(2);
  });

  it("keeps Links usable on storageError, shows historyTruncated limit notice, and closes ContextMenu locally on Download and Open link", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const escapeSpy = vi.fn();
    document.addEventListener("keydown", escapeSpy);

    try {
      const slot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
        experimental_rpcContract: materialsRpc,
        rpc: {
          listMaterials: () => makeSnapshot({
            storageError: true,
            historyTruncated: true,
            hasMore: false,
            messageCount: 50,
            links: [{
              seq: 5,
              date: 5000,
              role: "assistant",
              url: "https://keep-working.example",
              title: "Keep Working",
              count: 1,
              seqs: [5],
            }],
            messageSeqs: [5],
          }),
        },
      });

      // Files tab reports storage error without hiding Links!
      await slot.findByText("Couldn't list thread storage files");
      expect(slot.getByText("Indexed latest 50 messages (limit reached)")).not.toBeNull();

      // Links tab still works cleanly and right-click Open link closes menu locally without document Escape.
      fireEvent.click(slot.getByRole("tab", { name: /Links/i }));
      await slot.findByText("Keep Working");
      const linkArticle = slot.getByText("Keep Working").closest("article")!;
      fireEvent.contextMenu(linkArticle);
      const openLinkItem = await waitFor(() => {
        const items = Array.from(document.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]'));
        const found = items.find(el => el.textContent === "Open link");
        if (!found) throw new Error("waiting for Open link item");
        return found;
      });
      escapeSpy.mockClear();
      fireEvent.click(openLinkItem);
      await waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0));
      expect(escapeSpy).not.toHaveBeenCalled();

      cleanup();

      // ContextMenu Download on a file also closes locally without firing global Escape.
      const fileSlot = renderSlot(threadTabSlot(app), { threadId: "thr_1", environment: null }, {
        experimental_rpcContract: materialsRpc,
        rpc: {
          listMaterials: () => makeSnapshot({
            files: [{ path: "doc.md", name: "doc.md" }],
          }),
          fileMetadata: () => [{ path: "doc.md", size: 100, modified: 1700000000000 }],
        },
      });
      await fileSlot.findByText("doc.md");
      const fileRow = fileSlot.getByText("doc.md").closest(".tm-file-row")!;
      fireEvent.contextMenu(fileRow);
      const dlItem = await waitFor(() => {
        const el = document.querySelector<HTMLAnchorElement>('a[download="doc.md"]');
        if (!el) throw new Error("waiting for context Download item");
        return el;
      });
      escapeSpy.mockClear();
      fireEvent.click(dlItem);
      await waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0));
      expect(escapeSpy).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", escapeSpy);
    }
  });
});
