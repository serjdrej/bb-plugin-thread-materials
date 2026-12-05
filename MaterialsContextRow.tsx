import { useMemo } from "react";
import { toast } from "sonner";
import {
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  experimental_useRpcQuery,
  useBbNavigate,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { requestMaterialsTarget, type MaterialsView } from "./materials-target.js";
import { extension, imageFormats } from "./paths.js";
import { materialsRpc, type MaterialsSnapshot } from "./rpc.js";

const materialsTab = { id: "materials", context: { kind: "thread" }, availability: "action" } as const;

function summarize(data: MaterialsSnapshot | undefined) {
  if (!data) {
    return {
      total: 0,
      label: null as string | null,
      tooltip: "Open Thread Materials",
      files: 0,
      images: 0,
      links: 0,
      commands: 0,
      partial: false,
    };
  }
  const files = data.files.length;
  const storageImages = data.files.filter(file => imageFormats.has(extension(file.name))).length;
  const attachmentCount = data.attachments.length;
  const images = storageImages + attachmentCount;
  const links = data.links.length;
  const commands = data.commands.length;
  const total = files + attachmentCount + links + commands;
  const partial = data.truncated || data.historyTruncated;
  if (total === 0) {
    return { total: 0, label: null as string | null, tooltip: "Open Thread Materials", files, images, links, commands, partial };
  }
  const parts: string[] = [];
  if (files > 0) {
    const fileLabel = `${files} ${files === 1 ? "file" : "files"}`;
    parts.push(storageImages > 0
      ? `${fileLabel} (${storageImages} ${storageImages === 1 ? "image" : "images"})`
      : fileLabel);
  }
  if (attachmentCount > 0) {
    parts.push(`${attachmentCount} ${attachmentCount === 1 ? "attachment image" : "attachment images"}`);
  }
  if (links > 0) parts.push(`${links} ${links === 1 ? "link" : "links"}`);
  if (commands > 0) parts.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  const detail = partial ? `${parts.join(", ")}; partial index` : parts.join(", ");
  return {
    total,
    label: partial ? `${total}+` : String(total),
    tooltip: `Open Thread Materials (${detail})`,
    files,
    images,
    links,
    commands,
    partial,
  };
}

function useMaterialsSnapshot(threadId: string) {
  const input = useMemo(() => ({ threadId }), [threadId]);
  return experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listMaterials",
    input,
  });
}

export default function MaterialsContextRow({ threadId }: ExperimentalThreadContextCardProps) {
  const panel = experimental_useAppPanel();
  const query = useMaterialsSnapshot(threadId);
  const summary = useMemo(() => summarize(query.data), [query.data]);

  if (summary.total === 0 || !summary.label) return null;
  return <ThreadContextCardRow
    icon="FolderOpen"
    label="Materials"
    trailing={summary.label}
    title={summary.tooltip}
    onClick={() => panel.openTab({ tab: materialsTab })}
  />;
}

export function MaterialsContextBanner({ threadId }: ExperimentalThreadContextSegmentProps) {
  const panel = experimental_useAppPanel();
  const query = useMaterialsSnapshot(threadId);
  const summary = useMemo(() => summarize(query.data), [query.data]);

  if (summary.total === 0 || !summary.label) return null;
  return <button
    type="button"
    className="tm-banner-btn"
    title={summary.tooltip}
    onClick={() => panel.openTab({ tab: materialsTab })}
  >
    <Icon name="FolderOpen" />
    <span>Materials</span>
    <span className="tm-banner-count">{summary.label}</span>
  </button>;
}

interface InfoRowEntry {
  key: string;
  icon: string;
  name: string;
  title: string;
  context?: string;
  trailing?: string;
  onSelect: () => void;
}

export function MaterialsInfoSection({ threadId }: ExperimentalThreadInfoProps) {
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();
  const query = useMaterialsSnapshot(threadId);
  const data = query.data;
  const summary = useMemo(() => summarize(data), [data]);

  const items = useMemo<InfoRowEntry[]>(() => {
    if (!data || summary.total === 0) return [];
    const openView = (view: MaterialsView) => {
      if (panel.openTab({ tab: materialsTab })) {
        requestMaterialsTarget(threadId, { view, messageSeq: null });
      }
    };
    const rows: InfoRowEntry[] = [];
    for (const file of data.files.slice(0, 8)) {
      const slash = file.path.lastIndexOf("/");
      rows.push({
        key: "file:" + file.path,
        icon: imageFormats.has(extension(file.name)) ? "FileAttachment" : "FileText",
        name: file.name,
        title: file.path,
        context: slash > 0 ? file.path.slice(0, slash) : undefined,
        onSelect: () => {
          const opened = navigate.experimental_openFilePreview({
            target: { kind: "thread-storage", threadId, path: file.path },
            location: null,
          });
          if (!opened) toast.error("Couldn't open preview for " + file.name);
        },
      });
    }
    if (summary.images > 0) {
      rows.push({
        key: "view:images",
        icon: "GridView",
        name: "Images",
        title: "Open Images in Thread Materials",
        trailing: String(summary.images),
        onSelect: () => openView("images"),
      });
    }
    if (summary.links > 0) {
      rows.push({
        key: "view:links",
        icon: "Link",
        name: "Links",
        title: "Open Links in Thread Materials",
        trailing: String(summary.links),
        onSelect: () => openView("links"),
      });
    }
    if (summary.commands > 0) {
      rows.push({
        key: "view:commands",
        icon: "Terminal",
        name: "Commands",
        title: "Open Commands in Thread Materials",
        trailing: String(summary.commands),
        onSelect: () => openView("commands"),
      });
    }
    return rows;
  }, [data, summary, threadId, navigate, panel]);

  if (summary.total === 0) return null;

  return <InfoSection
    label="Materials"
    count={summary.total}
    accessory={summary.partial
      ? <span className="tm-info-partial" title="File listing or history hit the index limit">Partial</span>
      : undefined}
    trailing={<button
      type="button"
      className="tm-info-open"
      onClick={() => panel.openTab({ tab: materialsTab })}
    >
      Open
    </button>}
  >
    <InfoList
      items={items}
      getKey={item => item.key}
      limit={5}
      renderItem={item => <InfoListRow
        leading={<Icon name={item.icon} />}
        name={item.name}
        title={item.title}
        context={item.context}
        trailing={item.trailing}
        onSelect={item.onSelect}
      />}
    />
  </InfoSection>;
}
