export const excludedMaterialNames = [
  "node_modules", ".pnpm-store", ".claude/worktrees", ".venv", "venv", ".turbo", ".next", ".cache", "__pycache__", ".DS_Store",
  "materials-npm-cache", "npm-cache", ".npm", "_cacache", ".pytest_cache", ".mypy_cache", ".ruff_cache",
];

const excludedNames = new Set(excludedMaterialNames.map(name => name.toLowerCase()));

export function isWindowsRoot(root: string): boolean {
  return /^[a-z]:(?:[\\/]|$)|^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/iu.test(root);
}

export function isServicePath(path: string): boolean {
  const parts = path.replaceAll("\\", "/").toLowerCase().split("/");
  return parts.some((part, index) => excludedNames.has(part) || excludedNames.has(part + "/" + parts[index + 1]));
}

export function relativeFilePath(path: string, options?: { windows?: boolean }): string | null {
  const normalized = path.replaceAll("\\", "/");
  if (options?.windows ? /^[a-z]:/iu.test(normalized) : /^[a-z]:(?:\/|$)/iu.test(normalized)) {
    return null;
  }
  if (normalized.split("/").some(part => !part || part === "." || part === ".." || /[\u0000-\u001f]/u.test(part))) {
    return null;
  }
  return normalized;
}
