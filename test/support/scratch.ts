/**
 * Scratch storage for tests: always under the repository's gitignored
 * .scratch-storage/, never under ~/.homebridge or any real Homebridge path.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCRATCH_ROOT = join(REPO_ROOT, ".scratch-storage");

export function assertInsideScratch(path: string): void {
  const rel = relative(SCRATCH_ROOT, resolve(path));
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep) || resolve(path).includes(`${sep}.homebridge`)) {
    throw new Error("refusing to use a storage path outside .scratch-storage/");
  }
}

export async function makeScratchDir(label: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const path = join(SCRATCH_ROOT, "vitest", `${label}-${randomBytes(4).toString("hex")}`);
  assertInsideScratch(path);
  await mkdir(path, { recursive: true });
  return {
    path,
    cleanup: async () => {
      assertInsideScratch(path);
      await rm(path, { recursive: true, force: true });
    },
  };
}
