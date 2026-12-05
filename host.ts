import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { relativeFilePath } from "./paths.js";
import { materialsHostRpc } from "./rpc.js";

const isWindows = process.platform === "win32";

export default experimental_defineHostEntry({
  contract: materialsHostRpc,
  handlers: {
    async statFiles({ root, paths }, { signal }) {
      signal.throwIfAborted();
      const rootStat = await lstat(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error("Storage root must be a real directory");
      }
      signal.throwIfAborted();
      const base = await realpath(root);
      const results: { path: string; size: number; modified: number }[] = [];
      for (let offset = 0; offset < paths.length; offset += 32) {
        signal.throwIfAborted();
        const batch = await Promise.all(paths.slice(offset, offset + 32).map(async path => {
          const normalized = relativeFilePath(path, { windows: isWindows });
          if (!normalized) return null;
          try {
            const candidate = resolve(base, normalized);
            const candidateWithin = relative(base, candidate);
            if (!candidateWithin || candidateWithin === ".." || candidateWithin.startsWith(".." + sep) || isAbsolute(candidateWithin)) {
              return null;
            }
            const absolute = await realpath(candidate);
            const within = relative(base, absolute);
            if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)) return null;
            const file = await lstat(absolute);
            return !file.isSymbolicLink() && file.isFile()
              ? { path, size: file.size, modified: file.mtimeMs }
              : null;
          } catch {
            return null;
          }
        }));
        signal.throwIfAborted();
        for (const item of batch) {
          if (item) results.push(item);
        }
      }
      return results;
    },
  },
});
