import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ComponentType, type KeyboardEvent, type ReactElement, type ReactNode,
} from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { toast } from "sonner";
import {
  experimental_copyToClipboard,
  experimental_Icon as Icon,
  experimental_ImageLightbox as ImageLightbox,
  experimental_saveFile,
  experimental_showErrorToast,
  experimental_useCanOpenFileExternally,
  experimental_usePluginId,
  experimental_useRpcQuery,
  experimental_useTabVisible,
  experimental_useThread,
  UrlLink,
  useBbNavigate,
  useComposers,
  useSdk,
  type ExperimentalLiveFileTarget,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  attachmentImages, extension, imageFormats, mergeHistoryPage, messageCommands, prependOlderPage,
  readHeadHistory, storageImageUrl, storageOrigins, threadLinks, threadMessages,
  type AggregatedThreadLink, type AttachmentImage, type HistoryCursor, type HistoryState,
  type MessageOrigin, type ThreadCommand,
} from "./materials.js";
import { materialsRpc } from "./rpc.js";

const tabs = [
  { id: "files", label: "Files", empty: "No files in thread storage yet" },
  { id: "images", label: "Images", empty: "No images yet" },
  { id: "links", label: "Links", empty: "No links in the loaded messages" },
  { id: "commands", label: "Commands", empty: "No commands in the loaded agent replies" },
] as const;
type View = typeof tabs[number]["id"];
type Sort = "name" | "newest" | "oldest" | "largest";
const validSorts = new Set<Sort>(["name", "newest", "oldest", "largest"]);
const defaultSorts: Record<View, Sort> = { files: "name", images: "newest", links: "newest", commands: "newest" };
const NO_EXTENSION_VALUE = "__no_extension__";

interface FileEntry {
  name: string;
  path: string;
}
interface FileMetadata {
  size: number;
  modified: number;
}
interface SavedPrefs {
  sorts: Record<View, Sort>;
  groupByFormat: boolean;
}
interface MenuItemProps {
  asChild?: boolean;
  disabled?: boolean;
  onSelect?: (event: Event) => void;
  children?: ReactNode;
}
interface MenuPrimitives {
  Item: ComponentType<MenuItemProps>;
  Separator: ComponentType<{ className?: string }>;
}

type Sdk = ReturnType<typeof useSdk>;
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const dateLabel = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const wholeBytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const fractionalBytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

const codeFormats = new Set([
  "bash", "bat", "c", "cc", "cjs", "cmd", "cpp", "cs", "css", "dockerfile", "env", "fish", "go", "gql",
  "graphql", "h", "hpp", "htm", "html", "ini", "java", "js", "json", "jsonl", "jsx", "kt", "less",
  "makefile", "mjs", "php", "ps1", "pwsh", "py", "rb", "rs", "scss", "sh", "sql", "swift", "toml",
  "ts", "tsx", "xml", "yaml", "yml", "zsh",
]);
const archiveFormats = new Set(["7z", "bz2", "gz", "rar", "tar", "tgz", "xz", "zip"]);
const diffFormats = new Set(["diff", "patch"]);
const textFormats = new Set(["csv", "doc", "docx", "log", "md", "mdx", "pdf", "rtf", "tsv", "txt"]);

function compareExtensions(a: string, b: string): number {
  return names.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

function formatOptionValue(ext: string): string {
  return ext ? "ext:" + ext : NO_EXTENSION_VALUE;
}

function decodeFormatValue(value: string): string | null {
  if (!value) return null;
  if (value === NO_EXTENSION_VALUE) return "";
  return value.startsWith("ext:") ? value.slice(4) : null;
}

function prefsStorageKey(pluginId: string): string {
  return `bb-plugin:${pluginId}:materials-prefs:v1`;
}

function readPrefs(pluginId: string): SavedPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(prefsStorageKey(pluginId));
    if (!raw) return { sorts: { ...defaultSorts }, groupByFormat: true };
    const parsed = JSON.parse(raw) as Partial<SavedPrefs>;
    const sorts: Record<View, Sort> = { ...defaultSorts };
    if (parsed.sorts && typeof parsed.sorts === "object") {
      for (const tab of tabs) {
        const candidate = parsed.sorts[tab.id];
        if (typeof candidate === "string" && validSorts.has(candidate as Sort)) {
          sorts[tab.id] = candidate as Sort;
        }
      }
    }
    return {
      sorts,
      groupByFormat: typeof parsed.groupByFormat === "boolean" ? parsed.groupByFormat : true,
    };
  } catch {
    return { sorts: { ...defaultSorts }, groupByFormat: true };
  }
}

function writePrefs(pluginId: string, prefs: SavedPrefs): void {
  try {
    globalThis.localStorage?.setItem(prefsStorageKey(pluginId), JSON.stringify(prefs));
  } catch {
    // Ignore restricted storage errors.
  }
}

async function readHistory(sdk: Sdk, threadId: string, signal: AbortSignal, cursor: HistoryCursor | null = null): Promise<HistoryState> {
  const page = await sdk.threads.timeline({
    threadId, signal, segmentLimit: "20", includeNestedRows: "true", deferContent: "false",
    ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
  });
  return { messages: threadMessages(page.rows, threadId), cursor: page.timelinePage.olderCursor };
}

function sizeLabel(bytes: number): string {
  const index = Math.min(Math.max(Math.floor(Math.log(bytes || 1) / Math.log(1024)), 0), 3);
  const formatter = index === 0 ? wholeBytes : fractionalBytes;
  return formatter.format(bytes / 1024 ** index) + " " + ["B", "KB", "MB", "GB"][index];
}

function ImageGlyph() {
  return <svg className="tm-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="M21 16l-5-5-6 6-2-2-5 5" />
  </svg>;
}

function FileTypeIcon({ ext }: { ext: string }) {
  if (imageFormats.has(ext)) return <ImageGlyph />;
  if (codeFormats.has(ext)) return <Icon name="Code" />;
  if (diffFormats.has(ext)) return <Icon name="FileDiff" />;
  if (archiveFormats.has(ext)) return <Icon name="Archive" />;
  if (textFormats.has(ext)) return <Icon name="FileText" />;
  return <Icon name="File" />;
}

function OriginLink({ threadId, origin }: { threadId: string; origin: MessageOrigin }) {
  const navigate = useBbNavigate();
  return <a className="tm-origin" href={navigate.experimental_threadHref(threadId, { messageSeq: origin.seq })}
    title={dateLabel.format(origin.date)}>
    Go to message
  </a>;
}

function OpenExternallyItem({ Item, target, fileName }: {
  Item: ComponentType<MenuItemProps>;
  target: ExperimentalLiveFileTarget;
  fileName: string;
}) {
  const navigate = useBbNavigate();
  const canOpen = experimental_useCanOpenFileExternally(target);
  if (!canOpen) return null;
  return <Item onSelect={() => {
    const opened = navigate.experimental_openFileExternally({ target, location: null });
    if (!opened) toast.error("Couldn't open " + fileName + " externally");
  }}>Open externally</Item>;
}

function MentionInChatItem({ Item, threadId, file }: {
  Item: ComponentType<MenuItemProps>;
  threadId: string;
  file: FileEntry;
}) {
  const composers = useComposers();
  const composer = composers.find(item => item.scope.kind === "thread" && item.scope.threadId === threadId);
  if (!composer) return null;
  return <Item onSelect={() => {
    const parts = [
      { from: 0, to: 0, kind: "path" as const, path: file.path, source: "thread-storage" as const, entryKind: "file" as const, label: file.name },
      " ",
    ];
    try {
      composer.insert(parts, { at: "cursor" });
    } catch {
      composer.insert(parts, { at: "end" });
    }
    composer.focus();
  }}>Mention in chat</Item>;
}

interface FileActionSpec {
  threadId: string;
  file: FileEntry;
  storageTarget?: ExperimentalLiveFileTarget;
  downloadUrl: string;
  copyPath?: string;
  copyImageUrl?: string;
  preview: () => void;
  previewLabel: string;
  openInFilePreview?: () => void;
  goToMessage: () => void;
  searching: boolean;
}

function FileActionItems({ menu, spec }: { menu: MenuPrimitives; spec: FileActionSpec }) {
  const { Item, Separator } = menu;
  const { copyImageUrl, copyPath } = spec;
  return <>
    <Item onSelect={spec.preview}>{spec.previewLabel}</Item>
    {spec.openInFilePreview && <Item onSelect={spec.openInFilePreview}>Open in file preview</Item>}
    {spec.storageTarget && <OpenExternallyItem Item={Item} target={spec.storageTarget} fileName={spec.file.name} />}
    <Item asChild>
      <a
        className="tm-menu-link"
        href={spec.downloadUrl}
        download={spec.file.name}
        onClick={event => {
          event.preventDefault();
          void experimental_saveFile({ fileName: spec.file.name, url: spec.downloadUrl });
        }}
      >
        Download
      </a>
    </Item>
    {copyImageUrl && <Item onSelect={() => void experimental_copyToClipboard({
      text: spec.file.name,
      imageUrl: copyImageUrl,
    }).then(ok => {
      if (ok) toast.success("Image copied");
      else toast.error("Couldn't copy image");
    })}>
      Copy image
    </Item>}
    {copyPath && <Item onSelect={() => void experimental_copyToClipboard({ text: copyPath }).then(ok => {
      if (ok) toast.success("Path copied");
      else toast.error("Couldn't copy path");
    })}>
      Copy path
    </Item>}
    {spec.storageTarget && <MentionInChatItem Item={Item} threadId={spec.threadId} file={spec.file} />}
    <Separator className="tm-menu-sep" />
    <Item onSelect={spec.goToMessage} disabled={spec.searching}>Go to message</Item>
  </>;
}

const contextMenuPrimitives: MenuPrimitives = {
  Item: ContextMenu.Item,
  Separator: ContextMenu.Separator,
};
const dropdownMenuPrimitives: MenuPrimitives = {
  Item: DropdownMenu.Item,
  Separator: DropdownMenu.Separator,
};

function FileContextMenu({ children, spec }: { children: ReactElement; spec: FileActionSpec }) {
  const pluginId = experimental_usePluginId();
  return <ContextMenu.Root>
    <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content className="tm-file-menu" collisionPadding={8}
        data-bb-portaled-overlay="" data-bb-plugin-root=""
        data-bb-plugin={pluginId}>
        <FileActionItems menu={contextMenuPrimitives} spec={spec} />
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>;
}

function FileActionsButton({ spec, alwaysVisible }: { spec: FileActionSpec; alwaysVisible?: boolean }) {
  const pluginId = experimental_usePluginId();
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild>
      <button
        type="button"
        className={alwaysVisible ? "tm-menu-btn tm-menu-btn-visible" : "tm-menu-btn"}
        aria-label={"Actions for " + spec.file.name}
        title="More actions"
      >
        <Icon name="MoreHorizontal" />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="tm-file-menu" align="end" sideOffset={4} collisionPadding={8}
        data-bb-portaled-overlay="" data-bb-plugin-root=""
        data-bb-plugin={pluginId}>
        <FileActionItems menu={dropdownMenuPrimitives} spec={spec} />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

function LinkCard({ link, threadId }: { link: AggregatedThreadLink; threadId: string }) {
  const composers = useComposers();
  const composer = composers.find(item => item.scope.kind === "thread" && item.scope.threadId === threadId);
  const showUrl = link.title !== link.url;

  function insertLink() {
    if (!composer) return;
    const text = showUrl ? `[${link.title}](${link.url}) ` : `${link.url} `;
    try {
      composer.insert([text], { at: "cursor" });
    } catch {
      composer.insert([text], { at: "end" });
    }
    composer.focus();
  }

  return <article className="tm-link">
    <Icon name="Link" />
    <div>
      <div className="tm-link-head">
        <UrlLink className="tm-url tm-truncate" href={link.url} title={link.title}>{link.title}</UrlLink>
        {link.count > 1 && <span className="tm-pill" title={`Mentioned in ${link.count} messages`}>×{link.count}</span>}
      </div>
      {showUrl && <span className="tm-subtle tm-truncate" title={link.url}>{link.url}</span>}
      <div className="tm-byline">
        <span className="tm-subtle">{link.role === "user" ? "You" : "Agent"} · {dateLabel.format(link.date)}</span>
        <OriginLink threadId={threadId} origin={link} />
        <span className="tm-link-actions">
          <button
            type="button"
            className="tm-icon-btn"
            aria-label={"Copy URL " + link.url}
            title="Copy URL"
            onClick={() => void experimental_copyToClipboard({ text: link.url }).then(ok => {
              if (ok) toast.success("URL copied");
              else toast.error("Couldn't copy URL");
            })}
          >
            <Icon name="Copy" />
          </button>
          {composer && <button
            type="button"
            className="tm-icon-btn"
            aria-label={"Insert link " + link.title + " in chat"}
            title="Insert in chat"
            onClick={insertLink}
          >
            <Icon name="MessageSquarePlus" />
          </button>}
        </span>
      </div>
    </div>
  </article>;
}

function CommandCard({ command, threadId }: { command: ThreadCommand; threadId: string }) {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
    };
  }, []);

  async function copy() {
    const ok = await experimental_copyToClipboard({ text: command.code });
    if (ok) toast.success("Command copied");
    else toast.error("Couldn't copy command");
    if (!mountedRef.current || !ok) return;
    setCopied(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopied(false);
    }, 1500);
  }

  return <article className="tm-command">
    <div className="tm-byline">
      <span className="tm-subtle">{command.language} · {dateLabel.format(command.date)}</span>
      <OriginLink threadId={threadId} origin={command} />
      <button type="button" className="tm-action tm-copy" onClick={() => void copy()}>
        <Icon name={copied ? "Check" : "Copy"} />
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
    <pre tabIndex={0} aria-label={`${command.language} command`}><code>{command.code}</code></pre>
  </article>;
}

function Thumbnail({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return <div className="tm-thumbnail">
    {failed ? <ImageGlyph /> : <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
  </div>;
}

function Materials({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const visible = experimental_useTabVisible();
  const id = useId();
  const initialPrefs = useMemo(() => readPrefs(pluginId), [pluginId]);
  const [view, setView] = useState<View>("files");
  const [queries, setQueries] = useState<Record<View, string>>({ files: "", images: "", links: "", commands: "" });
  const [sorts, setSorts] = useState<Record<View, Sort>>(initialPrefs.sorts);
  const [groupByFormat, setGroupByFormat] = useState(initialPrefs.groupByFormat);
  const [format, setFormat] = useState("");
  const [history, setHistory] = useState<HistoryState | null>(null);
  const historyRef = useRef<HistoryState | null>(null);
  historyRef.current = history;
  const { thread } = experimental_useThread(threadId);
  const projectId = thread?.projectId ?? null;
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [historyError, setHistoryError] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [lightboxPath, setLightboxPath] = useState<string | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const olderRequest = useRef<AbortController | null>(null);
  const pendingRefreshRef = useRef<"none" | "merge" | "replace">("none");
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshDeadlineRef = useRef<number>(Infinity);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [findingOrigin, setFindingOrigin] = useState(false);
  const [originStatus, setOriginStatus] = useState("");

  useEffect(() => {
    writePrefs(pluginId, { sorts, groupByFormat });
  }, [pluginId, sorts, groupByFormat]);

  const listInput = useMemo(() => ({ threadId }), [threadId]);
  const filesQuery = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listFiles",
    input: listInput,
    enabled: visible,
  });
  const storage = filesQuery.data ?? null;
  const filePaths = useMemo(
    () => storage?.files.map(file => file.path) ?? [],
    [storage],
  );
  const filePathsKey = useMemo(() => filePaths.join("\0"), [filePaths]);
  const metadataInput = useMemo(
    () => ({ threadId, paths: filePaths }),
    [threadId, filePaths],
  );
  const metadataQuery = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "fileMetadata",
    input: metadataInput,
    enabled: visible && filePaths.length > 0,
  });
  const refetchMetadataRef = useRef(metadataQuery.refetch);
  refetchMetadataRef.current = metadataQuery.refetch;
  const prevStorageRef = useRef<{ data: typeof storage; key: string }>({ data: null, key: "" });
  useEffect(() => {
    if (!visible) return;
    const prev = prevStorageRef.current;
    prevStorageRef.current = { data: storage, key: filePathsKey };
    if (prev.data !== null && storage !== null && prev.data !== storage && prev.key === filePathsKey && filePaths.length > 0) {
      void refetchMetadataRef.current();
    }
  }, [visible, storage, filePathsKey, filePaths.length]);

  const lastMetadata = useRef<Map<string, FileMetadata>>(new Map());
  const metadata = useMemo(() => {
    if (!filePaths.length) {
      lastMetadata.current = new Map();
      return lastMetadata.current;
    }
    if (metadataQuery.data) {
      lastMetadata.current = new Map(metadataQuery.data.map(item => [item.path, item]));
    }
    return lastMetadata.current;
  }, [filePaths.length, metadataQuery.data]);

  const refreshHistory = useCallback(async (replace: boolean) => {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setLoadingHistory(true);
    setHistoryError(false);
    try {
      const page = await readHeadHistory(
        cursor => readHistory(sdk, threadId, controller.signal, cursor),
        historyRef.current,
        replace,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setHistory(prev => {
        const next = replace ? page : mergeHistoryPage(prev, page);
        historyRef.current = next;
        return next;
      });
    } catch {
      if (!controller.signal.aborted) setHistoryError(true);
    } finally {
      if (historyRequest.current === controller) {
        historyRequest.current = null;
        setLoadingHistory(false);
      }
    }
  }, [sdk, threadId]);

  const flushPendingRefresh = useCallback(() => {
    const mode = pendingRefreshRef.current;
    if (mode === "none") return;
    if (olderRequest.current && mode !== "replace") return;
    pendingRefreshRef.current = "none";
    clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = undefined;
    refreshDeadlineRef.current = Infinity;
    void refreshHistory(mode === "replace");
  }, [refreshHistory]);

  const cancelHistoryRead = useCallback(() => {
    olderRequest.current?.abort();
    olderRequest.current = null;
    setLoadingOlder(false);
    setFindingOrigin(false);
    setOriginStatus("");
  }, []);

  useEffect(() => {
    if (!visible) return;
    setOriginStatus("");
    setOlderError(false);
    void refreshHistory(false);
    const scheduleHistoryRefresh = (mode: "merge" | "replace", delayMs: number) => {
      if (mode === "replace") {
        pendingRefreshRef.current = "replace";
        if (olderRequest.current) cancelHistoryRead();
      } else if (pendingRefreshRef.current === "none") {
        pendingRefreshRef.current = "merge";
      }
      const target = Date.now() + delayMs;
      if (refreshTimerRef.current !== undefined && refreshDeadlineRef.current <= target) return;
      clearTimeout(refreshTimerRef.current);
      refreshDeadlineRef.current = target;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = undefined;
        refreshDeadlineRef.current = Infinity;
        flushPendingRefresh();
      }, delayMs);
    };
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: event => {
        const rewritten = event.changes.includes("history-rewritten") || event.changes.includes("history-compacted");
        const appended = event.changes.includes("events-appended") && (
          !event.metadata?.eventTypes ||
          event.metadata.eventTypes.some(type =>
            type === "turn/completed" || type === "item/completed" || type === "client/turn/start"
          )
        );
        if (rewritten) scheduleHistoryRefresh("replace", 100);
        else if (appended) scheduleHistoryRefresh("merge", 400);
      },
    });
    return () => {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = undefined;
      refreshDeadlineRef.current = Infinity;
      pendingRefreshRef.current = "none";
      unsubscribe();
      historyRequest.current?.abort();
      historyRequest.current = null;
      olderRequest.current?.abort();
      olderRequest.current = null;
      setLoadingOlder(false);
      setFindingOrigin(false);
    };
  }, [sdk, threadId, visible, refreshHistory, flushPendingRefresh, cancelHistoryRead]);

  async function loadOlder(search?: FileEntry) {
    const start = historyRef.current;
    if (!start?.cursor || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setLoadingOlder(true);
    setOlderError(false);
    let next = start;
    if (search) {
      setFindingOrigin(true);
      setOriginStatus("Finding the message for " + search.name + "…");
    }
    try {
      while (next.cursor) {
        const current = next.cursor;
        const page = await readHistory(sdk, threadId, controller.signal, current);
        if (controller.signal.aborted) return;
        next = prependOlderPage(next, page, current);
        if (!search) return;
        const origin = storageOrigins(page.messages, stored.paths, storage?.root ?? "", threadId).get(search.path);
        if (origin) {
          setOriginStatus("");
          navigate.toThread(threadId, { messageSeq: origin.seq });
          return;
        }
      }
      if (search) setOriginStatus("No message found for " + search.name + ".");
    } catch (error) {
      if (!controller.signal.aborted) {
        if (search) setOriginStatus("Couldn't search earlier messages. Try again.");
        else setOlderError(true);
        experimental_showErrorToast({
          error,
          fallbackMessage: search ? "Couldn't search earlier messages" : "Couldn't load earlier messages",
        });
      }
    } finally {
      if (olderRequest.current === controller) {
        if (next !== start && !controller.signal.aborted) {
          historyRef.current = next;
          setHistory(next);
        }
        olderRequest.current = null;
        setLoadingOlder(false);
        setFindingOrigin(false);
        flushPendingRefresh();
      }
    }
  }

  function goToFileMessage(file: FileEntry, origin?: MessageOrigin) {
    setOriginStatus("");
    if (origin) {
      navigate.toThread(threadId, { messageSeq: origin.seq });
    } else if (history?.cursor) {
      void loadOlder(file);
    } else {
      setOriginStatus(historyError ? "Couldn't load messages. Refresh and try again." : "No message found for " + file.name + ".");
    }
  }

  function selectView(next: View) {
    if (next === view) return;
    if (findingOrigin) cancelHistoryRead();
    setOriginStatus("");
    setView(next);
  }

  const stored = useMemo(() => {
    const files = storage?.files ?? [];
    const paths = new Set(files.map(file => file.path));
    const origins = storageOrigins(history?.messages ?? [], paths, storage?.root ?? "", threadId);
    const attachments = attachmentImages(history?.messages ?? [], projectId, threadId, paths, storage?.root ?? "");
    return {
      files, paths, origins, attachments,
      formats: [...new Set(files.map(file => extension(file.name)))].sort(compareExtensions),
    };
  }, [storage, history, projectId, threadId]);
  const links = useMemo(() => threadLinks(history?.messages ?? []), [history]);
  const commands = useMemo(() => history?.messages.flatMap(messageCommands) ?? [], [history]);
  const images = useMemo(() => [
    ...stored.files.filter(file => imageFormats.has(extension(file.name))).map(file => ({
      ...file, src: storageImageUrl(threadId, file.path), origin: stored.origins.get(file.path),
      info: metadata.get(file.path), attachment: undefined as AttachmentImage | undefined,
    })),
    ...stored.attachments.map(attachment => ({
      name: attachment.name, path: attachment.url, src: attachment.url, origin: attachment,
      info: undefined as FileMetadata | undefined, attachment,
    })),
  ], [stored, metadata, threadId]);

  function handleTabs(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex(tab => tab.id === view);
    const target = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (target === -1) return;
    event.preventDefault();
    selectView(tabs[target].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[target]?.focus();
  }

  const decodedFormat = decodeFormatValue(format);
  const activeFormat = decodedFormat !== null && stored.formats.includes(decodedFormat) ? format : "";
  const activeFormatExt = activeFormat ? decodedFormat : null;
  const rawSort = sorts[view];
  const sort: Sort = view === "files" && !metadata.size && rawSort !== "name" ? "name"
    : view === "images" && !metadata.size && rawSort === "largest" ? "newest"
    : rawSort;
  const query = queries[view].trim().toLocaleLowerCase();
  const filesQueryText = queries.files.trim().toLocaleLowerCase();
  const imagesQueryText = queries.images.trim().toLocaleLowerCase();
  const linksQueryText = queries.links.trim().toLocaleLowerCase();
  const commandsQueryText = queries.commands.trim().toLocaleLowerCase();
  const filesSort: Sort = !metadata.size && sorts.files !== "name" ? "name" : sorts.files;
  const imagesSort: Sort = !metadata.size && sorts.images === "largest" ? "newest" : sorts.images;

  const openFile = useCallback((file: FileEntry) => {
    const opened = navigate.experimental_openFilePreview({
      target: { kind: "thread-storage", threadId, path: file.path },
      location: null,
    });
    if (!opened) {
      toast.error("Couldn't open preview for " + file.name);
    }
  }, [navigate, threadId]);

  const filteredFiles = useMemo(() => {
    const list = stored.files.filter(file =>
      (!filesQueryText || file.path.toLocaleLowerCase().includes(filesQueryText) || file.name.toLocaleLowerCase().includes(filesQueryText)) &&
      (activeFormatExt === null || extension(file.name) === activeFormatExt)
    );
    list.sort((a, b) => {
      if (groupByFormat) {
        const groupOrder = compareExtensions(extension(a.name), extension(b.name));
        if (groupOrder) return groupOrder;
      }
      const aInfo = metadata.get(a.path);
      const bInfo = metadata.get(b.path);
      const order = filesSort === "newest" ? (bInfo?.modified ?? -Infinity) - (aInfo?.modified ?? -Infinity)
        : filesSort === "oldest" ? (aInfo?.modified ?? Infinity) - (bInfo?.modified ?? Infinity)
        : filesSort === "largest" ? (bInfo?.size ?? -1) - (aInfo?.size ?? -1) : 0;
      return order || names.compare(a.name, b.name) || names.compare(a.path, b.path);
    });
    return list;
  }, [stored.files, filesQueryText, activeFormatExt, groupByFormat, metadata, filesSort]);

  const fileGroups = useMemo(() => {
    if (!groupByFormat) return [{ key: "__all__", label: "", files: filteredFiles }];
    const groups: { key: string; label: string; files: FileEntry[] }[] = [];
    for (const file of filteredFiles) {
      const ext = extension(file.name);
      const key = formatOptionValue(ext);
      const last = groups.at(-1);
      if (last && last.key === key) {
        last.files.push(file);
      } else {
        groups.push({ key, label: ext.toUpperCase() || "No extension", files: [file] });
      }
    }
    return groups;
  }, [filteredFiles, groupByFormat]);

  const filteredImages = useMemo(() => {
    const list = images.filter(image => !imagesQueryText || image.name.toLocaleLowerCase().includes(imagesQueryText));
    list.sort((a, b) => {
      const order = imagesSort === "largest" ? (b.info?.size ?? -1) - (a.info?.size ?? -1)
        : imagesSort === "newest" ? (b.info?.modified ?? b.origin?.date ?? -1) - (a.info?.modified ?? a.origin?.date ?? -1) : 0;
      return order || names.compare(a.name, b.name);
    });
    return list;
  }, [images, imagesQueryText, imagesSort]);

  const filteredLinks = useMemo(() => {
    const list = links.filter(link => !linksQueryText || link.title.toLocaleLowerCase().includes(linksQueryText) || link.url.toLocaleLowerCase().includes(linksQueryText));
    list.sort((a, b) => sorts.links === "name" ? names.compare(a.title, b.title) : b.seq - a.seq);
    return list;
  }, [links, linksQueryText, sorts.links]);

  const filteredCommands = useMemo(() => {
    const list = commands.filter(command => !commandsQueryText || command.code.toLocaleLowerCase().includes(commandsQueryText) || command.language.toLocaleLowerCase().includes(commandsQueryText));
    list.sort((a, b) => (sorts.commands === "oldest" ? a.seq - b.seq : b.seq - a.seq) || a.index - b.index);
    return list;
  }, [commands, commandsQueryText, sorts.commands]);

  const lightboxIndex = lightboxPath !== null ? filteredImages.findIndex(image => image.path === lightboxPath) : -1;
  const activeLightbox = lightboxIndex >= 0 ? filteredImages[lightboxIndex] : null;

  const activeCount = { files: filteredFiles.length, images: filteredImages.length, links: filteredLinks.length, commands: filteredCommands.length }[view];
  const counts = { files: stored.files.length, images: images.length, links: links.length, commands: commands.length };
  const fromHistory = view === "links" || view === "commands";
  const hasStorageImages = stored.files.some(file => imageFormats.has(extension(file.name)));
  const fileError = Boolean(filesQuery.error);
  const noData = view === "files" ? !storage
    : view === "images" ? (!storage && !history)
    : !history;
  const error = view === "files" ? fileError
    : view === "images" ? (fileError || (!hasStorageImages && !images.length && historyError))
    : historyError;
  const loading = view === "files" ? filesQuery.isLoading
    : view === "images" ? (filesQuery.isLoading || (!hasStorageImages && !images.length && loadingHistory))
    : loadingHistory;
  const storageTruncated = !fromHistory && storage?.truncated;
  const hasFilter = Boolean(query || (view === "files" && activeFormat));
  const refreshing = filesQuery.isFetching || loadingHistory;
  const sortUnavailableHint = !metadata.size ? "Date and size sorting requires host file metadata" : undefined;

  const storageFullPath = (path: string) => {
    const root = storage?.root;
    if (!root) return path;
    const sep = root.includes("\\") ? "\\" : "/";
    const normalizedRoot = root.replace(/[\\/]+$/u, "");
    return normalizedRoot + sep + (sep === "\\" ? path.replaceAll("/", "\\") : path);
  };

  async function refresh() {
    cancelHistoryRead();
    pendingRefreshRef.current = "none";
    const beforeStorage = storage;
    void refreshHistory(false);
    await filesQuery.refetch();
    if (filePaths.length > 0 && prevStorageRef.current.data === beforeStorage) {
      void metadataQuery.refetch();
    }
  }

  return <div className="tm">
    <div className="tm-controls">
      <div className="tm-tabs" role="tablist" aria-label="Thread materials" onKeyDown={handleTabs}>
        {tabs.map(tab => <button key={tab.id} type="button" role="tab" id={id + tab.id}
          aria-selected={view === tab.id} aria-controls={id + "panel"} tabIndex={view === tab.id ? 0 : -1}
          onClick={() => selectView(tab.id)}>
          <span className="tm-tab-label">{tab.label}</span>
          <span className="tm-count">{counts[tab.id]}</span>
        </button>)}
      </div>
      <div className="tm-search">
        <Icon name="Search" />
        <input type="search" aria-label="Search materials" value={queries[view]}
          placeholder={view === "links" ? "Search by title or URL" : view === "commands" ? "Search commands" : "Search by name"}
          onChange={event => setQueries({ ...queries, [view]: event.target.value })}
          onKeyDown={event => {
            if (event.key === "Escape" && queries[view]) {
              event.stopPropagation();
              event.preventDefault();
              setQueries({ ...queries, [view]: "" });
            }
          }} />
        {queries[view] && <button
          type="button"
          className="tm-search-clear"
          aria-label="Clear search"
          title="Clear search"
          onClick={() => setQueries({ ...queries, [view]: "" })}
        >
          <Icon name="X" />
        </button>}
      </div>
      <div className="tm-options">
        {view === "files" && <select aria-label="File format" value={activeFormat} onChange={event => setFormat(event.target.value)}>
          <option value="">All formats</option>
          {stored.formats.map(item => <option value={formatOptionValue(item)} key={formatOptionValue(item)}>
            {item.toUpperCase() || "No extension"}
          </option>)}
        </select>}
        <select aria-label="Sort" title={sortUnavailableHint} value={sort}
          onChange={event => setSorts({ ...sorts, [view]: event.target.value as Sort })}>
          {view !== "commands" && <option value="name">By name</option>}
          <option value="newest" disabled={view === "files" && !metadata.size}>Newest first</option>
          {(view === "files" || view === "commands") && <option value="oldest" disabled={view === "files" && !metadata.size}>Oldest first</option>}
          {!fromHistory && <option value="largest" disabled={!metadata.size}>Largest first</option>}
        </select>
        {view === "files" && <label className="tm-group-toggle">
          <input type="checkbox" checked={groupByFormat} onChange={event => setGroupByFormat(event.target.checked)} />
          Group by type
        </label>}
        <button className="tm-refresh" type="button" title="Refresh" aria-label="Refresh"
          disabled={refreshing} onClick={() => void refresh()}>
          <Icon name="ArrowReloadHorizontal" className={refreshing ? "tm-spin" : undefined} />
        </button>
      </div>
    </div>
    <div className="tm-content" id={id + "panel"} role="tabpanel" aria-labelledby={id + view}>
      {loading && !activeCount ? <div className="tm-skeleton" role="status" aria-label="Loading">
        {Array.from({ length: 4 }, (_, index) => <span key={index} aria-hidden="true" />)}
      </div> : error && !activeCount ? <div className="tm-empty" role="alert">
        <p>Couldn't load materials</p>
        <button className="tm-action" type="button" onClick={() => void refresh()}>Retry</button>
      </div> : activeCount === 0 ? <div className="tm-empty">
        {view === "images" ? <ImageGlyph /> : <Icon name={view === "files" ? "FolderOpen" : view === "links" ? "Link" : "Terminal"} />}
        <p>
          {hasFilter
            ? (queries[view].trim() ? `No matches for "${queries[view].trim()}"` : "No matches for this format")
            : tabs.find(tab => tab.id === view)?.empty}
        </p>
        {hasFilter && <button className="tm-action" type="button" onClick={() => {
          setQueries({ ...queries, [view]: "" });
          if (view === "files") setFormat("");
        }}>Clear filters</button>}
        {!hasFilter && fromHistory && history?.cursor && <button
          className="tm-action"
          type="button"
          disabled={loadingOlder || loadingHistory}
          onClick={() => void loadOlder()}
        >
          {loadingOlder ? "Loading…" : "Load earlier messages"}
        </button>}
      </div> : null}

      {view === "files" && fileGroups.map(group => <section key={group.key}>
        {groupByFormat && group.label && <h3 className="tm-group">{group.label}</h3>}
        {group.files.map(file => {
          const kind = extension(file.name);
          const info = metadata.get(file.path);
          const origin = stored.origins.get(file.path);
          const preview = () => openFile(file);
          const storageTarget: ExperimentalLiveFileTarget = { kind: "thread-storage", threadId, path: file.path };
          const spec: FileActionSpec = {
            threadId,
            file,
            storageTarget,
            downloadUrl: storageImageUrl(threadId, file.path),
            copyPath: storageFullPath(file.path),
            preview,
            previewLabel: "Open preview",
            goToMessage: () => goToFileMessage(file, origin),
            searching: findingOrigin || (!origin && (loadingOlder || loadingHistory)),
          };
          return <FileContextMenu key={file.path} spec={spec}>
            <div className="tm-file-row">
              <button className="tm-file" type="button" onClick={preview} title={file.path}>
                <FileTypeIcon ext={kind} />
                <span className="tm-file-name">
                  <span className="tm-truncate">{file.name}</span>
                  {file.name !== file.path && <span className="tm-subtle tm-truncate">{file.path.slice(0, file.path.lastIndexOf("/"))}</span>}
                </span>
                {info && <span className="tm-subtle tm-details">{sizeLabel(info.size)}<br />{dateLabel.format(info.modified)}</span>}
              </button>
              <FileActionsButton spec={spec} />
            </div>
          </FileContextMenu>;
        })}
      </section>)}

      {view === "images" && <div className="tm-gallery">{filteredImages.map(image => {
        const openLightbox = () => setLightboxPath(image.path);
        const storageTarget: ExperimentalLiveFileTarget | undefined = image.attachment
          ? undefined
          : { kind: "thread-storage", threadId, path: image.path };
        const spec: FileActionSpec = {
          threadId,
          file: image,
          storageTarget,
          downloadUrl: image.src,
          copyPath: storageTarget ? storageFullPath(image.path) : undefined,
          copyImageUrl: image.src,
          preview: openLightbox,
          previewLabel: "Open full size",
          openInFilePreview: storageTarget ? () => openFile(image) : undefined,
          goToMessage: () => goToFileMessage(image, image.origin),
          searching: findingOrigin || (!image.origin && (loadingOlder || loadingHistory)),
        };
        const subline = image.info
          ? sizeLabel(image.info.size)
          : image.attachment
            ? "Attachment"
            : undefined;
        return <FileContextMenu key={image.path} spec={spec}>
          <article className="tm-card">
            <button className="tm-card-preview" type="button" aria-label={"Open " + image.name} title={image.name} onClick={openLightbox}>
              <Thumbnail key={image.src} src={image.src} />
            </button>
            <div className="tm-card-bar">
              <div className="tm-card-meta">
                <span className="tm-truncate tm-image-name" title={image.name}>{image.name}</span>
                {subline && <span className="tm-subtle tm-truncate">{subline}</span>}
              </div>
              <FileActionsButton spec={spec} alwaysVisible />
            </div>
          </article>
        </FileContextMenu>;
      })}</div>}

      {view === "links" && filteredLinks.map(link => <LinkCard key={link.url} link={link} threadId={threadId} />)}

      {view === "commands" && filteredCommands.map(command =>
        <CommandCard key={command.seq + ":" + command.index} command={command} threadId={threadId} />)}
    </div>

    {(originStatus || history?.cursor || storageTruncated || (!noData && (error || historyError))) &&
      <div className="tm-footer">
        {originStatus && <span role="status">{originStatus}</span>}
        {findingOrigin && <button type="button" className="tm-action" onClick={cancelHistoryRead}>Cancel</button>}
        {storageTruncated && <span>Showing the first {stored.files.length} files</span>}
        {error && !noData && <span className="tm-footer-error" role="alert">
          <span>Couldn't refresh the list</span>
          <button type="button" className="tm-action" onClick={() => void refresh()}>Retry</button>
        </span>}
        {!fromHistory && !error && historyError && <span className="tm-footer-error" role="alert">
          <span>Couldn't load messages</span>
          <button type="button" className="tm-action" onClick={() => void refreshHistory(false)}>Retry</button>
        </span>}
        {!findingOrigin && history?.cursor && <>
          <span>{olderError ? "Couldn't load earlier messages" : "Messages loaded: " + history.messages.length}</span>
          <button type="button" className="tm-action" disabled={loadingOlder || loadingHistory} onClick={() => void loadOlder()}>
            {loadingOlder ? "Loading…" : "Load earlier messages"}
          </button>
        </>}
      </div>}
    {activeLightbox && <ImageLightbox
      imageAlt={activeLightbox.name}
      imageSrc={activeLightbox.src}
      title={activeLightbox.name}
      isOpen
      hasMultipleImages={filteredImages.length > 1}
      previousDisabled={lightboxIndex <= 0}
      nextDisabled={lightboxIndex >= filteredImages.length - 1}
      navigationStatus={filteredImages.length > 1 ? `${lightboxIndex + 1} / ${filteredImages.length}` : undefined}
      onPrevious={() => {
        const prev = filteredImages[lightboxIndex - 1];
        if (prev) setLightboxPath(prev.path);
      }}
      onNext={() => {
        const next = filteredImages[lightboxIndex + 1];
        if (next) setLightboxPath(next.path);
      }}
      onClose={() => setLightboxPath(null)}
    />}
  </div>;
}

export default function MaterialsTab({ threadId }: ExperimentalThreadTabProps) {
  return <Materials key={threadId} threadId={threadId} />;
}
