import { describe, expect, it } from "vitest";
import {
  attachmentImages,
  extension,
  mergeHistoryPage,
  messageCommands,
  prependOlderPage,
  readHeadHistory,
  storageOrigins,
  threadLinks,
  threadMessages,
  type HistoryCursor,
  type HistoryState,
} from "./materials.js";
import { isServicePath, isWindowsRoot, relativeFilePath } from "./paths.js";

describe("paths", () => {
  it("accepts valid POSIX names including colons while rejecting drive roots and traversal", () => {
    expect(relativeFilePath("a:b.md")).toBe("a:b.md");
    expect(relativeFilePath("2026-12-05T18:00:00.log")).toBe("2026-12-05T18:00:00.log");
    expect(relativeFilePath(" report.md")).toBe(" report.md");
    expect(relativeFilePath("nested/file.txt")).toBe("nested/file.txt");

    expect(relativeFilePath("C:/Windows/win.ini")).toBeNull();
    expect(relativeFilePath("C:\\Windows\\win.ini")).toBeNull();
    expect(relativeFilePath("a:b.md", { windows: true })).toBeNull();
    expect(relativeFilePath("C:foo.txt", { windows: true })).toBeNull();
    expect(relativeFilePath("../secret.txt")).toBeNull();
    expect(relativeFilePath("./secret.txt")).toBeNull();
    expect(relativeFilePath("/abs/file.txt")).toBeNull();
    expect(relativeFilePath("bad\u0000name.txt")).toBeNull();
  });

  it("identifies Windows roots and excluded service paths", () => {
    expect(isWindowsRoot("C:\\Users\\dev\\storage")).toBe(true);
    expect(isWindowsRoot("\\\\server\\share\\storage")).toBe(true);
    expect(isWindowsRoot("/Users/dev/storage")).toBe(false);

    expect(isServicePath("npm-cache/foo.json")).toBe(true);
    expect(isServicePath("sub/node_modules/pkg/index.js")).toBe(true);
    expect(isServicePath(".claude/worktrees/branch/file.ts")).toBe(true);
    expect(isServicePath("reports/summary.md")).toBe(false);
  });

  it("extracts extensions without misclassifying dotfiles", () => {
    expect(extension(".gitignore")).toBe("");
    expect(extension("report.PDF")).toBe("pdf");
    expect(extension("file.-")).toBe("-");
    expect(extension("README")).toBe("");
  });
});

describe("history merge and bridging", () => {
  const makeMsg = (seq: number, text = `msg ${seq}`) =>
    threadMessages([{
      kind: "conversation",
      threadId: "t1",
      role: "assistant",
      messageSeq: seq,
      text,
      createdAt: seq * 1000,
    }], "t1")[0]!;

  it("preserves loaded history and cursor when the top slice has no conversation rows", () => {
    const prev: HistoryState = {
      messages: [makeMsg(1), makeMsg(2)],
      cursor: { anchorId: "a1", anchorSeq: 1 },
    };
    const emptyTop: HistoryState = {
      messages: [],
      cursor: { anchorId: "a20", anchorSeq: 20 },
    };
    expect(mergeHistoryPage(prev, emptyTop)).toEqual(prev);
  });

  it("merges overlapping head pages while keeping the older cursor", () => {
    const prev: HistoryState = {
      messages: [makeMsg(1), makeMsg(2), makeMsg(3)],
      cursor: { anchorId: "a0", anchorSeq: 0 },
    };
    const head: HistoryState = {
      messages: [makeMsg(3, "updated 3"), makeMsg(4)],
      cursor: { anchorId: "a2", anchorSeq: 2 },
    };
    const merged = mergeHistoryPage(prev, head);
    expect(merged.messages.map(m => m.seq)).toEqual([1, 2, 3, 4]);
    expect(merged.cursor).toEqual(prev.cursor);
  });

  it("bridges a gap larger than 20 segments before merging", async () => {
    const prev: HistoryState = {
      messages: [makeMsg(1), makeMsg(2)],
      cursor: null,
    };
    const pages = new Map<string | null, HistoryState>([
      [null, { messages: [makeMsg(5), makeMsg(6)], cursor: { anchorId: "c4", anchorSeq: 4 } }],
      ["c4", { messages: [makeMsg(3), makeMsg(4)], cursor: { anchorId: "c2", anchorSeq: 2 } }],
      ["c2", { messages: [makeMsg(1), makeMsg(2)], cursor: null }],
    ]);
    const calls: (HistoryCursor | null)[] = [];
    const bridged = await readHeadHistory(async cursor => {
      calls.push(cursor);
      return pages.get(cursor?.anchorId ?? null)!;
    }, prev);
    const merged = mergeHistoryPage(prev, bridged);
    expect(calls.map(c => c?.anchorId ?? null)).toEqual([null, "c4", "c2"]);
    expect(merged.messages.map(m => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(merged.cursor).toBeNull();
  });

  it("bridges an empty tool-only top page without losing loaded messages", async () => {
    const prev: HistoryState = {
      messages: [makeMsg(1), makeMsg(2)],
      cursor: { anchorId: "c0", anchorSeq: 0 },
    };
    const pages = new Map<string | null, HistoryState>([
      [null, { messages: [], cursor: { anchorId: "c2", anchorSeq: 2 } }],
      ["c2", { messages: [makeMsg(2)], cursor: { anchorId: "c1", anchorSeq: 1 } }],
    ]);
    const bridged = await readHeadHistory(async cursor => pages.get(cursor?.anchorId ?? null)!, prev);
    const merged = mergeHistoryPage(prev, bridged);
    expect(merged.messages.map(m => m.seq)).toEqual([1, 2]);
    expect(merged.cursor).toEqual(prev.cursor);
  });

  it("stops cursor progression when older page repeats the same cursor", () => {
    const cur: HistoryCursor = { anchorId: "same", anchorSeq: 5 };
    const next = prependOlderPage(
      { messages: [makeMsg(6)], cursor: cur },
      { messages: [makeMsg(5)], cursor: cur },
      cur,
    );
    expect(next.messages.map(m => m.seq)).toEqual([5, 6]);
    expect(next.cursor).toBeNull();
  });
});

describe("threadMessages and storageOrigins", () => {
  const root = "/Users/dev/.bb/thread-storage/t1";

  it("does not bind a work row to an unrelated turn when its own turn has no anchor on the page", () => {
    const messages = threadMessages([
      {
        kind: "turn",
        threadId: "t1",
        turnId: "turn-1",
        createdAt: 1000,
        children: [
          {
            kind: "work",
            workKind: "file-change",
            threadId: "t1",
            turnId: "turn-1",
            createdAt: 1001,
            change: { path: `${root}/report.md` },
          },
        ],
      },
      {
        kind: "turn",
        threadId: "t1",
        turnId: "turn-2",
        createdAt: 2000,
        children: [
          {
            kind: "conversation",
            threadId: "t1",
            turnId: "turn-2",
            role: "assistant",
            messageSeq: 20,
            text: "Unrelated topic.",
            createdAt: 2001,
          },
        ],
      },
    ], "t1");

    const origins = storageOrigins(messages, new Set(["report.md"]), root, "t1", "https://bb.example");
    expect(origins.get("report.md")).toBeUndefined();
  });

  it("rejects external-origin URLs and recognizes ${BB_THREAD_STORAGE} shell paths", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 10,
        text: "Attached file",
        createdAt: 1000,
        attachments: {
          localFilePaths: [`${root}/report.md`],
          localImagePaths: [],
        },
      },
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 20,
        text: "Evil link: https://evil.example/api/v1/threads/t1/thread-storage/files/report.md",
        createdAt: 2000,
      },
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 30,
        text: "```bash\ncp x ${BB_THREAD_STORAGE}/nested/image.png\n```",
        createdAt: 3000,
      },
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 40,
        text: "Same origin: https://bb.example/api/v1/threads/t1/thread-storage/files/same.txt",
        createdAt: 4000,
      },
    ], "t1");

    const files = new Set(["report.md", "nested/image.png", "same.txt"]);
    const origins = storageOrigins(messages, files, root, "t1", ["https://bb.example", "http://127.0.0.1:38886"]);
    expect(origins.get("report.md")?.seq).toBe(10);
    expect(origins.get("report.md")?.seqs).toEqual([10]);
    expect(origins.get("nested/image.png")?.seq).toBe(30);
    expect(origins.get("same.txt")?.seq).toBe(40);
  });

  it("tracks all mention seqs for repeated storage files and attachment images while keeping latest origin", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 1,
        text: "Uploaded report.md",
        createdAt: 1000,
        attachments: {
          localFilePaths: [`${root}/report.md`],
          localImagePaths: ["/Users/dev/Desktop/shot.png"],
        },
      },
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 4,
        text: "Updated `report.md`",
        createdAt: 4000,
        attachments: {
          localFilePaths: [],
          localImagePaths: ["/Users/dev/Desktop/shot.png"],
        },
      },
    ], "t1");

    const origins = storageOrigins(messages, new Set(["report.md"]), root, "t1", ["https://bb.example"]);
    expect(origins.get("report.md")).toEqual({
      seq: 4,
      date: 4000,
      role: "assistant",
      seqs: [1, 4],
    });

    const imgs = attachmentImages(messages, "proj_1", "t1", new Set(["report.md"]), root);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toMatchObject({
      name: "shot.png",
      seq: 4,
      seqs: [1, 4],
    });
  });

  it("keeps leading whitespace distinct on structured attachments and requires explicit paths for duplicate basenames", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 5,
        text: "Check report.md",
        createdAt: 500,
        attachments: {
          localFilePaths: [`${root}/ report.md`],
          localImagePaths: [],
        },
        mentions: [{ resource: { kind: "path", source: "thread-storage", path: "b/dup.md" } }],
      },
    ], "t1");

    const files = new Set(["report.md", " report.md", "a/dup.md", "b/dup.md"]);
    const origins = storageOrigins(messages, files, root, "t1", "https://bb.example");
    expect(origins.get(" report.md")?.seq).toBe(5);
    expect(origins.get("a/dup.md")).toBeUndefined();
    expect(origins.get("b/dup.md")?.seq).toBe(5);

    const withoutSpaced = storageOrigins(
      threadMessages([{
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 6,
        text: "no text mention",
        createdAt: 600,
        attachments: { localFilePaths: [`${root}/ report.md`], localImagePaths: [] },
      }], "t1"),
      new Set(["report.md"]),
      root,
      "t1",
      "https://bb.example",
    );
    expect(withoutSpaced.get("report.md")).toBeUndefined();
  });

  it("produces identical Go-to-message targets between incremental page search and full loaded history", () => {
    const page1 = threadMessages([
      {
        kind: "turn",
        threadId: "t1",
        turnId: "turn-2",
        createdAt: 2000,
        children: [
          {
            kind: "work",
            workKind: "file-read",
            threadId: "t1",
            turnId: "turn-2",
            createdAt: 2001,
            path: `${root}/chart.png`,
          },
          {
            kind: "conversation",
            threadId: "t1",
            turnId: "turn-2",
            role: "assistant",
            messageSeq: 20,
            text: "Reviewed the chart.",
            createdAt: 2002,
          },
        ],
      },
    ], "t1");
    const page2 = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 10,
        text: "Uploaded chart",
        createdAt: 1000,
        attachments: { localFilePaths: [], localImagePaths: [`${root}/chart.png`] },
      },
    ], "t1");

    const files = new Set(["chart.png"]);
    const firstMatchOnIncremental = storageOrigins(page1, files, root, "t1").get("chart.png");
    const fullHistoryMatch = storageOrigins([...page2, ...page1], files, root, "t1").get("chart.png");
    expect(firstMatchOnIncremental?.seq).toBe(20);
    expect(fullHistoryMatch?.seq).toBe(firstMatchOnIncremental?.seq);
  });
});

describe("links, commands, and attachment images", () => {
  it("deduplicates links across messages while keeping latest seq and best title", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 1,
        text: "See [BB Docs](https://getbb.app/docs)",
        createdAt: 1000,
      },
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 2,
        text: "Checked https://getbb.app/docs again",
        createdAt: 2000,
      },
    ], "t1");

    const links = threadLinks(messages);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      url: "https://getbb.app/docs",
      title: "BB Docs",
      seq: 2,
      role: "assistant",
      count: 2,
      seqs: [1, 2],
    });
  });

  it("detects powershell and cmd prompts inside console and shell-session blocks", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 1,
        createdAt: 1000,
        text: [
          "```console",
          "PS C:\\app> Get-ChildItem",
          "Directory: C:\\app",
          "```",
          "```shell-session",
          "C:\\app> dir /b",
          "file.txt",
          "```",
          "```console",
          "$ ls -la",
          "total 0",
          "```",
        ].join("\n"),
      },
    ], "t1");

    const cmds = messageCommands(messages[0]!);
    expect(cmds.map(cmd => ({ language: cmd.language, shell: cmd.shell, source: cmd.source, code: cmd.code }))).toEqual([
      { language: "console", shell: "powershell", source: "suggested", code: "Get-ChildItem" },
      { language: "shell-session", shell: "cmd", source: "suggested", code: "dir /b" },
      { language: "console", shell: "posix", source: "suggested", code: "ls -la" },
    ]);
  });

  it("extracts executed commands from command work rows with shell inference, exit codes, and same-turn safety", () => {
    const messages = threadMessages([
      {
        kind: "turn",
        threadId: "t1",
        turnId: "turn-orphan",
        createdAt: 500,
        children: [
          {
            kind: "work",
            workKind: "command",
            threadId: "t1",
            turnId: "turn-orphan",
            createdAt: 501,
            command: "rm -rf /should-not-bind",
            status: "completed",
            exitCode: 0,
          },
        ],
      },
      {
        kind: "turn",
        threadId: "t1",
        turnId: "turn-1",
        createdAt: 1000,
        children: [
          {
            kind: "work",
            workKind: "command",
            threadId: "t1",
            turnId: "turn-1",
            createdAt: 1001,
            command: "npm test",
            status: "error",
            exitCode: 1,
            description: "Run Vitest suite",
          },
          {
            kind: "work",
            workKind: "command",
            threadId: "t1",
            turnId: "turn-1",
            createdAt: 1002,
            command: "Get-ChildItem -Recurse",
            status: "completed",
            exitCode: 0,
          },
          {
            kind: "work",
            workKind: "command",
            threadId: "t1",
            turnId: "turn-1",
            createdAt: 1003,
            command: "dir /b",
            cwd: "C:\\workspace\\app",
            status: "completed",
            exitCode: 0,
          },
          {
            kind: "conversation",
            threadId: "t1",
            turnId: "turn-1",
            role: "assistant",
            messageSeq: 10,
            text: "Try:\n```bash\nnpm run build\n```",
            createdAt: 1004,
          },
        ],
      },
    ], "t1");

    expect(messages).toHaveLength(1);
    const cmds = messageCommands(messages[0]!);
    expect(cmds).toEqual([
      expect.objectContaining({
        seq: 10,
        code: "npm run build",
        language: "bash",
        shell: "posix",
        source: "suggested",
        index: 0,
      }),
      expect.objectContaining({
        seq: 10,
        code: "npm test",
        language: "bash",
        shell: "posix",
        source: "executed",
        status: "error",
        exitCode: 1,
        description: "Run Vitest suite",
        index: 1,
      }),
      expect.objectContaining({
        seq: 10,
        code: "Get-ChildItem -Recurse",
        language: "powershell",
        shell: "powershell",
        source: "executed",
        status: "completed",
        exitCode: 0,
        index: 2,
      }),
      expect.objectContaining({
        seq: 10,
        code: "dir /b",
        language: "cmd",
        shell: "cmd",
        source: "executed",
        status: "completed",
        exitCode: 0,
        index: 3,
      }),
    ]);
  });

  it("ignores executed command rows that were denied or are still waiting for approval", () => {
    const messages = threadMessages([
      {
        kind: "work",
        workKind: "command",
        threadId: "t1",
        turnId: "turn-approve",
        createdAt: 1001,
        command: "rm -rf /tmp/danger",
        status: "error",
        approvalStatus: "denied",
        exitCode: null,
      },
      {
        kind: "work",
        workKind: "command",
        threadId: "t1",
        turnId: "turn-approve",
        createdAt: 1002,
        command: "sudo reboot",
        status: "pending",
        approvalStatus: "waiting_for_approval",
        exitCode: null,
      },
      {
        kind: "work",
        workKind: "command",
        threadId: "t1",
        turnId: "turn-approve",
        createdAt: 1003,
        command: "npm test",
        status: "completed",
        approvalStatus: null,
        exitCode: 0,
      },
      {
        kind: "conversation",
        threadId: "t1",
        turnId: "turn-approve",
        role: "assistant",
        messageSeq: 1,
        text: "Done.",
        createdAt: 1004,
      },
    ], "t1");

    expect(messages).toHaveLength(1);
    const cmds = messageCommands(messages[0]!);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({
      code: "npm test",
      source: "executed",
      status: "completed",
      exitCode: 0,
    });
  });

  it("preserves multiline shell continuations when stripping prompts", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "assistant",
        messageSeq: 1,
        createdAt: 1000,
        text: [
          "```bash",
          "$ printf '%s\\n' \\",
          "  \"hello world\"",
          "hello world",
          "$ echo \"a\\\\\"",
          "a\\",
          "```",
          "```pwsh",
          "PS C:\\app> Get-ChildItem `",
          "  -Recurse",
          "```",
          "```cmd",
          "C:\\app> echo foo ^",
          "  bar",
          "```",
          "```console",
          "$ curl \\",
          "> https://example.com",
          "ok",
          "```",
        ].join("\n"),
      },
    ], "t1");

    const cmds = messageCommands(messages[0]!);
    expect(cmds).toHaveLength(4);
    expect(cmds[0]!.code).toBe("printf '%s\\n' \\\n  \"hello world\"\necho \"a\\\\\"");
    expect(cmds[1]!.code).toBe("Get-ChildItem `\n  -Recurse");
    expect(cmds[2]!.code).toBe("echo foo ^\n  bar");
    expect(cmds[3]!.code).toBe("curl \\\nhttps://example.com");
  });

  it("supports Windows UNC, drive, and POSIX attachment images while deduplicating storage files", () => {
    const messages = threadMessages([
      {
        kind: "conversation",
        threadId: "t1",
        role: "user",
        messageSeq: 1,
        text: "Images",
        createdAt: 1000,
        attachments: {
          localFilePaths: [],
          localImagePaths: [
            "\\\\server\\share\\shots\\unc.png",
            "C:\\Users\\me\\storage\\InStorage.PNG",
            "C:\\Users\\me\\desktop\\win.jpg",
          ],
        },
      },
    ], "t1");

    const imgs = attachmentImages(
      messages,
      "proj_1",
      "t1",
      new Set(["instorage.png"]),
      "C:\\Users\\me\\storage",
    );
    expect(imgs.map(img => ({ name: img.name, url: img.url }))).toEqual([
      { name: "unc.png", url: "/api/v1/threads/t1/host-files/%5C%5Cserver/share/shots/unc.png" },
      { name: "win.jpg", url: "/api/v1/threads/t1/host-files/C%3A/Users/me/desktop/win.jpg" },
    ]);
  });
});
