import { useMemo } from "react";
import {
  experimental_Icon as Icon,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  experimental_useConversationOutline,
  experimental_useRpcQuery,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { materialsRpc } from "./rpc.js";

const materialsTab = { id: "materials", context: { kind: "thread" }, availability: "action" } as const;

function useMaterialsContextCount(threadId: string): { count: number; label: string | null } {
  const input = useMemo(() => ({ threadId }), [threadId]);
  const filesQuery = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listFiles",
    input,
  });
  const userOutline = experimental_useConversationOutline(threadId, "user");

  return useMemo(() => {
    const files = filesQuery.data?.files.length ?? 0;
    if (files > 0) {
      return { count: files, label: filesQuery.data?.truncated ? `${files}+` : String(files) };
    }
    let attachments = 0;
    for (const item of userOutline.items) {
      if (item.attachmentSummary) {
        attachments += item.attachmentSummary.imageCount + item.attachmentSummary.fileCount;
      }
    }
    return attachments > 0 ? { count: attachments, label: String(attachments) } : { count: 0, label: null };
  }, [filesQuery.data, userOutline.items]);
}

export default function MaterialsContextRow({ threadId }: ExperimentalThreadContextCardProps) {
  const panel = experimental_useAppPanel();
  const { count, label } = useMaterialsContextCount(threadId);

  if (count === 0 || !label) return null;
  return <ThreadContextCardRow
    icon="FolderOpen"
    label="Materials"
    trailing={label}
    title="Open Thread Materials"
    onClick={() => panel.openTab({ tab: materialsTab })}
  />;
}

export function MaterialsContextBanner({ threadId }: ExperimentalThreadContextSegmentProps) {
  const panel = experimental_useAppPanel();
  const { count, label } = useMaterialsContextCount(threadId);

  if (count === 0 || !label) return null;
  return <button
    type="button"
    className="tm-banner-btn"
    title="Open Thread Materials"
    onClick={() => panel.openTab({ tab: materialsTab })}
  >
    <Icon name="FolderOpen" />
    <span>Materials</span>
    <span className="tm-banner-count">{label}</span>
  </button>;
}
