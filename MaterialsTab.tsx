import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ComponentType, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode,
} from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import * as Select from "@radix-ui/react-select";
import { toast } from "sonner";
import {
  experimental_copyToClipboard,
  experimental_Icon as Icon,
  experimental_ImageLightbox as ImageLightbox,
  experimental_matchesShortcutKey,
  experimental_saveFile,
  experimental_searchPickerOptions,
  experimental_showErrorToast,
  experimental_SourceCode as SourceCode,
  experimental_useCanOpenFileExternally,
  experimental_usePanelTabs,
  experimental_usePluginId,
  experimental_useRpcQuery,
  experimental_useTabVisible,
  UrlLink,
  useBbNavigate,
  useComposers,
  useRpc,
  useSdk,
  type ExperimentalLiveFileTarget,
  type ExperimentalThreadEnvironment,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  consumeMaterialsTarget, pruneMaterialsOpenedFiles, recordMaterialsOpenedFile,
  useMaterialsOpenedFiles, useMaterialsTarget, type MaterialsView,
} from "./materials-target.js";
import {
  encodeUtf8Base64, fileIconKind, fileIconName, formatFencedCommand, formatMarkdownLink,
  insertIntoComposer, linkHost, makeThreadStorageFileMention, sanitizeSingleLinePaste,
} from "./materials-ui.js";
import { extension, imageFormats, isWindowsRoot, storageImageUrl } from "./paths.js";
import {
  materialsRpc,
  type CommandShell, type CommandSource, type RpcAttachmentImage, type RpcFileOrigin, type RpcMessageOrigin,
  type RpcThreadCommand, type RpcThreadLink,
} from "./rpc.js";

const tabs = [
  { id: "files", label: "Files", empty: "No files in thread storage yet" },
  { id: "images", label: "Images", empty: "No images yet" },
  { id: "links", label: "Links", empty: "No links in the indexed messages" },
  { id: "commands", label: "Commands", empty: "No commands in the indexed messages" },
] as const;
type View = MaterialsView;
type Sort = "name" | "newest" | "oldest" | "largest";
type ImageSourceFilter = "all" | "storage" | "attachment";
type RoleFilter = "all" | "user" | "assistant";
type ShellFilter = "all" | CommandShell;
type CommandSourceFilter = "all" | CommandSource;

const validSorts = new Set<Sort>(["name", "newest", "oldest", "largest"]);
const defaultSorts: Record<View, Sort> = { files: "name", images: "newest", links: "newest", commands: "newest" };
const ALL_VALUE = "__all__";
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
  close: () => void;
}
interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const dateLabel = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const wholeBytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const fractionalBytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function compareExtensions(a: string, b: string): number {
  return names.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

function formatOptionValue(ext: string): string {
  return ext ? "ext:" + ext : NO_EXTENSION_VALUE;
}

function decodeFormatValue(value: string): string | null {
  if (!value || value === ALL_VALUE) return null;
  if (value === NO_EXTENSION_VALUE) return "";
  return value.startsWith("ext:") ? value.slice(4) : null;
}

function commandFileExt(language: string, shell: CommandShell): string {
  if (shell === "powershell") return "ps1";
  if (shell === "cmd") return "bat";
  if (language === "fish") return "fish";
  if (language === "zsh") return "zsh";
  return "sh";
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

function sizeLabel(bytes: number): string {
  const index = Math.min(Math.max(Math.floor(Math.log(bytes || 1) / Math.log(1024)), 0), 3);
  const formatter = index === 0 ? wholeBytes : fractionalBytes;
  return formatter.format(bytes / 1024 ** index) + " " + ["B", "KB", "MB", "GB"][index];
}

function isUnmodifiedPrimaryClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function TerminalConfirmDialog({ command, threadId, environment, onClose }: {
  command: RpcThreadCommand | null;
  threadId: string;
  environment: ExperimentalThreadEnvironment | null;
  onClose: () => void;
}) {
  const pluginId = experimental_usePluginId();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (command) setDraft(command.code);
  }, [command]);

  const trimmed = draft.trim();
  const singleLinePaste = useMemo(() => sanitizeSingleLinePaste(draft), [draft]);
  const lineCount = draft.split("\n").length;
  const terminalTitle = command?.description?.slice(0, 48) || `Materials (${command?.language ?? "shell"})`;

  async function launch(mode: "paste" | "run") {
    if (!environment || submitting) return;
    if (mode === "paste" && !singleLinePaste) return;
    if (mode === "run" && !trimmed) return;
    setSubmitting(true);
    let sessionId: string | null = null;
    const forceCloseSession = (id: string) => {
      void sdk.terminals.close({ terminalId: id, mode: "force" }).catch(() => {});
    };
    try {
      const session = await sdk.terminals.create({
        scope: { kind: "thread", threadId },
        cols: 120,
        rows: 32,
        title: terminalTitle,
        start: mode === "run" ? { mode: "command", command: trimmed } : { mode: "shell" },
      });
      sessionId = session.id;

      if (!mountedRef.current) {
        if (mode === "paste") forceCloseSession(sessionId);
        return;
      }

      let opened = false;
      try {
        opened = await navigate.experimental_openTerminal({ terminalId: sessionId });
      } catch (error) {
        if (mode === "paste") forceCloseSession(sessionId);
        experimental_showErrorToast({
          error,
          fallbackMessage: mode === "run"
            ? "Command started, but couldn't open terminal panel"
            : "Couldn't open terminal panel",
        });
        if (mode === "run" && mountedRef.current) onClose();
        return;
      }

      if (!mountedRef.current) {
        if (mode === "paste") forceCloseSession(sessionId);
        return;
      }

      if (!opened) {
        if (mode === "paste") {
          forceCloseSession(sessionId);
          toast.error("Couldn't open terminal panel");
        } else {
          toast.error("Command started, but couldn't open terminal panel");
          onClose();
        }
        return;
      }

      if (mode === "paste" && singleLinePaste) {
        try {
          await sdk.terminals.input({
            terminalId: sessionId,
            dataBase64: encodeUtf8Base64(singleLinePaste),
          });
        } catch (error) {
          experimental_showErrorToast({
            error,
            fallbackMessage: "Terminal opened, but pasting the command failed",
          });
          if (mountedRef.current) onClose();
          return;
        }
      }

      if (mountedRef.current) onClose();
    } catch (error) {
      if (sessionId && mode === "paste") forceCloseSession(sessionId);
      experimental_showErrorToast({
        error,
        fallbackMessage: mode === "run" ? "Couldn't run command in terminal" : "Couldn't open terminal",
      });
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  return <Dialog.Root open={command !== null} onOpenChange={open => { if (!open && !submitting) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay
        className="tm-dialog-overlay"
        data-bb-portaled-overlay=""
        data-bb-plugin-root=""
        data-bb-plugin={pluginId}
      />
      <Dialog.Content
        className="tm-dialog"
        data-bb-portaled-overlay=""
        data-bb-plugin-root=""
        data-bb-plugin={pluginId}
      >
        <Dialog.Title className="tm-dialog-title">Open command in terminal</Dialog.Title>
        <Dialog.Description className="tm-dialog-desc">
          Review before running. Commands run inside this thread&apos;s environment with your host permissions.
        </Dialog.Description>
        <textarea
          className="tm-dialog-code"
          aria-label="Command to run"
          spellCheck={false}
          rows={Math.min(Math.max(lineCount, 3), 10)}
          value={draft}
          disabled={submitting}
          onChange={event => setDraft(event.target.value)}
        />
        {!singleLinePaste && trimmed && (
          <p className="tm-dialog-note">
            Multiline or control-character commands cannot be pasted without executing lines — use Run now or edit to a single line.
          </p>
        )}
        <div className="tm-dialog-actions">
          <button type="button" className="tm-action" disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="tm-action"
            disabled={submitting || !singleLinePaste || !environment}
            title={singleLinePaste ? "Open a shell and paste without pressing Enter" : "Single-line commands only"}
            onClick={() => void launch("paste")}
          >
            Paste without Enter
          </button>
          <button
            type="button"
            className="tm-action tm-action-primary"
            disabled={submitting || !trimmed || !environment}
            onClick={() => void launch("run")}
          >
            {submitting ? "Opening…" : "Run now"}
          </button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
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
  if (fileIconKind(ext) === "image") return <ImageGlyph />;
  return <Icon name={fileIconName(ext)} />;
}

function NativeSelect({ label, value, options, onValueChange, title }: {
  label: string;
  value: string;
  options: readonly SelectOption[];
  onValueChange: (value: string) => void;
  title?: string;
}) {
  const pluginId = experimental_usePluginId();
  return <Select.Root value={value} onValueChange={onValueChange}>
    <Select.Trigger className="tm-select-trigger" aria-label={label} title={title}>
      <Select.Value />
      <Select.Icon className="tm-select-chevron"><Icon name="ChevronDown" /></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Content className="tm-select-content" position="popper" sideOffset={4} collisionPadding={8}
        data-bb-portaled-overlay="" data-bb-plugin-root="" data-bb-plugin={pluginId}>
        <Select.Viewport className="tm-select-viewport">
          {options.map(option => (
            <Select.Item key={option.value} value={option.value} disabled={option.disabled} className="tm-select-item">
              <Select.ItemText>{option.label}</Select.ItemText>
              <Select.ItemIndicator className="tm-select-check"><Icon name="Check" /></Select.ItemIndicator>
            </Select.Item>
          ))}
        </Select.Viewport>
      </Select.Content>
    </Select.Portal>
  </Select.Root>;
}

function GoToMessageMenuItem({ menu, threadId, seq }: {
  menu: MenuPrimitives;
  threadId: string;
  seq: number;
}) {
  const navigate = useBbNavigate();
  const { Item, close } = menu;
  return <Item asChild>
    <a
      className="tm-menu-link"
      href={navigate.experimental_threadHref(threadId, { messageSeq: seq })}
      onClick={event => {
        close();
        if (isUnmodifiedPrimaryClick(event)) {
          event.preventDefault();
          navigate.toThread(threadId, { messageSeq: seq });
        }
      }}
    >
      Go to message
    </a>
  </Item>;
}

function InsertTextInChatItem({ Item, threadId, text, block, label = "Insert in chat" }: {
  Item: ComponentType<MenuItemProps>;
  threadId: string;
  text: string;
  block?: boolean;
  label?: string;
}) {
  const composers = useComposers();
  const composer = composers.find(item => item.scope.kind === "thread" && item.scope.threadId === threadId);
  if (!composer) return null;
  return <Item onSelect={() => {
    insertIntoComposer(composer, [text], { block, focus: true });
  }}>{label}</Item>;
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
    insertIntoComposer(composer, [makeThreadStorageFileMention(file), " "], { focus: true });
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
  const { Item, Separator, close } = menu;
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
          close();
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

function ItemContextMenu({ children, renderItems }: {
  children: ReactElement;
  renderItems: (menu: MenuPrimitives) => ReactNode;
}) {
  const pluginId = experimental_usePluginId();
  const [open, setOpen] = useState(false);
  const menu = useMemo<MenuPrimitives>(() => ({
    Item: ContextMenu.Item,
    Separator: ContextMenu.Separator,
    close: () => setOpen(false),
  }), []);
  return <ContextMenu.Root open={open} onOpenChange={setOpen}>
    <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content className="tm-file-menu" collisionPadding={8}
        data-bb-portaled-overlay="" data-bb-plugin-root=""
        data-bb-plugin={pluginId}>
        {renderItems(menu)}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>;
}

function ItemActionsButton({ label, renderItems, alwaysVisible }: {
  label: string;
  renderItems: (menu: MenuPrimitives) => ReactNode;
  alwaysVisible?: boolean;
}) {
  const pluginId = experimental_usePluginId();
  const [open, setOpen] = useState(false);
  const menu = useMemo<MenuPrimitives>(() => ({
    Item: DropdownMenu.Item,
    Separator: DropdownMenu.Separator,
    close: () => setOpen(false),
  }), []);
  return <DropdownMenu.Root open={open} onOpenChange={setOpen}>
    <DropdownMenu.Trigger asChild>
      <button
        type="button"
        className={alwaysVisible ? "tm-menu-btn tm-menu-btn-visible" : "tm-menu-btn"}
        aria-label={label}
        title="More actions"
      >
        <Icon name="MoreHorizontal" />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="tm-file-menu" align="end" sideOffset={4} collisionPadding={8}
        data-bb-portaled-overlay="" data-bb-plugin-root=""
        data-bb-plugin={pluginId}>
        {renderItems(menu)}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

function FileContextMenu({ children, spec }: { children: ReactElement; spec: FileActionSpec }) {
  return <ItemContextMenu renderItems={menu => <FileActionItems menu={menu} spec={spec} />}>
    {children}
  </ItemContextMenu>;
}

function FileActionsButton({ spec, alwaysVisible }: { spec: FileActionSpec; alwaysVisible?: boolean }) {
  return <ItemActionsButton
    label={"Actions for " + spec.file.name}
    alwaysVisible={alwaysVisible}
    renderItems={menu => <FileActionItems menu={menu} spec={spec} />}
  />;
}

function LinkActionItems({ menu, link, threadId }: {
  menu: MenuPrimitives;
  link: RpcThreadLink;
  threadId: string;
}) {
  const { Item, Separator, close } = menu;
  const insertText = formatMarkdownLink(link.title, link.url);
  return <>
    <Item asChild>
      <UrlLink className="tm-menu-link" href={link.url} onClick={() => close()}>Open link</UrlLink>
    </Item>
    <Item onSelect={() => void experimental_copyToClipboard({ text: link.url }).then(ok => {
      if (ok) toast.success("URL copied");
      else toast.error("Couldn't copy URL");
    })}>
      Copy URL
    </Item>
    <InsertTextInChatItem Item={Item} threadId={threadId} text={insertText} />
    <Separator className="tm-menu-sep" />
    <GoToMessageMenuItem menu={menu} threadId={threadId} seq={link.seq} />
  </>;
}

function LinkCard({ link, threadId }: { link: RpcThreadLink; threadId: string }) {
  const showUrl = link.title !== link.url;
  const renderItems = (menu: MenuPrimitives) => <LinkActionItems menu={menu} link={link} threadId={threadId} />;

  return <ItemContextMenu renderItems={renderItems}>
    <article className="tm-link">
      <Icon name="Link" />
      <div className="tm-link-body">
        <div className="tm-link-head">
          <UrlLink className="tm-url tm-truncate" data-tm-focusable="" href={link.url} title={link.title}>{link.title}</UrlLink>
          {link.count > 1 && <span className="tm-pill" title={`Mentioned in ${link.count} messages`}>×{link.count}</span>}
        </div>
        {showUrl && <span className="tm-subtle tm-truncate" title={link.url}>{link.url}</span>}
        <div className="tm-byline">
          <span className="tm-subtle">{link.role === "user" ? "You" : "Agent"} · {dateLabel.format(link.date)}</span>
        </div>
      </div>
      <ItemActionsButton label={"Actions for " + link.title} renderItems={renderItems} />
    </article>
  </ItemContextMenu>;
}

function CommandCard({ command, threadId, onOpenTerminal }: {
  command: RpcThreadCommand;
  threadId: string;
  onOpenTerminal?: (command: RpcThreadCommand) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [highlighted, setHighlighted] = useState(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
    };
  }, []);

  const lines = useMemo(() => command.code.split("\n"), [command.code]);
  const isLong = lines.length > 5;
  const previewCode = isLong && !highlighted ? lines.slice(0, 5).join("\n") + "\n…" : command.code;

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

  const fenceInsert = formatFencedCommand(command.language, command.code);
  const renderItems = (menu: MenuPrimitives) => {
    const { Item, Separator, close } = menu;
    return <>
      <Item onSelect={() => void copy()}>Copy command</Item>
      <Item onSelect={() => setHighlighted(prev => !prev)}>
        {highlighted ? "Compact view" : "Syntax highlight"}
      </Item>
      <Item
        disabled={!onOpenTerminal}
        onSelect={() => {
          close();
          if (onOpenTerminal) {
            setTimeout(() => {
              if (mountedRef.current) onOpenTerminal(command);
            }, 0);
          }
        }}
      >
        {onOpenTerminal ? "Open in terminal…" : "Open in terminal (no environment)"}
      </Item>
      <InsertTextInChatItem Item={Item} threadId={threadId} text={fenceInsert} block />
      <Separator className="tm-menu-sep" />
      <GoToMessageMenuItem menu={menu} threadId={threadId} seq={command.seq} />
    </>;
  };

  const exitBadge = command.source !== "executed"
    ? null
    : command.status === "error" || (typeof command.exitCode === "number" && command.exitCode !== 0)
      ? { label: typeof command.exitCode === "number" ? `exit ${command.exitCode}` : "failed", cls: "tm-cmd-pill tm-cmd-pill-err" }
      : command.status === "interrupted"
        ? { label: "interrupted", cls: "tm-cmd-pill tm-cmd-pill-warn" }
        : command.status === "pending"
          ? { label: "running", cls: "tm-cmd-pill" }
          : typeof command.exitCode === "number" && command.exitCode === 0
            ? { label: "exit 0", cls: "tm-cmd-pill tm-cmd-pill-ok" }
            : null;

  return <ItemContextMenu renderItems={renderItems}>
    <article className="tm-command">
      <div className="tm-byline">
        <span className="tm-subtle">{command.language} · {dateLabel.format(command.date)}</span>
        {command.source === "executed" && <span className="tm-cmd-pill">Executed</span>}
        {exitBadge && <span className={exitBadge.cls}>{exitBadge.label}</span>}
        <div className="tm-command-actions">
          {(isLong || highlighted) && <button
            type="button"
            className="tm-action tm-code-toggle"
            aria-pressed={highlighted}
            title={highlighted ? "Compact view" : "Expand with syntax highlighting"}
            onClick={() => setHighlighted(prev => !prev)}
          >
            <Icon name="Code" />
            <span>{highlighted ? "Compact" : `Expand (${lines.length})`}</span>
          </button>}
          <button type="button" className="tm-action" onClick={() => void copy()}>
            <Icon name={copied ? "Check" : "Copy"} />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <ItemActionsButton label={`Actions for ${command.language} command`} renderItems={renderItems} />
        </div>
      </div>
      {command.description && command.description !== command.code && (
        <div className="tm-cmd-desc tm-subtle tm-truncate" title={command.description}>{command.description}</div>
      )}
      {highlighted
        ? <div className="tm-source-wrap">
            <SourceCode
              content={command.code}
              path={`command.${commandFileExt(command.language, command.shell)}`}
              overflow="wrap"
              className="tm-source-code"
            />
          </div>
        : <pre tabIndex={0} data-tm-focusable="" aria-label={`${command.language} command`}><code>{previewCode}</code></pre>}
    </article>
  </ItemContextMenu>;
}

function Thumbnail({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return <div className="tm-thumbnail">
    {failed ? <ImageGlyph /> : <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
  </div>;
}

function TabSkeleton({ view }: { view: View }) {
  if (view === "images") {
    return <div className="tm-skeleton tm-skeleton-gallery" role="status" aria-label="Loading">
      {Array.from({ length: 4 }, (_, index) => <span key={index} className="tm-skeleton-card" aria-hidden="true" />)}
    </div>;
  }
  if (view === "commands") {
    return <div className="tm-skeleton" role="status" aria-label="Loading">
      {Array.from({ length: 2 }, (_, index) => <span key={index} className="tm-skeleton-code" aria-hidden="true" />)}
    </div>;
  }
  if (view === "links") {
    return <div className="tm-skeleton" role="status" aria-label="Loading">
      {Array.from({ length: 3 }, (_, index) => <span key={index} className="tm-skeleton-link" aria-hidden="true" />)}
    </div>;
  }
  return <div className="tm-skeleton" role="status" aria-label="Loading">
    {Array.from({ length: 5 }, (_, index) => <span key={index} className="tm-skeleton-row" aria-hidden="true" />)}
  </div>;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isInteractiveOverlayOrCode(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest(
    '[role="menu"], [role="menubar"], [role="listbox"], [role="combobox"], [role="dialog"], [aria-haspopup="menu"], [aria-haspopup="listbox"], [data-bb-portaled-overlay], .tm-source-wrap',
  ));
}

function Materials({ threadId, environment }: { threadId: string; environment: ExperimentalThreadEnvironment | null }) {
  const rpc = useRpc<typeof materialsRpc>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const visible = experimental_useTabVisible();
  const panelTabs = experimental_usePanelTabs();
  const id = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const initialPrefs = useMemo(() => readPrefs(pluginId), [pluginId]);
  const [view, setView] = useState<View>("files");
  const [queries, setQueries] = useState<Record<View, string>>({ files: "", images: "", links: "", commands: "" });
  const [sorts, setSorts] = useState<Record<View, Sort>>(initialPrefs.sorts);
  const [groupByFormat, setGroupByFormat] = useState(initialPrefs.groupByFormat);
  const [format, setFormat] = useState(ALL_VALUE);
  const [imageSource, setImageSource] = useState<ImageSourceFilter>("all");
  const [linkRole, setLinkRole] = useState<RoleFilter>("all");
  const [linkDomain, setLinkDomain] = useState(ALL_VALUE);
  const [commandSource, setCommandSource] = useState<CommandSourceFilter>("all");
  const [shellFilter, setShellFilter] = useState<ShellFilter>("all");
  const [terminalCommand, setTerminalCommand] = useState<RpcThreadCommand | null>(null);
  const [messageSeqFilter, setMessageSeqFilter] = useState<number | null>(null);
  const [lightboxPath, setLightboxPath] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [findingOrigin, setFindingOrigin] = useState(false);
  const [originStatus, setOriginStatus] = useState("");
  const originRequestIdRef = useRef(0);
  const originAbortRef = useRef<AbortController | null>(null);
  const [manualRefreshCount, setManualRefreshCount] = useState(0);
  const openedByMaterials = useMaterialsOpenedFiles(threadId);
  const [skeletonReady, setSkeletonReady] = useState(false);

  const cancelOriginSearch = useCallback(() => {
    originRequestIdRef.current += 1;
    originAbortRef.current?.abort();
    originAbortRef.current = null;
    setFindingOrigin(false);
    setOriginStatus("");
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      originRequestIdRef.current += 1;
      originAbortRef.current?.abort();
      originAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!visible) cancelOriginSearch();
  }, [visible, cancelOriginSearch]);

  useEffect(() => {
    writePrefs(pluginId, { sorts, groupByFormat });
  }, [pluginId, sorts, groupByFormat]);

  const materialsInput = useMemo(() => ({ threadId }), [threadId]);
  const materialsQuery = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listMaterials",
    input: materialsInput,
    enabled: visible,
  });
  const snapshot = materialsQuery.data ?? null;

  const filePaths = useMemo(
    () => snapshot?.files.map(file => file.path) ?? [],
    [snapshot],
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
  const prevStorageMetaRef = useRef<{ version: number; key: string; manual: number } | null>(null);
  useEffect(() => {
    if (!visible || !snapshot) return;
    const prev = prevStorageMetaRef.current;
    const next = { version: snapshot.storageVersion, key: filePathsKey, manual: manualRefreshCount };
    prevStorageMetaRef.current = next;
    if (
      prev !== null &&
      prev.key === next.key &&
      (prev.version !== next.version || prev.manual !== next.manual) &&
      filePaths.length > 0
    ) {
      void refetchMetadataRef.current();
    }
  }, [visible, snapshot, filePathsKey, filePaths.length, manualRefreshCount]);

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

  const storageRoot = snapshot?.root ?? "";
  const windowsRoot = isWindowsRoot(storageRoot);
  const normalizePanelPath = useCallback(
    (path: string) => {
      const slash = path.replaceAll("\\", "/");
      return windowsRoot ? slash.toLowerCase() : slash;
    },
    [windowsRoot],
  );

  const openFilePaths = useMemo(() => {
    const open = new Set<string>();
    for (const tab of panelTabs.tabs) {
      if (tab.detail.kind === "file") {
        open.add(normalizePanelPath(tab.detail.path));
      }
    }
    return open;
  }, [panelTabs.tabs, normalizePanelPath]);

  const storageFullPath = useCallback((path: string) => {
    if (!storageRoot) return path;
    const sep = storageRoot.includes("\\") ? "\\" : "/";
    const normalizedRoot = storageRoot.replace(/[\\/]+$/u, "");
    return normalizedRoot + sep + (sep === "\\" ? path.replaceAll("/", "\\") : path);
  }, [storageRoot]);

  const prevOpenFilePathsRef = useRef<ReadonlySet<string>>(openFilePaths);
  useEffect(() => {
    const prevOpen = prevOpenFilePathsRef.current;
    prevOpenFilePathsRef.current = openFilePaths;
    if (prevOpen === openFilePaths || openedByMaterials.size === 0) return;
    pruneMaterialsOpenedFiles(threadId, path => {
      const relKey = normalizePanelPath(path);
      const fullKey = storageRoot ? normalizePanelPath(storageFullPath(path)) : null;
      const wasOpen = prevOpen.has(relKey) || (fullKey !== null && prevOpen.has(fullKey));
      const isOpen = openFilePaths.has(relKey) || (fullKey !== null && openFilePaths.has(fullKey));
      return isOpen || !wasOpen;
    });
  }, [threadId, openFilePaths, openedByMaterials.size, storageRoot, storageFullPath, normalizePanelPath]);

  const isFileOpenInPanel = useCallback((path: string) => {
    if (openFilePaths.size === 0) return false;
    if (storageRoot && openFilePaths.has(normalizePanelPath(storageFullPath(path)))) {
      return true;
    }
    return openedByMaterials.has(path) && openFilePaths.has(normalizePanelPath(path));
  }, [openFilePaths, storageRoot, storageFullPath, normalizePanelPath, openedByMaterials]);

  const allFiles = useMemo(() => snapshot?.files ?? [], [snapshot]);
  const originMap = useMemo(() => {
    const map = new Map<string, RpcFileOrigin>();
    for (const entry of snapshot?.origins ?? []) {
      map.set(entry.path, entry);
    }
    return map;
  }, [snapshot?.origins]);
  const allAttachments = useMemo(() => snapshot?.attachments ?? [], [snapshot]);
  const allLinks = useMemo(() => snapshot?.links ?? [], [snapshot]);
  const allCommands = useMemo(() => snapshot?.commands ?? [], [snapshot]);

  const allImages = useMemo(() => [
    ...allFiles.filter(file => imageFormats.has(extension(file.name))).map(file => {
      const origin = originMap.get(file.path);
      return {
        ...file,
        src: storageImageUrl(threadId, file.path),
        origin: origin as RpcMessageOrigin | undefined,
        seqs: origin?.seqs ?? [],
        info: metadata.get(file.path),
        attachment: undefined as RpcAttachmentImage | undefined,
      };
    }),
    ...allAttachments.map(attachment => ({
      name: attachment.name,
      path: attachment.url,
      src: attachment.url,
      origin: attachment as RpcMessageOrigin,
      seqs: attachment.seqs,
      info: undefined as FileMetadata | undefined,
      attachment,
    })),
  ], [allFiles, originMap, metadata, allAttachments, threadId]);

  // Apply messageSeq / view target requested by messageAction or Thread Info section
  const pendingTarget = useMaterialsTarget(threadId);
  useEffect(() => {
    if (!pendingTarget || !visible) return;
    if (typeof pendingTarget.messageSeq === "number" && !pendingTarget.view && !snapshot) {
      return;
    }
    if (pendingTarget.messageSeq !== undefined) {
      setMessageSeqFilter(pendingTarget.messageSeq);
    }
    if (pendingTarget.view) {
      setView(pendingTarget.view);
    } else if (typeof pendingTarget.messageSeq === "number" && snapshot) {
      const seq = pendingTarget.messageSeq;
      const hasInView: Record<View, boolean> = {
        files: allFiles.some(file => originMap.get(file.path)?.seqs.includes(seq)),
        images: allImages.some(image => image.seqs.includes(seq)),
        links: allLinks.some(link => link.seqs.includes(seq)),
        commands: allCommands.some(command => command.seq === seq),
      };
      if (!hasInView[view]) {
        const firstMatch = tabs.find(tab => hasInView[tab.id]);
        if (firstMatch) setView(firstMatch.id);
      }
    }
    consumeMaterialsTarget(threadId, pendingTarget.id);
  }, [pendingTarget, visible, snapshot, threadId, view, allFiles, originMap, allImages, allLinks, allCommands]);

  // Apply messageSeq scope before tab-specific filters and search
  const scopedFiles = useMemo(
    () => messageSeqFilter === null
      ? allFiles
      : allFiles.filter(file => originMap.get(file.path)?.seqs.includes(messageSeqFilter)),
    [allFiles, originMap, messageSeqFilter],
  );
  const scopedImages = useMemo(
    () => messageSeqFilter === null
      ? allImages
      : allImages.filter(image => image.seqs.includes(messageSeqFilter)),
    [allImages, messageSeqFilter],
  );
  const scopedLinks = useMemo(
    () => messageSeqFilter === null
      ? allLinks
      : allLinks.filter(link => link.seqs.includes(messageSeqFilter)),
    [allLinks, messageSeqFilter],
  );
  const scopedCommands = useMemo(
    () => messageSeqFilter === null
      ? allCommands
      : allCommands.filter(command => command.seq === messageSeqFilter),
    [allCommands, messageSeqFilter],
  );

  const availableFormats = useMemo(
    () => [...new Set(scopedFiles.map(file => extension(file.name)))].sort(compareExtensions),
    [scopedFiles],
  );
  const availableDomains = useMemo(
    () => [...new Set(scopedLinks.map(link => linkHost(link.url)).filter(Boolean))].sort(names.compare),
    [scopedLinks],
  );

  const decodedFormat = decodeFormatValue(format);
  const activeFormat = decodedFormat !== null && availableFormats.includes(decodedFormat) ? format : ALL_VALUE;
  const activeFormatExt = activeFormat !== ALL_VALUE ? decodedFormat : null;
  const activeDomain = linkDomain !== ALL_VALUE && availableDomains.includes(linkDomain) ? linkDomain : ALL_VALUE;

  const rawSort = sorts[view];
  const sort: Sort = view === "files" && !metadata.size && rawSort !== "name" ? "name"
    : view === "images" && !metadata.size && rawSort === "largest" ? "newest"
    : rawSort;
  const filesSort: Sort = !metadata.size && sorts.files !== "name" ? "name" : sorts.files;
  const imagesSort: Sort = !metadata.size && sorts.images === "largest" ? "newest" : sorts.images;

  const openFile = useCallback((file: FileEntry) => {
    const opened = navigate.experimental_openFilePreview({
      target: { kind: "thread-storage", threadId, path: file.path },
      location: null,
    });
    if (opened) {
      recordMaterialsOpenedFile(threadId, file.path);
    } else {
      toast.error("Couldn't open preview for " + file.name);
    }
  }, [navigate, threadId]);

  const filesByFormat = useMemo(
    () => activeFormatExt === null
      ? scopedFiles
      : scopedFiles.filter(file => extension(file.name) === activeFormatExt),
    [scopedFiles, activeFormatExt],
  );
  const imagesBySource = useMemo(
    () => imageSource === "all"
      ? scopedImages
      : scopedImages.filter(image => imageSource === "attachment" ? Boolean(image.attachment) : !image.attachment),
    [scopedImages, imageSource],
  );
  const linksByFacets = useMemo(
    () => scopedLinks.filter(link =>
      (linkRole === "all" || link.role === linkRole) &&
      (activeDomain === ALL_VALUE || linkHost(link.url) === activeDomain),
    ),
    [scopedLinks, linkRole, activeDomain],
  );
  const commandsByFacets = useMemo(
    () => scopedCommands.filter(command =>
      (commandSource === "all" || command.source === commandSource) &&
      (shellFilter === "all" || command.shell === shellFilter),
    ),
    [scopedCommands, commandSource, shellFilter],
  );

  const filteredFiles = useMemo(() => {
    const q = queries.files.trim();
    const matched = q
      ? [...experimental_searchPickerOptions({
          options: filesByFormat,
          query: q,
          getLabel: file => file.name,
          getAliases: file => [file.path, extension(file.name)],
        })]
      : [...filesByFormat];
    const shouldGroup = groupByFormat && !q;
    matched.sort((a, b) => {
      if (shouldGroup) {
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
    return matched;
  }, [filesByFormat, queries.files, groupByFormat, metadata, filesSort]);

  const fileGroups = useMemo(() => {
    const searching = Boolean(queries.files.trim());
    if (!groupByFormat || searching) return [{ key: "__all__", label: "", files: filteredFiles }];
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
  }, [filteredFiles, groupByFormat, queries.files]);

  const filteredImages = useMemo(() => {
    const q = queries.images.trim();
    const matched = q
      ? [...experimental_searchPickerOptions({
          options: imagesBySource,
          query: q,
          getLabel: image => image.name,
          getAliases: image => [image.path, image.attachment ? "attachment" : "storage"],
        })]
      : [...imagesBySource];
    matched.sort((a, b) => {
      const order = imagesSort === "largest" ? (b.info?.size ?? -1) - (a.info?.size ?? -1)
        : imagesSort === "newest" ? (b.info?.modified ?? b.origin?.date ?? -1) - (a.info?.modified ?? a.origin?.date ?? -1) : 0;
      return order || names.compare(a.name, b.name);
    });
    return matched;
  }, [imagesBySource, queries.images, imagesSort]);

  const filteredLinks = useMemo(() => {
    const q = queries.links.trim();
    const matched = q
      ? [...experimental_searchPickerOptions({
          options: linksByFacets,
          query: q,
          getLabel: link => link.title,
          getAliases: link => [link.url, linkHost(link.url)],
        })]
      : [...linksByFacets];
    matched.sort((a, b) => sorts.links === "name" ? names.compare(a.title, b.title) : b.seq - a.seq);
    return matched;
  }, [linksByFacets, queries.links, sorts.links]);

  const filteredCommands = useMemo(() => {
    const q = queries.commands.trim();
    const matched = q
      ? [...experimental_searchPickerOptions({
          options: commandsByFacets,
          query: q,
          getLabel: command => command.code,
          getAliases: command => [command.language, command.shell, command.source, command.description ?? ""],
        })]
      : [...commandsByFacets];
    matched.sort((a, b) => (sorts.commands === "oldest" ? a.seq - b.seq : b.seq - a.seq) || a.index - b.index);
    return matched;
  }, [commandsByFacets, queries.commands, sorts.commands]);

  const activeCount = { files: filteredFiles.length, images: filteredImages.length, links: filteredLinks.length, commands: filteredCommands.length }[view];
  const counts = { files: scopedFiles.length, images: scopedImages.length, links: scopedLinks.length, commands: scopedCommands.length };
  const currentQuery = queries[view].trim();

  // Cross-tab match hints computed only when current search yields zero items, honoring target tab filters.
  const crossTabMatches = useMemo(() => {
    if (!currentQuery || activeCount > 0) return [];
    const results: { view: View; label: string; count: number }[] = [];
    if (view !== "files") {
      const count = experimental_searchPickerOptions({
        options: filesByFormat,
        query: currentQuery,
        getLabel: f => f.name,
        getAliases: f => [f.path, extension(f.name)],
      }).length;
      if (count > 0) results.push({ view: "files", label: "Files", count });
    }
    if (view !== "images") {
      const count = experimental_searchPickerOptions({
        options: imagesBySource,
        query: currentQuery,
        getLabel: i => i.name,
        getAliases: i => [i.path, i.attachment ? "attachment" : "storage"],
      }).length;
      if (count > 0) results.push({ view: "images", label: "Images", count });
    }
    if (view !== "links") {
      const count = experimental_searchPickerOptions({
        options: linksByFacets,
        query: currentQuery,
        getLabel: l => l.title,
        getAliases: l => [l.url, linkHost(l.url)],
      }).length;
      if (count > 0) results.push({ view: "links", label: "Links", count });
    }
    if (view !== "commands") {
      const count = experimental_searchPickerOptions({
        options: commandsByFacets,
        query: currentQuery,
        getLabel: c => c.code,
        getAliases: c => [c.language, c.shell, c.source, c.description ?? ""],
      }).length;
      if (count > 0) results.push({ view: "commands", label: "Commands", count });
    }
    return results;
  }, [currentQuery, activeCount, view, filesByFormat, imagesBySource, linksByFacets, commandsByFacets]);

  const lightboxIndex = lightboxPath !== null ? filteredImages.findIndex(image => image.path === lightboxPath) : -1;
  const activeLightbox = lightboxIndex >= 0 ? filteredImages[lightboxIndex] : null;

  const fromHistory = view === "links" || view === "commands";
  const hasMore = Boolean(snapshot?.hasMore);
  const historyTruncated = Boolean(snapshot?.historyTruncated);
  const historyError = Boolean(snapshot?.historyError);
  const storageError = Boolean(snapshot?.storageError);
  const queryError = Boolean(materialsQuery.error);
  const noData = !snapshot;
  const loading = materialsQuery.isLoading && noData;

  useEffect(() => {
    if (!loading) {
      setSkeletonReady(false);
      return;
    }
    const timer = setTimeout(() => setSkeletonReady(true), 150);
    return () => clearTimeout(timer);
  }, [loading]);

  const activeFilterCount = (
    (view === "files" && activeFormat !== ALL_VALUE ? 1 : 0) +
    (view === "images" && imageSource !== "all" ? 1 : 0) +
    (view === "links" && linkRole !== "all" ? 1 : 0) +
    (view === "links" && activeDomain !== ALL_VALUE ? 1 : 0) +
    (view === "commands" && commandSource !== "all" ? 1 : 0) +
    (view === "commands" && shellFilter !== "all" ? 1 : 0)
  );
  const hasNonDefaultSort = sort !== defaultSorts[view] || (view === "files" && !groupByFormat);
  const hasAnyFilter = Boolean(currentQuery) || activeFilterCount > 0;
  const refreshing = materialsQuery.isFetching || loadingOlder;
  const sortUnavailableHint = !metadata.size ? "Date and size sorting requires host file metadata" : undefined;

  function resetTabFilters() {
    setQueries(prev => ({ ...prev, [view]: "" }));
    if (view === "files") setFormat(ALL_VALUE);
    if (view === "images") setImageSource("all");
    if (view === "links") {
      setLinkRole("all");
      setLinkDomain(ALL_VALUE);
    }
    if (view === "commands") {
      setCommandSource("all");
      setShellFilter("all");
    }
  }

  async function loadEarlierMessages() {
    if (!hasMore || loadingOlder) return;
    setLoadingOlder(true);
    setOlderError(false);
    try {
      await rpc.call("loadEarlier", { threadId });
    } catch (error) {
      if (mountedRef.current) setOlderError(true);
      experimental_showErrorToast({ error, fallbackMessage: "Couldn't load earlier messages" });
    } finally {
      if (mountedRef.current) setLoadingOlder(false);
    }
  }

  async function goToFileMessage(file: FileEntry, origin?: RpcMessageOrigin) {
    setOriginStatus("");
    if (origin) {
      navigate.toThread(threadId, { messageSeq: origin.seq });
      return;
    }
    if (!hasMore) {
      setOriginStatus(
        historyError ? "Couldn't load messages. Refresh and try again."
          : historyTruncated ? `Not found in the latest ${snapshot?.messageCount ?? 0} messages (index limit reached).`
          : "No message found for " + file.name + ".",
      );
      return;
    }
    originAbortRef.current?.abort();
    const controller = new AbortController();
    originAbortRef.current = controller;
    const reqId = ++originRequestIdRef.current;
    setFindingOrigin(true);
    setOriginStatus("Finding the message for " + file.name + "…");
    try {
      const result = await sdk.plugins.callRpc({
        pluginId,
        method: "findFileOrigin",
        input: { threadId, path: file.path },
        outputSchema: materialsRpc.findFileOrigin.output,
        signal: controller.signal,
      });
      if (controller.signal.aborted || originRequestIdRef.current !== reqId || !mountedRef.current || !visibleRef.current) {
        return;
      }
      if (result.status === "found" && result.origin) {
        setOriginStatus("");
        navigate.toThread(threadId, { messageSeq: result.origin.seq });
      } else if (result.status === "limit-reached") {
        setOriginStatus(`Not found within the search limit for ${file.name}.`);
      } else if (result.status === "superseded") {
        setOriginStatus("History changed while searching. Try again.");
      } else if (result.status === "error") {
        setOriginStatus("Couldn't search earlier messages. Try again.");
      } else {
        setOriginStatus("No message found for " + file.name + ".");
      }
    } catch (error) {
      if (controller.signal.aborted || originRequestIdRef.current !== reqId || !mountedRef.current || !visibleRef.current) {
        return;
      }
      if (error instanceof Error && error.name === "AbortError") return;
      setOriginStatus("Couldn't search earlier messages. Try again.");
      experimental_showErrorToast({ error, fallbackMessage: "Couldn't search earlier messages" });
    } finally {
      if (originAbortRef.current === controller) originAbortRef.current = null;
      if (originRequestIdRef.current === reqId && mountedRef.current) setFindingOrigin(false);
    }
  }

  function selectView(next: View) {
    if (next === view) return;
    if (findingOrigin) cancelOriginSearch();
    setOriginStatus("");
    setView(next);
  }

  async function refresh() {
    cancelOriginSearch();
    setOlderError(false);
    await materialsQuery.refetch();
    if (mountedRef.current) setManualRefreshCount(count => count + 1);
  }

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

  function handlePanelKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Node) || !rootRef.current?.contains(target)) return;
    if (isEditableElement(target) || isInteractiveOverlayOrCode(target)) return;
    if (experimental_matchesShortcutKey(event, "/")) {
      event.preventDefault();
      searchInputRef.current?.focus();
      return;
    }
    if (!contentRef.current?.contains(target)) return;
    const moveNext = event.key === "ArrowDown" || experimental_matchesShortcutKey(event, "j");
    const movePrev = event.key === "ArrowUp" || experimental_matchesShortcutKey(event, "k");
    if (!moveNext && !movePrev) return;
    const items = Array.from(contentRef.current.querySelectorAll<HTMLElement>("[data-tm-focusable]"));
    if (!items.length) return;
    event.preventDefault();
    const active = document.activeElement as HTMLElement | null;
    const currentIndex = active ? items.indexOf(active) : -1;
    const nextIndex = moveNext
      ? (currentIndex < 0 ? 0 : Math.min(currentIndex + 1, items.length - 1))
      : (currentIndex <= 0 ? 0 : currentIndex - 1);
    items[nextIndex]?.focus();
  }

  const sortOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [];
    if (view !== "commands") list.push({ value: "name", label: "By name" });
    list.push({ value: "newest", label: "Newest first", disabled: view === "files" && !metadata.size });
    if (view === "files" || view === "commands") {
      list.push({ value: "oldest", label: "Oldest first", disabled: view === "files" && !metadata.size });
    }
    if (!fromHistory) {
      list.push({ value: "largest", label: "Largest first", disabled: !metadata.size });
    }
    return list;
  }, [view, fromHistory, metadata.size]);

  const formatOptions = useMemo<SelectOption[]>(() => [
    { value: ALL_VALUE, label: "All formats" },
    ...availableFormats.map(item => ({
      value: formatOptionValue(item),
      label: item.toUpperCase() || "No extension",
    })),
  ], [availableFormats]);

  const domainOptions = useMemo<SelectOption[]>(() => [
    { value: ALL_VALUE, label: "All domains" },
    ...availableDomains.map(host => ({ value: host, label: host })),
  ], [availableDomains]);

  const tabBlockingError = (queryError && noData)
    ? "Couldn't load materials"
    : (view === "files" && storageError && activeCount === 0)
      ? "Couldn't list thread storage files"
      : (view === "images" && storageError && historyError && activeCount === 0)
        ? "Couldn't load images"
        : (fromHistory && historyError && activeCount === 0)
          ? "Couldn't load messages"
          : null;

  const showFooter = Boolean(
    originStatus ||
    hasMore ||
    historyTruncated ||
    (!fromHistory && snapshot?.truncated) ||
    (!noData && (queryError || historyError || (!fromHistory && storageError))),
  );

  return <div className="tm" ref={rootRef} onKeyDown={handlePanelKeyDown}>
    <div className="tm-controls">
      <div className="tm-tabs" role="tablist" aria-label="Thread materials" onKeyDown={handleTabs}>
        {tabs.map(tab => <button key={tab.id} type="button" role="tab" id={id + tab.id}
          aria-selected={view === tab.id} aria-controls={id + "panel"} tabIndex={view === tab.id ? 0 : -1}
          onClick={() => selectView(tab.id)}>
          <span className="tm-tab-label">{tab.label}</span>
          <span className="tm-count">{counts[tab.id]}</span>
        </button>)}
      </div>

      <div className="tm-toolbar">
        <div className="tm-search">
          <Icon name="Search" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="Search materials"
            value={queries[view]}
            placeholder={view === "links" ? "Search links (/)…" : view === "commands" ? "Search commands (/)…" : "Search materials (/)…"}
            onChange={event => setQueries(prev => ({ ...prev, [view]: event.target.value }))}
            onKeyDown={event => {
              if (event.key === "Escape" && queries[view]) {
                event.stopPropagation();
                event.preventDefault();
                setQueries(prev => ({ ...prev, [view]: "" }));
              }
            }}
          />
          {queries[view] && <button
            type="button"
            className="tm-search-clear"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => setQueries(prev => ({ ...prev, [view]: "" }))}
          >
            <Icon name="X" />
          </button>}
        </div>

        <Popover.Root>
          <Popover.Trigger asChild>
            <button
              type="button"
              className={activeFilterCount > 0 || hasNonDefaultSort ? "tm-tool-btn tm-tool-btn-active" : "tm-tool-btn"}
              aria-label="Filter and sort"
              title="Filter & sort"
            >
              <Icon name="SlidersHorizontal" />
              {activeFilterCount > 0 && <span className="tm-tool-badge">{activeFilterCount}</span>}
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="tm-popover" align="end" sideOffset={6} collisionPadding={8}
              data-bb-portaled-overlay="" data-bb-plugin-root="" data-bb-plugin={pluginId}>
              <div className="tm-popover-head">
                <span>Filter &amp; Sort</span>
                {activeFilterCount > 0 && <button type="button" className="tm-link-btn" onClick={resetTabFilters}>Reset</button>}
              </div>

              <div className="tm-popover-field">
                <span className="tm-popover-label">Sort</span>
                <NativeSelect
                  label="Sort"
                  title={sortUnavailableHint}
                  value={sort}
                  options={sortOptions}
                  onValueChange={next => setSorts(prev => ({ ...prev, [view]: next as Sort }))}
                />
                {sortUnavailableHint && !fromHistory && <span className="tm-popover-hint">{sortUnavailableHint}</span>}
              </div>

              {view === "files" && <>
                <div className="tm-popover-field">
                  <span className="tm-popover-label">Format</span>
                  <NativeSelect
                    label="File format"
                    value={activeFormat}
                    options={formatOptions}
                    onValueChange={setFormat}
                  />
                </div>
                <label className="tm-group-toggle">
                  <input type="checkbox" checked={groupByFormat} onChange={event => setGroupByFormat(event.target.checked)} />
                  <span>Group by type</span>
                </label>
              </>}

              {view === "images" && <div className="tm-popover-field">
                <span className="tm-popover-label">Source</span>
                <NativeSelect
                  label="Image source"
                  value={imageSource}
                  options={[
                    { value: "all", label: "All images" },
                    { value: "storage", label: "Thread storage" },
                    { value: "attachment", label: "Attachments" },
                  ]}
                  onValueChange={next => setImageSource(next as ImageSourceFilter)}
                />
              </div>}

              {view === "links" && <>
                <div className="tm-popover-field">
                  <span className="tm-popover-label">Author</span>
                  <NativeSelect
                    label="Link author"
                    value={linkRole}
                    options={[
                      { value: "all", label: "All messages" },
                      { value: "user", label: "You" },
                      { value: "assistant", label: "Agent" },
                    ]}
                    onValueChange={next => setLinkRole(next as RoleFilter)}
                  />
                </div>
                {availableDomains.length > 1 && <div className="tm-popover-field">
                  <span className="tm-popover-label">Domain</span>
                  <NativeSelect
                    label="Link domain"
                    value={activeDomain}
                    options={domainOptions}
                    onValueChange={setLinkDomain}
                  />
                </div>}
              </>}

              {view === "commands" && <>
                <div className="tm-popover-field">
                  <span className="tm-popover-label">Source</span>
                  <NativeSelect
                    label="Command source"
                    value={commandSource}
                    options={[
                      { value: "all", label: "All commands" },
                      { value: "suggested", label: "Suggested" },
                      { value: "executed", label: "Executed" },
                    ]}
                    onValueChange={next => setCommandSource(next as CommandSourceFilter)}
                  />
                </div>
                <div className="tm-popover-field">
                  <span className="tm-popover-label">Shell</span>
                  <NativeSelect
                    label="Shell"
                    value={shellFilter}
                    options={[
                      { value: "all", label: "All shells" },
                      { value: "posix", label: "Bash / POSIX" },
                      { value: "powershell", label: "PowerShell" },
                      { value: "cmd", label: "cmd / Batch" },
                    ]}
                    onValueChange={next => setShellFilter(next as ShellFilter)}
                  />
                </div>
              </>}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        <button className="tm-tool-btn" type="button" title="Refresh" aria-label="Refresh"
          disabled={refreshing} onClick={() => void refresh()}>
          <Icon name="ArrowReloadHorizontal" className={refreshing ? "tm-spin" : undefined} />
        </button>
      </div>

      {messageSeqFilter !== null && <div className="tm-scope-bar">
        <span className="tm-truncate">Message #{messageSeqFilter}</span>
        <button
          type="button"
          className="tm-link-btn"
          onClick={() => navigate.toThread(threadId, { messageSeq: messageSeqFilter })}
        >
          Jump
        </button>
        <button
          type="button"
          className="tm-scope-clear"
          aria-label="Show all thread materials"
          title="Show all materials"
          onClick={() => setMessageSeqFilter(null)}
        >
          <Icon name="X" />
        </button>
      </div>}
    </div>

    <div className="tm-content" ref={contentRef} id={id + "panel"} role="tabpanel" aria-labelledby={id + view}>
      {loading ? (skeletonReady ? <TabSkeleton view={view} /> : null)
        : tabBlockingError ? <div className="tm-empty" role="alert">
          <p>{tabBlockingError}</p>
          <button className="tm-action" type="button" onClick={() => void refresh()}>Retry</button>
        </div> : activeCount === 0 ? <div className="tm-empty">
          {view === "images" ? <ImageGlyph /> : <Icon name={view === "files" ? "FolderOpen" : view === "links" ? "Link" : "Terminal"} />}
          <p>
            {messageSeqFilter !== null && !hasAnyFilter
              ? `No ${view} in message #${messageSeqFilter}`
              : hasAnyFilter
                ? (currentQuery ? `No matches for "${currentQuery}"` : "No matches for current filters")
                : tabs.find(tab => tab.id === view)?.empty}
          </p>
          {crossTabMatches.length > 0 && <div className="tm-cross-matches">
            <span className="tm-subtle">Found in:</span>
            {crossTabMatches.map(match => (
              <button
                key={match.view}
                type="button"
                className="tm-chip-btn"
                onClick={() => {
                  setQueries(prev => ({ ...prev, [match.view]: queries[view] }));
                  selectView(match.view);
                }}
              >
                {match.label} ({match.count})
              </button>
            ))}
          </div>}
          {(hasAnyFilter || messageSeqFilter !== null) && <div className="tm-empty-actions">
            {hasAnyFilter && <button className="tm-action" type="button" onClick={resetTabFilters}>Clear filters</button>}
            {messageSeqFilter !== null && <button className="tm-action" type="button" onClick={() => setMessageSeqFilter(null)}>Show all thread materials</button>}
          </div>}
        </div> : null}

      {view === "files" && fileGroups.map(group => <section key={group.key}>
        {groupByFormat && group.label && <h3 className="tm-group">{group.label}</h3>}
        {group.files.map(file => {
          const kind = extension(file.name);
          const info = metadata.get(file.path);
          const origin = originMap.get(file.path);
          const isOpen = isFileOpenInPanel(file.path);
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
            goToMessage: () => void goToFileMessage(file, origin),
            searching: findingOrigin || (!origin && loadingOlder),
          };
          const parentDir = file.name !== file.path ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
          return <FileContextMenu key={file.path} spec={spec}>
            <div className={isOpen ? "tm-file-row tm-file-row-open" : "tm-file-row"}>
              <button className="tm-file" data-tm-focusable="" type="button" onClick={preview} title={file.path}>
                <FileTypeIcon ext={kind} />
                <span className="tm-file-name">
                  <span className="tm-file-title-line">
                    <span className="tm-truncate tm-file-title">{file.name}</span>
                    {isOpen && <span className="tm-open-pill">Open</span>}
                  </span>
                  {(parentDir || origin) && <span className="tm-file-subline">
                    {parentDir && <span className="tm-subtle tm-path-start" title={parentDir}><bdi>{parentDir}</bdi></span>}
                    {origin && <span className="tm-origin-tag">{origin.role === "user" ? "You" : "Agent"}</span>}
                  </span>}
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
          goToMessage: () => void goToFileMessage(image, image.origin),
          searching: findingOrigin || (!image.origin && loadingOlder),
        };
        const subline = image.info
          ? sizeLabel(image.info.size)
          : image.attachment
            ? "Attachment"
            : undefined;
        return <FileContextMenu key={image.path} spec={spec}>
          <article className="tm-card">
            <button className="tm-card-preview" data-tm-focusable="" type="button" aria-label={"Open " + image.name} title={image.name} onClick={openLightbox}>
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
        <CommandCard
          key={command.seq + ":" + command.index}
          command={command}
          threadId={threadId}
          onOpenTerminal={environment ? setTerminalCommand : undefined}
        />)}
    </div>

    {showFooter &&
      <div className="tm-footer">
        {originStatus && <span role="status">{originStatus}</span>}
        {findingOrigin && <button type="button" className="tm-action" onClick={cancelOriginSearch}>Cancel</button>}
        {!fromHistory && snapshot?.truncated && <span>Showing the first {allFiles.length} files</span>}
        {queryError && !noData && <span className="tm-footer-error" role="alert">
          <span>Couldn't refresh materials</span>
          <button type="button" className="tm-action" onClick={() => void refresh()}>Retry</button>
        </span>}
        {!queryError && !fromHistory && storageError && !noData && <span className="tm-footer-error" role="alert">
          <span>Couldn't list storage files</span>
          <button type="button" className="tm-action" onClick={() => void refresh()}>Retry</button>
        </span>}
        {!queryError && historyError && !noData && <span className="tm-footer-error" role="alert">
          <span>Couldn't load messages</span>
          <button type="button" className="tm-action" onClick={() => void refresh()}>Retry</button>
        </span>}
        {!findingOrigin && hasMore && <>
          <span>{olderError ? "Couldn't load earlier messages" : `Indexed ${snapshot?.messageCount ?? 0} messages`}</span>
          <button type="button" className="tm-action" disabled={loadingOlder} onClick={() => void loadEarlierMessages()}>
            {loadingOlder ? "Loading…" : "Load earlier messages"}
          </button>
        </>}
        {!findingOrigin && !hasMore && historyTruncated &&
          <span>Indexed latest {snapshot?.messageCount ?? 0} messages (limit reached)</span>}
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

    <TerminalConfirmDialog
      command={terminalCommand}
      threadId={threadId}
      environment={environment}
      onClose={() => setTerminalCommand(null)}
    />
  </div>;
}

export default function MaterialsTab({ threadId, environment }: ExperimentalThreadTabProps) {
  return <Materials key={threadId} threadId={threadId} environment={environment} />;
}
