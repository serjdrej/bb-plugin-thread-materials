import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "./host.js";

describe("host statFiles", () => {
  let workDir: string;
  let storageDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "tm-host-test-"));
    storageDir = join(workDir, "storage");
    outsideDir = join(workDir, "outside");
    await mkdir(storageDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(storageDir, "report.md"), "hello world");
    await writeFile(join(storageDir, "a:b.md"), "colon name");
    await writeFile(join(outsideDir, "secret.txt"), "top secret");
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("returns metadata for real files inside storage and skips symlinks escaping root or traversal", async () => {
    await symlink(join(outsideDir, "secret.txt"), join(storageDir, "escape.txt"));
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const results = await harness.experimental_call("statFiles", {
        root: storageDir,
        paths: ["report.md", "a:b.md", "escape.txt", "../outside/secret.txt", "missing.txt"],
      });
      expect(results.map(item => item.path)).toEqual(["report.md", "a:b.md"]);
      expect(results[0]!.size).toBe(11);
      expect(results[1]!.size).toBe(10);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("rejects a symlink storage root", async () => {
    const symlinkRoot = join(workDir, "storage-link");
    await symlink(outsideDir, symlinkRoot);
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      await expect(harness.experimental_call("statFiles", {
        root: symlinkRoot,
        paths: ["secret.txt"],
      })).rejects.toThrow(/real directory/i);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("rejects when aborted before or during the final stat batch", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(harness.experimental_call("statFiles", {
        root: storageDir,
        paths: ["report.md"],
      }, { signal: preAborted.signal })).rejects.toThrow();

      // Create enough files that aborting immediately after dispatch hits during batch completion.
      const many: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const name = `f-${i}.txt`;
        await writeFile(join(storageDir, name), "x");
        many.push(name);
      }
      const inFlight = new AbortController();
      const promise = harness.experimental_call("statFiles", {
        root: storageDir,
        paths: many,
      }, { signal: inFlight.signal });
      inFlight.abort();
      await expect(promise).rejects.toThrow();
    } finally {
      await harness.experimental_dispose();
    }
  });
});
