/** The release checklist (docs/releasing.md) step that must not be skipped. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "./support/scratch.js";

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

it("package.json, the helper and the newest dated changelog entry name the same version", () => {
  const { version } = JSON.parse(read("package.json")) as { version: string };
  expect(/^__version__ = "([^"]+)"$/m.exec(read("python/schlage_helper/__init__.py"))?.[1]).toBe(version);
  expect(/^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/m.exec(read("CHANGELOG.md"))?.[1]).toBe(version);
});
