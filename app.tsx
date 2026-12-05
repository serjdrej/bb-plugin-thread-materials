import {
  definePluginApp,
  experimental_lazy,
  experimental_useConversationOutline,
  experimental_useThreadStorageFiles,
  type ExperimentalThreadContextSegmentInput,
} from "@get-bb/plugin-sdk/app";
import { isServicePath, relativeFilePath } from "./paths.js";
import "./app.css";

const materialsTab = { id: "materials", context: { kind: "thread" }, availability: "action" } as const;
const MaterialsTab = experimental_lazy(() => import("./MaterialsTab.js"));
const MaterialsContextRow = experimental_lazy(() => import("./MaterialsContextRow.js"));
const MaterialsContextBanner = experimental_lazy(() =>
  import("./MaterialsContextRow.js").then(module => ({ default: module.MaterialsContextBanner })),
);

function useMaterialsBannerVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const storage = experimental_useThreadStorageFiles(threadId);
  const userOutline = experimental_useConversationOutline(threadId, "user");
  if (storage.status === "ready") {
    if (storage.files.length >= 1000) return true;
    for (const file of storage.files) {
      const normalized = relativeFilePath(file.path);
      if (normalized && !isServicePath(normalized)) return true;
    }
  }
  return userOutline.items.some(
    item => item.attachmentSummary !== null && (item.attachmentSummary.imageCount > 0 || item.attachmentSummary.fileCount > 0),
  );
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
