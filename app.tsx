import { useMemo } from "react";
import {
  definePluginApp,
  experimental_lazy,
  experimental_THREAD_INFO_SECTION_GROUPS,
  experimental_useRpcQuery,
  type ExperimentalThreadContextSegmentInput,
} from "@get-bb/plugin-sdk/app";
import { requestMaterialsTarget } from "./materials-target.js";
import { materialsRpc } from "./rpc.js";
import "./app.css";

const materialsTab = { id: "materials", context: { kind: "thread" }, availability: "action" } as const;
const MaterialsTab = experimental_lazy(() => import("./MaterialsTab.js"));
const MaterialsContextRow = experimental_lazy(() => import("./MaterialsContextRow.js"));
const MaterialsContextBanner = experimental_lazy(() =>
  import("./MaterialsContextRow.js").then(module => ({ default: module.MaterialsContextBanner })),
);
const MaterialsInfoSection = experimental_lazy(() =>
  import("./MaterialsContextRow.js").then(module => ({ default: module.MaterialsInfoSection })),
);
const MaterialsComposerPopup = experimental_lazy(() => import("./MaterialsComposerPopup.js"));

const emptySeqs: ReadonlySet<number> = new Set();

function useMaterialsBannerVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const input = useMemo(() => ({ threadId }), [threadId]);
  const query = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listMaterials",
    input,
  });
  const data = query.data;
  if (!data) return false;
  return data.files.length > 0 || data.attachments.length > 0 || data.links.length > 0 || data.commands.length > 0;
}

function useMessageMaterialSeqs({ threadId }: { threadId: string }): ReadonlySet<number> {
  const input = useMemo(() => ({ threadId }), [threadId]);
  const query = experimental_useRpcQuery({
    contract: materialsRpc,
    method: "listMaterials",
    input,
  });
  const seqs = query.data?.messageSeqs;
  return useMemo(() => (seqs?.length ? new Set(seqs) : emptySeqs), [seqs]);
}

export default definePluginApp(app => {
  app.slots.experimental_tab({
    ...materialsTab,
    title: "Materials",
    tooltip: "Thread materials",
    icon: "FolderOpen",
    layout: "flush",
    component: MaterialsTab,
  });

  app.slots.experimental_threadContextItem({
    id: "materials",
    title: "Materials",
    group: "4_materials",
    order: 10,
    banner: {
      summary: MaterialsContextBanner,
      useVisible: useMaterialsBannerVisible,
    },
    card: { row: MaterialsContextRow },
  });

  app.slots.experimental_threadInfoSection({
    id: "materials-summary",
    group: experimental_THREAD_INFO_SECTION_GROUPS.storage,
    order: 20,
    component: MaterialsInfoSection,
  });

  app.slots.messageAction({
    id: "show-materials",
    title: "Show materials",
    icon: "FolderOpen",
    experimental_surfaces: ["thread-view"],
    experimental_placement: "menu",
    experimental_useData: useMessageMaterialSeqs,
    experimental_item: ({ message, data, panel }) => {
      const seq = message.experimental_messageSeq;
      if (seq == null || !data.has(seq)) return null;
      return {
        label: "Show materials",
        icon: "FolderOpen",
        run: () => {
          if (panel.openTab({ tab: materialsTab })) {
            requestMaterialsTarget(message.threadId, { messageSeq: seq });
          }
        },
      };
    },
  });

  app.composer.customize({
    id: "materials-picker",
    scopes: ["thread", "queued-message"],
    plusMenu: [{
      id: "insert-material",
      label: "Insert thread material",
      description: "Insert a file mention, link, or command from this thread",
      icon: "FolderOpen",
      run: ({ composer }) => {
        composer.experimental_openPopup("materials");
      },
    }],
    experimental_popups: [{
      id: "materials",
      label: "Insert thread material",
      component: MaterialsComposerPopup,
    }],
  });

  app.composer.experimental_registerCommand({
    id: "insert-material",
    title: "Thread Materials: Insert into prompt",
    scopes: ["thread", "queued-message"],
    defaultShortcut: { key: "m", mod: true, alt: true },
    run: ({ composer }) => {
      composer.experimental_openPopup("materials");
    },
  });

  app.commands.register({
    id: "toggle-materials",
    title: "Thread Materials: Toggle panel",
    defaultShortcut: { key: "m", mod: true, shift: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => {
      panel.toggleTab({ tab: materialsTab });
    },
  });
});
