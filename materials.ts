import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { extension, imageFormats, isServicePath, isWindowsRoot, relativeFilePath, storageImageUrl } from "./paths.js";

export { extension, imageFormats, storageImageUrl };

export interface MessageOrigin {
  seq: number;
  date: number;
  role: "user" | "assistant";
}

export interface ThreadLink extends MessageOrigin {
  url: string;
  title: string;
}

export interface AggregatedThreadLink extends ThreadLink {
  count: number;
  seqs: number[];
}

export interface FileOriginEntry extends MessageOrigin {
  seqs: number[];
}

export interface HistoryCursor {
  anchorId: string;
  anchorSeq: number;
}

export interface HistoryState {
  messages: ThreadMessage[];
  cursor: HistoryCursor | null;
}

export function sameCursor(a: HistoryCursor | null, b: HistoryCursor | null): boolean {
  return a !== null && b !== null && a.anchorId === b.anchorId && a.anchorSeq === b.anchorSeq;
}

export function historySeqBounds(messages: readonly ThreadMessage[]): { min: number; max: number } | null {
  if (!messages.length) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const message of messages) {
    if (message.seq < min) min = message.seq;
    if (message.seq > max) max = message.seq;
  }
  return { min, max };
}

export function prependOlderPage(current: HistoryState, older: HistoryState, requestedCursor: HistoryCursor): HistoryState {
  const merged = new Map<number, ThreadMessage>();
  for (const message of older.messages) merged.set(message.seq, message);
  for (const message of current.messages) merged.set(message.seq, message);
  const cursor = sameCursor(older.cursor, requestedCursor) ? null : older.cursor;
  return { messages: [...merged.values()], cursor };
}

export function mergeHistoryPage(prev: HistoryState | null, page: HistoryState): HistoryState {
  if (!prev || !prev.messages.length) return page;
  if (!page.messages.length) return prev;
  const prevBounds = historySeqBounds(prev.messages)!;
  const pageBounds = historySeqBounds(page.messages)!;
  if (prevBounds.max < pageBounds.min) return page;
  return {
    messages: [...prev.messages.filter(message => message.seq < pageBounds.min), ...page.messages],
    cursor: prev.cursor,
  };
}

export async function readHeadHistory(
  fetchPage: (cursor: HistoryCursor | null) => Promise<HistoryState>,
  prev: HistoryState | null,
  signal?: AbortSignal,
  maxBridgePages = 10,
): Promise<HistoryState> {
  let head = await fetchPage(null);
  if (signal?.aborted || !prev?.messages.length) return head;
  const prevMax = historySeqBounds(prev.messages)!.max;
  let steps = 0;
  while (head.cursor && steps < maxBridgePages) {
    const bounds = historySeqBounds(head.messages);
    if (bounds && bounds.min <= prevMax) break;
    const cursor = head.cursor;
    const older = await fetchPage(cursor);
    if (signal?.aborted) return head;
    head = prependOlderPage(head, older, cursor);
    steps += 1;
  }
  return head;
}

interface ConversationAttachments {
  imageUrls?: string[];
  localFileDetails?: { path: string }[];
  localImagePaths: string[];
  localFilePaths: string[];
}

interface MessageMention {
  resource?: {
    kind?: string;
    path?: string;
    source?: string;
  };
}

interface HistoryRow {
  kind: string;
  threadId: string;
  turnId?: string | null;
  role?: "user" | "assistant";
  initiator?: string;
  messageSeq?: number;
  text?: string;
  createdAt: number;
  attachments?: ConversationAttachments | null;
  mentions?: MessageMention[] | null;
  workKind?: string;
  path?: string | null;
  cmd?: string | null;
  command?: string;
  status?: string | null;
  approvalStatus?: string | null;
  exitCode?: number | null;
  cwd?: string | null;
  description?: string | null;
  change?: { path?: string; movePath?: string | null } | null;
  activityIntents?: readonly { type?: string; path?: string | null }[] | null;
  toolArgs?: unknown;
  payload?: unknown;
  children?: HistoryRow[] | null;
  childRows?: HistoryRow[] | null;
}

export type CommandSource = "suggested" | "executed";
export type CommandStatus = "completed" | "error" | "interrupted" | "pending";

interface ExecutedCommandRecord {
  code: string;
  date: number;
  cwd: string | null;
  exitCode: number | null;
  status?: CommandStatus;
  description: string | null;
}

export interface ThreadMessage extends MessageOrigin {
  content: MarkdownNode;
  attachments: ConversationAttachments | null;
  storageMentionPaths?: string[];
  workWriteRefs?: string[];
  workReadRefs?: string[];
  executedCommands?: ExecutedCommandRecord[];
}

function collectJsonStrings(value: unknown, output: string[], depth = 0): void {
  if (depth > 4 || output.length >= 64 || value == null) return;
  if (typeof value === "string") {
    if (value.length > 0 && value.length <= 4096) output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, output, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectJsonStrings(entry, output, depth + 1);
    }
  }
}

function extractWorkRefs(row: HistoryRow): { write: string[]; read: string[] } {
  const write: string[] = [];
  const read: string[] = [];
  switch (row.workKind) {
    case "file-change":
      if (row.change?.path) write.push(row.change.path);
      if (row.change?.movePath) write.push(row.change.movePath);
      break;
    case "image-generation":
      if (row.path) write.push(row.path);
      break;
    case "command":
      if (row.command) write.push(row.command);
      for (const intent of row.activityIntents ?? []) {
        if (intent.path) read.push(intent.path);
      }
      break;
    case "tool":
      collectJsonStrings(row.toolArgs, write);
      break;
    case "extension":
      collectJsonStrings(row.payload, write);
      break;
    case "file-read":
      if (row.path) read.push(row.path);
      if (row.cmd) read.push(row.cmd);
      break;
    case "image-view":
      if (row.path) read.push(row.path);
      break;
  }
  return { write, read };
}

function flattenHistoryRows(rows: HistoryRow[], threadId: string, inheritedTurnId: string | null = null): { row: HistoryRow; turnId: string | null }[] {
  const flat: { row: HistoryRow; turnId: string | null }[] = [];
  for (const row of rows) {
    if (row.threadId !== threadId) continue;
    const turnId = row.turnId ?? inheritedTurnId;
    if (row.kind === "turn") {
      flat.push(...flattenHistoryRows(row.children ?? [], threadId, turnId));
      continue;
    }
    flat.push({ row, turnId });
    if (row.kind === "work" && row.childRows?.length) {
      flat.push(...flattenHistoryRows(row.childRows, threadId, turnId));
    }
  }
  return flat;
}

export function threadMessages(rows: HistoryRow[], threadId: string): ThreadMessage[] {
  const flat = flattenHistoryRows(rows, threadId);
  const messages: ThreadMessage[] = [];
  const messageAtFlatIndex = new Map<number, { message: ThreadMessage; turnId: string | null }>();
  const turnMessages = new Map<string, { index: number; message: ThreadMessage }[]>();

  for (let index = 0; index < flat.length; index += 1) {
    const { row, turnId } = flat[index]!;
    if (row.kind !== "conversation" || row.messageSeq === undefined || row.text === undefined) continue;
    if (row.role !== "assistant" && !(row.role === "user" && (row.initiator === "user" || row.initiator === undefined))) continue;
    const storageMentionPaths: string[] = [];
    for (const mention of row.mentions ?? []) {
      const resource = mention.resource;
      if (resource?.path && ((resource.kind === "path" && resource.source === "thread-storage") || resource.kind === "attachment")) {
        storageMentionPaths.push(resource.path);
      }
    }
    const message: ThreadMessage = {
      seq: row.messageSeq,
      date: row.createdAt,
      role: row.role,
      content: markdown.parse(row.text),
      attachments: row.attachments ?? null,
      ...(storageMentionPaths.length ? { storageMentionPaths } : {}),
    };
    messages.push(message);
    messageAtFlatIndex.set(index, { message, turnId });
    if (turnId) {
      const list = turnMessages.get(turnId) ?? [];
      list.push({ index, message });
      turnMessages.set(turnId, list);
    }
  }

  for (let index = 0; index < flat.length; index += 1) {
    const { row, turnId } = flat[index]!;
    if (row.kind !== "work") continue;
    const refs = extractWorkRefs(row);
    const execCode = row.workKind === "command" &&
      row.approvalStatus !== "denied" &&
      row.approvalStatus !== "waiting_for_approval"
      ? row.command?.trim() ?? ""
      : "";
    if (!refs.write.length && !refs.read.length && !execCode) continue;
    let target: ThreadMessage | undefined;
    if (turnId) {
      const candidates = turnMessages.get(turnId);
      if (!candidates?.length) continue;
      target = candidates.find(item => item.index > index && item.message.role === "assistant")?.message;
      if (!target) {
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
          if (candidates[i]!.message.role === "assistant") {
            target = candidates[i]!.message;
            break;
          }
        }
      }
      if (!target) {
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
          if (candidates[i]!.index < index) {
            target = candidates[i]!.message;
            break;
          }
        }
      }
      target ??= candidates[0]?.message;
    } else {
      for (let cursor = index + 1; cursor < flat.length; cursor += 1) {
        const candidate = messageAtFlatIndex.get(cursor);
        if (candidate && candidate.turnId === null && candidate.message.role === "assistant") {
          target = candidate.message;
          break;
        }
      }
      if (!target) {
        for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
          const candidate = messageAtFlatIndex.get(cursor);
          if (candidate && candidate.turnId === null) {
            target = candidate.message;
            break;
          }
        }
      }
    }
    if (!target) continue;
    if (refs.write.length) (target.workWriteRefs ??= []).push(...refs.write);
    if (refs.read.length) (target.workReadRefs ??= []).push(...refs.read);
    if (execCode) {
      const status: CommandStatus | undefined =
        row.status === "completed" || row.status === "error" || row.status === "interrupted" || row.status === "pending"
          ? row.status
          : undefined;
      (target.executedCommands ??= []).push({
        code: execCode,
        date: row.createdAt,
        cwd: row.cwd ?? null,
        exitCode: typeof row.exitCode === "number" && Number.isInteger(row.exitCode) ? row.exitCode : null,
        ...(status ? { status } : {}),
        description: row.description?.trim() || null,
      });
    }
  }

  return messages;
}

const markdown = unified().use(remarkParse).use(remarkGfm);

interface MarkdownNode {
  type: string;
  url?: string;
  value?: string;
  identifier?: string;
  lang?: string | null;
  children?: MarkdownNode[];
}

function visit(node: MarkdownNode, callback: (node: MarkdownNode) => boolean | void): void {
  if (callback(node) === false) return;
  for (const child of node.children ?? []) visit(child, callback);
}

function nodeText(node: MarkdownNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join("");
}

function httpUrl(candidate: string): string | null {
  try {
    const url = new URL(candidate);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function messageLinks(message: ThreadMessage): ThreadLink[] {
  const definitions = linkDefinitions(message.content);
  const links = new Map<string, ThreadLink>();
  visit(message.content, node => {
    const candidate = node.type === "link" ? node.url
      : node.type === "linkReference" && node.identifier ? definitions.get(node.identifier) : undefined;
    const url = candidate && httpUrl(candidate);
    if (url && !links.has(url)) {
      links.set(url, { seq: message.seq, date: message.date, role: message.role, url, title: nodeText(node).trim() || url });
    }
  });
  return [...links.values()];
}

export function threadLinks(messages: readonly ThreadMessage[]): AggregatedThreadLink[] {
  const byUrl = new Map<string, { link: ThreadLink; count: number; seqs: Set<number> }>();
  for (const message of messages) {
    for (const link of messageLinks(message)) {
      const existing = byUrl.get(link.url);
      if (!existing) {
        byUrl.set(link.url, { link, count: 1, seqs: new Set([link.seq]) });
        continue;
      }
      existing.seqs.add(link.seq);
      existing.count += 1;
      const newer = link.seq >= existing.link.seq;
      const preferredTitle = newer
        ? (link.title !== link.url ? link.title : existing.link.title)
        : (existing.link.title !== existing.link.url ? existing.link.title : link.title);
      existing.link = {
        ...(newer ? link : existing.link),
        title: preferredTitle,
      };
    }
  }
  return [...byUrl.values()].map(({ link, count, seqs }) => ({
    ...link,
    count,
    seqs: [...seqs].sort((a, b) => a - b),
  }));
}

function linkDefinitions(tree: MarkdownNode): Map<string, string> {
  const definitions = new Map<string, string>();
  visit(tree, node => {
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  });
  return definitions;
}

const shellLanguages = new Set([
  "bash", "sh", "shell", "zsh", "fish", "shellscript", "terminal",
  "powershell", "pwsh", "ps1", "cmd", "bat", "batch",
]);
const transcriptLanguages = new Set(["console", "shell-session"]);
const shellPrompt = /^[ \t]*(?:[$%][ \t]+|PS(?: [^>]+)?>[ \t]*|[a-z]:[\\/][^>]*>[ \t]*)/iu;

export type ShellKind = "posix" | "powershell" | "cmd";

export interface ThreadCommand extends MessageOrigin {
  code: string;
  language: string;
  shell: ShellKind;
  source: CommandSource;
  exitCode?: number | null;
  status?: CommandStatus;
  description?: string | null;
  index: number;
}

function inferExecutedShell(command: string, cwd: string | null): { shell: ShellKind; language: string } {
  const trimmed = command.trimStart();
  if (/^(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/iu.test(trimmed)) {
    return { shell: "powershell", language: "powershell" };
  }
  if (/^cmd(?:\.exe)?\s+\/[ck]\b/iu.test(trimmed)) {
    return { shell: "cmd", language: "cmd" };
  }
  if (/^(?:Get|Set|Invoke|Test|New|Remove|Select|Write|Start|Stop|Import|Export|Format|Where|ForEach)-[A-Z][A-Za-z]+\b/u.test(trimmed)) {
    return { shell: "powershell", language: "powershell" };
  }
  if (cwd && isWindowsRoot(cwd) && /^(?:dir|type|copy|xcopy|robocopy|where|setx|cls)\b/iu.test(trimmed)) {
    return { shell: "cmd", language: "cmd" };
  }
  return { shell: "posix", language: "bash" };
}

function defaultShellForLanguage(language: string): ShellKind {
  if (language === "powershell" || language === "pwsh" || language === "ps1") return "powershell";
  if (language === "cmd" || language === "bat" || language === "batch") return "cmd";
  return "posix";
}

function hasLineContinuation(line: string, style: ShellKind): boolean {
  if (style === "powershell") return /`[ \t]*$/u.test(line);
  if (style === "cmd") return /\^[ \t]*$/u.test(line);
  return /(?:^|[^\\])(?:\\\\)*\\[ \t]*$/u.test(line);
}

function extractShellCommands(value: string, language: string, transcript: boolean): { code: string; shell: ShellKind } {
  const lines = value.split("\n");
  const firstLine = lines.find(line => line.trim()) ?? "";
  let style: ShellKind = defaultShellForLanguage(language);
  if (!transcript && !shellPrompt.test(firstLine)) return { code: value, shell: style };
  const extracted: string[] = [];
  let continuing = false;
  let detectedShell: ShellKind | null = null;
  for (const line of lines) {
    if (continuing) {
      const nextLine = transcript ? line.replace(/^[ \t]*>{1,2}[ \t]?/u, "") : line;
      extracted.push(nextLine);
      continuing = hasLineContinuation(nextLine, style);
      continue;
    }
    const match = shellPrompt.exec(line);
    if (!match) continue;
    const prefix = match[0].trimStart();
    if (/^ps/iu.test(prefix)) {
      style = "powershell";
      detectedShell ??= "powershell";
    } else if (/^[a-z]:/iu.test(prefix)) {
      style = "cmd";
      detectedShell ??= "cmd";
    } else {
      style = "posix";
      detectedShell ??= "posix";
    }
    const stripped = line.slice(match[0].length);
    extracted.push(stripped);
    continuing = hasLineContinuation(stripped, style);
  }
  return { code: extracted.join("\n"), shell: detectedShell ?? style };
}

export function messageCommands(message: ThreadMessage): ThreadCommand[] {
  const commands: ThreadCommand[] = [];
  if (message.role === "assistant") {
    visit(message.content, node => {
      if (node.type === "blockquote") return false;
      if (node.type !== "code" || !node.lang || !node.value) return;
      const language = node.lang.toLowerCase();
      const transcript = transcriptLanguages.has(language);
      if (!transcript && !shellLanguages.has(language)) return;
      const { code, shell } = extractShellCommands(node.value, language, transcript);
      if (code.trim()) {
        commands.push({
          seq: message.seq,
          date: message.date,
          role: message.role,
          code,
          language,
          shell,
          source: "suggested",
          index: commands.length,
        });
      }
    });
  }
  for (const exec of message.executedCommands ?? []) {
    const { shell, language } = inferExecutedShell(exec.code, exec.cwd);
    commands.push({
      seq: message.seq,
      date: exec.date || message.date,
      role: "assistant",
      code: exec.code,
      language,
      shell,
      source: "executed",
      exitCode: exec.exitCode,
      ...(exec.status ? { status: exec.status } : {}),
      ...(exec.description ? { description: exec.description } : {}),
      index: commands.length,
    });
  }
  return commands;
}

const mentionTokens = /"([^"\n]+)"|'([^'\n]+)'|«([^»\n]+)»|\$\{(?:env:)?BB_THREAD_STORAGE\}[\\/][^\s()[\]{}<>"'«»`|,;=]+|[^\s()[\]{}<>"'«»`|,;=]+/giu;

function parseAllowedOrigins(allowedOrigins?: string | readonly string[]): Set<string> {
  const list = allowedOrigins === undefined
    ? (typeof globalThis.location?.origin === "string" ? [globalThis.location.origin] : [])
    : typeof allowedOrigins === "string" ? [allowedOrigins] : allowedOrigins;
  const set = new Set<string>();
  for (const candidate of list) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") set.add(parsed.origin);
    } catch {
      // Ignore malformed origins.
    }
  }
  return set;
}

export function storageOrigins(
  messages: ThreadMessage[], files: Set<string>, storageRoot: string, threadId: string, allowedOrigins?: string | readonly string[],
): Map<string, FileOriginEntry> {
  const origins = new Map<string, { origin: MessageOrigin; seqs: Set<number> }>();
  if (!files.size) return new Map();
  const root = storagePrefix(storageRoot);
  const tildeRoot = root.replace(/^\/(?:Users|home)\/[^/]+\//u, "~/");
  const hasTildeRoot = tildeRoot !== root;
  const windows = isWindowsRoot(storageRoot);
  const caseInsensitive = windows;
  const key = (path: string) => pathKey(path, caseInsensitive);
  const knownPaths = new Map<string, string>();
  const byName = new Map<string, string | null>();
  for (const path of files) {
    knownPaths.set(key(path), path);
    const name = key(path.split("/").at(-1)!);
    byName.set(name, byName.has(name) ? null : path);
  }
  const fileRoute = storageImageUrl(threadId, "");
  const allowedOriginSet = parseAllowedOrigins(allowedOrigins);
  const storageVariable = /^(?:\$(?:env:)?BB_THREAD_STORAGE|\$\{(?:env:)?BB_THREAD_STORAGE\}|%BB_THREAD_STORAGE%)\//iu;

  function resolveMention(source: string, kind: "attachment" | "link" | "code" | "text" | "work"): string | undefined {
    let candidate = kind === "attachment" ? source : source.trim();
    if (!candidate) return undefined;
    if (/^https?:\/\//iu.test(candidate)) {
      try {
        const parsed = new URL(candidate);
        if (!allowedOriginSet.has(parsed.origin) || !parsed.pathname.startsWith(fileRoute)) {
          return undefined;
        }
        candidate = parsed.pathname;
      } catch {
        return undefined;
      }
    }
    let fromFileRoute = false;
    if (candidate.startsWith(fileRoute)) {
      const stripped = candidate.slice(fileRoute.length).replace(/[?#].*$/u, "");
      try {
        candidate = decodeURIComponent(stripped);
        fromFileRoute = true;
      } catch {
        return undefined;
      }
    } else if (kind === "link" || /^file:\/\//iu.test(candidate)) {
      const stripped = candidate.replace(/[?#].*$/u, "");
      try {
        candidate = decodeURIComponent(stripped).replace(/^file:\/\/(?:localhost)?(?=\/)/iu, "")
          .replace(/^\/(?=[a-z]:[\\/])/iu, "");
      } catch {
        return undefined;
      }
    }
    candidate = candidate.replaceAll("\\", "/");
    const rootRelative = fromFileRoute ? candidate
      : root && key(candidate).startsWith(key(root)) ? candidate.slice(root.length)
      : hasTildeRoot && key(candidate).startsWith(key(tildeRoot)) ? candidate.slice(tildeRoot.length)
      : undefined;
    const explicitPath = rootRelative ?? (storageVariable.test(candidate) ? candidate.replace(storageVariable, "") : undefined);
    const relative = explicitPath ?? candidate.replace(/^\.\//u, "");
    const found = lookup(relative);
    if (found) return found;
    if (kind === "attachment") return undefined;
    const withoutLine = relative.replace(/(?:#L\d+(?:C\d+)?(?:(?:-L?)\d+)?|:\d+(?::\d+)?)$/u, "");
    return lookup(withoutLine) ??
      lookup(relative.replace(/[?#].*$/u, "")) ??
      (kind === "text" ? lookup(relative.replace(/[.!?:]+$/u, "")) : undefined);

    function lookup(value: string): string | undefined {
      const path = relativeFilePath(value, { windows });
      if (!path) return undefined;
      if (explicitPath !== undefined || candidate.startsWith("./") || path.includes("/") || kind === "attachment") {
        return knownPaths.get(key(path));
      }
      if ((kind === "text" || kind === "work") && !extension(path)) return undefined;
      return byName.get(key(path)) ?? undefined;
    }
  }

  function scanTokens(text: string, record: (path: string | undefined) => void, quotedKind: "code" | "work" = "code"): void {
    for (const match of text.matchAll(mentionTokens)) {
      const quoted = match[1] ?? match[2] ?? match[3];
      record(resolveMention(quoted ?? match[0], quoted !== undefined ? quotedKind : "text"));
    }
  }

  for (const message of messages) {
    const { attachments, seq, date, role } = message;
    const record = (path: string | undefined) => {
      if (!path) return;
      const existing = origins.get(path);
      if (!existing) {
        origins.set(path, { origin: { seq, date, role }, seqs: new Set([seq]) });
        return;
      }
      existing.seqs.add(seq);
      if (seq > existing.origin.seq) {
        existing.origin = { seq, date, role };
      }
    };
    for (const source of [
      ...(attachments?.localFilePaths ?? []),
      ...(attachments?.localImagePaths ?? []),
      ...(attachments?.localFileDetails ?? []).map(item => item.path),
      ...(message.storageMentionPaths ?? []),
    ]) {
      record(resolveMention(source, "attachment"));
    }
    for (const url of attachments?.imageUrls ?? []) {
      record(resolveMention(url, "link"));
    }
    const definitions = linkDefinitions(message.content);
    visit(message.content, node => {
      if (node.type === "blockquote") return false;
      if (["link", "image", "linkReference", "imageReference"].includes(node.type)) {
        const url = node.url ?? definitions.get(node.identifier ?? "");
        if (url) record(resolveMention(url, "link"));
        return false;
      }
      if (node.type === "inlineCode" && node.value) {
        const direct = resolveMention(node.value, "code");
        if (direct) record(direct);
        else scanTokens(node.value, record);
      }
      if ((node.type === "code" || node.type === "html" || node.type === "text") && node.value) {
        scanTokens(node.value, record);
      }
    });
    for (const ref of [...(message.workWriteRefs ?? []), ...(message.workReadRefs ?? [])]) {
      const direct = resolveMention(ref, "work");
      if (direct) record(direct);
      else scanTokens(ref, record, "work");
    }
  }
  return new Map([...origins.entries()].map(([path, { origin, seqs }]) => [
    path,
    { ...origin, seqs: [...seqs].sort((a, b) => a - b) },
  ]));
}

function storagePrefix(root: string): string {
  return root ? root.replaceAll("\\", "/").replace(/\/$/u, "") + "/" : "";
}

const windowsUncPattern = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]+|$)/u;

function isValidAbsoluteHostPath(source: string): boolean {
  const normalized = source.replaceAll("\\", "/");
  if (windowsUncPattern.test(source)) {
    const parts = normalized.replace(/^\/+/u, "").split("/");
    return parts.length >= 3 && parts.every(part => !!part && part !== "." && part !== ".." && !/[\u0000-\u001f]/u.test(part));
  }
  if (/^[a-z]:\//iu.test(normalized) || /^\/(?!\/)/u.test(normalized)) {
    const hostPath = normalized.replace(/^\/+/u, "");
    return !hostPath.split("/").some(part => !part || part === "." || part === ".." || /[\u0000-\u001f]/u.test(part));
  }
  return false;
}

function encodeHostFilePath(absolutePath: string): string {
  const root = windowsUncPattern.test(absolutePath) ? "\\\\" : "";
  return absolutePath.replace(/\\/gu, "/").replace(/^\/+/u, root).split("/").map(encodeURIComponent).join("/");
}

function pathKey(path: string, caseInsensitive: boolean): string {
  return caseInsensitive ? path.toLowerCase() : path;
}

function relativeToRoot(path: string, root: string, caseInsensitive: boolean): string {
  const normalized = path.replaceAll("\\", "/");
  return root && pathKey(normalized, caseInsensitive).startsWith(pathKey(root, caseInsensitive))
    ? normalized.slice(root.length)
    : normalized;
}

export interface AttachmentImage extends MessageOrigin {
  name: string;
  url: string;
  seqs: number[];
}

export function attachmentImages(
  messages: ThreadMessage[], projectId: string | null, threadId: string, storagePaths: Set<string>, storageRoot: string,
): AttachmentImage[] {
  const images = new Map<string, { image: Omit<AttachmentImage, "seqs">; seqs: Set<number> }>();
  const projectPrefix = projectId && "/api/v1/projects/" + encodeURIComponent(projectId) + "/attachments/content?path=";
  const hostPrefix = "/api/v1/threads/" + encodeURIComponent(threadId) + "/host-files/";
  const root = storagePrefix(storageRoot);
  const windows = isWindowsRoot(storageRoot);
  const caseInsensitive = windows;
  const knownStoragePaths = caseInsensitive ? new Set([...storagePaths].map(path => path.toLowerCase())) : storagePaths;
  for (const message of messages) {
    const { attachments } = message;
    const paths = [...(attachments?.localImagePaths ?? []),
      ...(attachments?.localFilePaths ?? []).filter(path => imageFormats.has(extension(path.replaceAll("\\", "/").split("/").at(-1)!)))];
    for (const source of paths) {
      if (isServicePath(source)) continue;
      const normalized = source.replaceAll("\\", "/");
      const storagePath = relativeFilePath(relativeToRoot(source, root, caseInsensitive), { windows });
      if (storagePath && knownStoragePaths.has(pathKey(storagePath, caseInsensitive))) continue;
      const isAbsolute = isValidAbsoluteHostPath(source);
      const relPath = !isAbsolute ? relativeFilePath(normalized, { windows }) : null;
      const url = relPath && projectPrefix ? projectPrefix + encodeURIComponent(relPath)
        : isAbsolute ? hostPrefix + encodeHostFilePath(source) : null;
      if (!url) continue;
      const existing = images.get(url);
      if (!existing) {
        const { seq, date, role } = message;
        images.set(url, { image: { seq, date, role, url, name: normalized.split("/").at(-1)! }, seqs: new Set([seq]) });
        continue;
      }
      existing.seqs.add(message.seq);
      if (message.seq > existing.image.seq) {
        const { seq, date, role } = message;
        existing.image = { seq, date, role, url, name: normalized.split("/").at(-1)! };
      }
    }
  }
  return [...images.values()].map(({ image, seqs }) => ({
    ...image,
    seqs: [...seqs].sort((a, b) => a - b),
  }));
}
