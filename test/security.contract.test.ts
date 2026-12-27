/**
 * SECURITY.md must keep pointing at a contact that exists. Offline: the live
 * setting is checked by scripts/check-security-contact.sh.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "./support/scratch.js";

const text = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

describe("security contact", () => {
  it("SECURITY.md names private reporting, and the issue form links to this repository's advisory page", () => {
    const security = text("SECURITY.md");
    expect(security).toContain("private vulnerability reporting");
    expect(security).toContain("**Report a vulnerability**");
    const { repository } = JSON.parse(text("package.json")) as { repository: { url: string } };
    const repo = /^git\+(https:\/\/github\.com\/[^/]+\/[^/]+)\.git$/.exec(repository.url)?.[1];
    expect(repo).toBeDefined();
    const urls = [...text(".github/ISSUE_TEMPLATE/config.yml").matchAll(/^\s*url:\s*(\S+)$/gm)].map((m) => m[1]);
    expect(urls).toContain(`${repo}/security/advisories/new`);
  });

  it("every file SECURITY.md links to exists", () => {
    const links = [...text("SECURITY.md").matchAll(/\]\(([^)#\s]+)[^)]*\)/g)].map((m) => m[1]!);
    const files = links.filter((l) => !/^[a-z]+:/i.test(l));
    expect(files).toContain("docs/security-response.md");
    expect(files.filter((f) => !existsSync(join(REPO_ROOT, f)))).toEqual([]);
  });
});
