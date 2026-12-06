import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  experimental_Icon as Icon,
  experimental_searchPickerOptions,
  experimental_showErrorToast,
  experimental_useRpcQuery,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  fileIconName, formatFencedCommand, formatMarkdownLink, insertIntoComposer,
  linkHost, makeThreadStorageFileMention,
} from "./materials-ui.js";
import { extension } from "./paths.js";
import { materialsRpc, type RpcThreadCommand, type RpcThreadLink } from "./rpc.js";

type PickerCategory = "all" | "files" | "links" | "commands";

type PickerItem =
  | {
      kind: "file";
      key: string;
      label: string;
      detail: string;
      badge?: string;
      aliases: string[];
      file: { path: string; name: string };
    }
  | {
      kind: "link";
      key: string;
      label: string;
      detail: string;
      badge?: string;
      aliases: string[];
      link: RpcThreadLink;
    }
  | {
      kind: "command";
      key: string;
      label: string;
      detail: string;
      badge?: string;
      aliases: string[];
      command: RpcThreadCommand;
    };

function firstCommandLine(code: string): { text: string; extraLines: number } {
  const lines = code.split("\n");
  const first = lines.find(line => line.trim()) ?? lines[0] ?? "";
  return { text: first.trim(), extraLines: Math.max(0, lines.length - 1) };
}

export default function MaterialsComposerPopup() {
  const composer = useComposer();
  const rpc = useRpc<typeof materialsRpc>();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const mountedRef = useRef(true);

  const threadId = composer.scope.kind === "thread" || composer.scope.kind === "queued-message"
    ? composer.scope.threadId
    : null;

  const [category, setCategory] = useState<PickerCategory>("all");
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    inputRef.current?.focus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const input = useMemo(() => ({ threadId: threadId ?? "" }), [threadId]);
  const query = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listMaterials",
    input,
    enabled: Boolean(threadId),
  });
  const snapshot = query.data ?? null;

  const allItems = useMemo<PickerItem[]>(() => {
    if (!snapshot) return [];
    const items: PickerItem[] = [];
    for (const file of snapshot.files) {
      const slash = file.path.lastIndexOf("/");
      items.push({
        kind: "file",
        key: "file:" + file.path,
        label: file.name,
        detail: slash > 0 ? file.path.slice(0, slash) : "Thread storage",
        aliases: [file.path, extension(file.name), "file"],
        file,
      });
    }
    const sortedLinks = [...snapshot.links].sort((a, b) => b.seq - a.seq);
    for (const link of sortedLinks) {
      const host = linkHost(link.url);
      items.push({
        kind: "link",
        key: "link:" + link.url,
        label: link.title,
        detail: link.title !== link.url ? link.url : host || link.url,
        badge: link.count > 1 ? `×${link.count}` : undefined,
        aliases: [link.url, host, "link"],
        link,
      });
    }
    const sortedCommands = [...snapshot.commands].sort((a, b) => (b.seq - a.seq) || (a.index - b.index));
    for (const command of sortedCommands) {
      const { text, extraLines } = firstCommandLine(command.code);
      const badge = command.source === "executed"
        ? (typeof command.exitCode === "number" ? `Executed · ${command.exitCode}` : "Executed")
        : extraLines > 0
          ? `+${extraLines} lines`
          : undefined;
      items.push({
        kind: "command",
        key: `cmd:${command.seq}:${command.index}`,
        label: text,
        detail: command.description || command.language,
        badge,
        aliases: [command.code, command.language, command.shell, command.source, command.description ?? "", "command"],
        command,
      });
    }
    return items;
  }, [snapshot]);

  const counts = useMemo(() => ({
    all: allItems.length,
    files: snapshot?.files.length ?? 0,
    links: snapshot?.links.length ?? 0,
    commands: snapshot?.commands.length ?? 0,
  }), [allItems.length, snapshot]);

  const filteredItems = useMemo(() => {
    const byCategory = category === "all"
      ? allItems
      : allItems.filter(item =>
          category === "files" ? item.kind === "file"
            : category === "links" ? item.kind === "link"
            : item.kind === "command",
        );
    const trimmed = search.trim();
    if (!trimmed) return byCategory;
    return [...experimental_searchPickerOptions({
      options: byCategory,
      query: trimmed,
      getLabel: item => item.label,
      getAliases: item => item.aliases,
    })];
  }, [allItems, category, search]);

  useEffect(() => {
    setActiveIndex(0);
  }, [category, search]);

  const clampedIndex = filteredItems.length > 0
    ? Math.min(activeIndex, filteredItems.length - 1)
    : -1;

  useEffect(() => {
    if (clampedIndex < 0) return;
    const node = optionRefs.current[clampedIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [clampedIndex]);

  if (!threadId) return null;

  const storageFailed = Boolean(snapshot?.storageError) && (category === "all" || category === "files");
  const historyFailed = Boolean(snapshot?.historyError) && (category === "all" || category === "links" || category === "commands");
  const sourceErrorMessage = storageFailed && historyFailed
    ? "Couldn't load thread storage or history"
    : storageFailed
      ? "Couldn't load thread storage files"
      : historyFailed
        ? "Couldn't load thread history"
        : null;

  function insertItem(item: PickerItem) {
    if (item.kind === "file") {
      insertIntoComposer(composer, [makeThreadStorageFileMention(item.file), " "]);
    } else if (item.kind === "link") {
      insertIntoComposer(composer, [formatMarkdownLink(item.link.title, item.link.url)]);
    } else {
      insertIntoComposer(composer, [formatFencedCommand(item.command.language, item.command.code)], { block: true });
    }
    composer.experimental_closePopup();
  }

  async function handleLoadEarlier() {
    if (!threadId || !snapshot?.hasMore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      await rpc.call("loadEarlier", { threadId });
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Couldn't load earlier messages" });
    } finally {
      if (mountedRef.current) setLoadingOlder(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && filteredItems.length > 0) {
      event.preventDefault();
      const len = filteredItems.length;
      setActiveIndex(prev => (Math.min(prev, len - 1) + 1) % len);
      return;
    }
    if (event.key === "ArrowUp" && filteredItems.length > 0) {
      event.preventDefault();
      const len = filteredItems.length;
      setActiveIndex(prev => (Math.min(prev, len - 1) - 1 + len) % len);
      return;
    }
    if (
      event.key === "Enter" &&
      !(event.target instanceof HTMLButtonElement) &&
      clampedIndex >= 0 &&
      filteredItems[clampedIndex]
    ) {
      event.preventDefault();
      insertItem(filteredItems[clampedIndex]!);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (search) {
        event.stopPropagation();
        setSearch("");
      } else {
        composer.experimental_closePopup();
      }
    }
  }

  const categories: readonly { id: PickerCategory; label: string; count: number }[] = [
    { id: "all", label: "All", count: counts.all },
    { id: "files", label: "Files", count: counts.files },
    { id: "links", label: "Links", count: counts.links },
    { id: "commands", label: "Commands", count: counts.commands },
  ];

  const activeOptionId = clampedIndex >= 0 ? `${listId}-opt-${clampedIndex}` : undefined;

  return <div className="tm-picker" onKeyDown={handleKeyDown}>
    <div className="tm-picker-head">
      <div className="tm-search tm-picker-search">
        <Icon name="Search" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label="Search thread materials"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeOptionId}
          placeholder="Insert file, link, or command…"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        {search && <button
          type="button"
          className="tm-search-clear"
          aria-label="Clear search"
          onClick={() => {
            setSearch("");
            inputRef.current?.focus();
          }}
        >
          <Icon name="X" />
        </button>}
      </div>
      <div className="tm-picker-cats" role="tablist" aria-label="Material categories">
        {categories.map(cat => (
          <button
            key={cat.id}
            type="button"
            role="tab"
            aria-selected={category === cat.id}
            className={category === cat.id ? "tm-picker-cat tm-picker-cat-active" : "tm-picker-cat"}
            onClick={() => {
              setCategory(cat.id);
              inputRef.current?.focus();
            }}
          >
            <span>{cat.label}</span>
            <span className="tm-count">{cat.count}</span>
          </button>
        ))}
      </div>
    </div>

    {sourceErrorMessage && filteredItems.length > 0 && (
      <div className="tm-picker-warn" role="alert">
        <span>{sourceErrorMessage}</span>
        <button type="button" className="tm-link-btn" onClick={() => void query.refetch()}>Retry</button>
      </div>
    )}

    <div className="tm-picker-list" id={listId} role="listbox" aria-label="Thread materials">
      {query.isLoading && !snapshot ? (
        <div className="tm-picker-empty" role="status">Loading materials…</div>
      ) : query.error && !snapshot ? (
        <div className="tm-picker-empty" role="alert">
          <span>Couldn't load materials</span>
          <button type="button" className="tm-link-btn" onClick={() => void query.refetch()}>Retry</button>
        </div>
      ) : filteredItems.length === 0 ? (
        !search.trim() && sourceErrorMessage ? (
          <div className="tm-picker-empty" role="alert">
            <span>{sourceErrorMessage}</span>
            <button type="button" className="tm-link-btn" onClick={() => void query.refetch()}>Retry</button>
          </div>
        ) : (
          <div className="tm-picker-empty">
            <span>{search.trim() ? `No matches for "${search.trim()}"` : "No materials in this thread yet"}</span>
            {search.trim() && (
              <button type="button" className="tm-link-btn" onClick={() => setSearch("")}>Clear search</button>
            )}
          </div>
        )
      ) : filteredItems.map((item, index) => {
        const active = index === clampedIndex;
        const iconName = item.kind === "file"
          ? fileIconName(extension(item.file.name))
          : item.kind === "link"
            ? "Link"
            : "Terminal";
        return <button
          key={item.key}
          ref={el => { optionRefs.current[index] = el; }}
          id={`${listId}-opt-${index}`}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={active}
          className={active ? "tm-picker-item tm-picker-item-active" : "tm-picker-item"}
          onMouseEnter={() => setActiveIndex(index)}
          onClick={() => insertItem(item)}
        >
          <Icon name={iconName} />
          <span className="tm-picker-item-body">
            <span className={item.kind === "command" ? "tm-truncate tm-picker-code" : "tm-truncate tm-picker-title"}>
              {item.label}
            </span>
            <span className="tm-subtle tm-truncate">{item.detail}</span>
          </span>
          {item.badge && <span className="tm-pill">{item.badge}</span>}
        </button>;
      })}
    </div>

    <div className="tm-picker-foot">
      <span className="tm-subtle">↑↓ navigate · Enter insert · Esc close</span>
      {snapshot?.hasMore && (
        <button
          type="button"
          className="tm-link-btn"
          disabled={loadingOlder}
          onClick={() => void handleLoadEarlier()}
        >
          {loadingOlder ? "Loading…" : "Load earlier"}
        </button>
      )}
    </div>
  </div>;
}
