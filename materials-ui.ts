import {
  experimental_showErrorToast,
  type ComposerInsertPart,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { imageFormats } from "./paths.js";

export type FileIconKind = "image" | "code" | "diff" | "archive" | "text" | "file";

const codeFormats = new Set([
  "bash", "bat", "c", "cc", "cjs", "cmd", "cpp", "cs", "css", "dockerfile", "env", "fish", "go", "gql",
  "graphql", "h", "hpp", "htm", "html", "ini", "java", "js", "json", "jsonl", "jsx", "kt", "less",
  "makefile", "mjs", "php", "ps1", "pwsh", "py", "rb", "rs", "scss", "sh", "sql", "swift", "toml",
  "ts", "tsx", "xml", "yaml", "yml", "zsh",
]);
const archiveFormats = new Set(["7z", "bz2", "gz", "rar", "tar", "tgz", "xz", "zip"]);
const diffFormats = new Set(["diff", "patch"]);
const textFormats = new Set(["csv", "doc", "docx", "log", "md", "mdx", "pdf", "rtf", "tsv", "txt"]);

export function fileIconKind(ext: string): FileIconKind {
  if (imageFormats.has(ext)) return "image";
  if (codeFormats.has(ext)) return "code";
  if (diffFormats.has(ext)) return "diff";
  if (archiveFormats.has(ext)) return "archive";
  if (textFormats.has(ext)) return "text";
  return "file";
}

export function fileIconName(ext: string): string {
  switch (fileIconKind(ext)) {
    case "image": return "FileAttachment";
    case "code": return "Code";
    case "diff": return "FileDiff";
    case "archive": return "Archive";
    case "text": return "FileText";
    default: return "File";
  }
}

export function linkHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./iu, "");
  } catch {
    return "";
  }
}

export function formatMarkdownLink(title: string, url: string): string {
  if (!title || title === url) return `${url} `;
  const safeTitle = title.replace(/([\\[\]])/gu, "\\$1");
  const safeUrl = /[\s()<>]/u.test(url) ? `<${url.replace(/([<>])/gu, encodeURIComponent)}>` : url;
  return `[${safeTitle}](${safeUrl}) `;
}

export function formatFencedCommand(language: string, code: string): string {
  const runs = code.match(/`+/gu) ?? [];
  const maxRun = runs.reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(maxRun + 1);
  return `${fence}${language}\n${code}\n${fence}`;
}

export function makeThreadStorageFileMention(file: { path: string; name: string }): ComposerInsertPart {
  return {
    from: 0,
    to: 0,
    kind: "path",
    path: file.path,
    source: "thread-storage",
    entryKind: "file",
    label: file.name,
  };
}

export function insertIntoComposer(
  composer: PluginComposerApi,
  parts: readonly ComposerInsertPart[],
  options?: { block?: boolean; focus?: boolean },
): boolean {
  const block = options?.block === true;
  try {
    composer.insert(parts, block ? { at: "cursor", block: true } : { at: "cursor" });
  } catch {
    try {
      composer.insert(parts, block ? { at: "end", block: true } : { at: "end" });
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Couldn't insert into chat composer" });
      return false;
    }
  }
  if (options?.focus) {
    try {
      composer.focus();
    } catch {
      // Ignore focus failure if the composer left the screen after insert.
    }
  }
  return true;
}

export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

export function sanitizeSingleLinePaste(text: string): string | null {
  const trimmed = text.replace(/^[\r\n]+|[\r\n]+$/gu, "");
  if (!trimmed.trim()) return null;
  // Block C0 (including \t, \r, \n, ESC), DEL, C1 (including CSI/NEL), and Unicode line separators
  // so raw PTY input cannot auto-execute lines, trigger shell tab completion, or inject escapes.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(trimmed)) return null;
  return trimmed;
}
