/**
 * README log quotes against the source. Each backticked quote in the first
 * column of the Troubleshooting tables must be text the plugin can log. This
 * proves that the text exists, not that it is printed at the right time.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "./support/scratch.js";
import { canPrint, stringsUnder } from "./support/sourceStrings.js";

const STRINGS = stringsUnder(join(REPO_ROOT, "src"));

/** The quotes per table heading, each split at `…`. */
function troubleshootingQuotes(): Map<string, string[][]> {
  const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const section = readme.split("\n## Troubleshooting\n")[1]?.split("\n## ")[0] ?? "";
  const tables = new Map<string, string[][]>();
  for (const part of section.split("\n### ").slice(1)) {
    const rows = part.split("\n").filter((l) => l.startsWith("| ")).slice(2); // header and rule
    const quotes = rows.flatMap((row) => [...(row.split(" | ")[0] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
    if (rows.length > 0) tables.set(part.split("\n")[0]!, quotes.map((q) => q.split("…").map((s) => s.trim()).filter((s) => s !== "")));
  }
  return tables;
}

describe("README troubleshooting quotes", () => {
  it("quote only text the plugin can log", () => {
    const missing = [...troubleshootingQuotes().values()].flat(2).filter((part) => !canPrint(part, STRINGS));
    expect(missing).toEqual([]);
  });

  it("are found in all three tables, so a reformatted README cannot pass by matching nothing", () => {
    const tables = troubleshootingQuotes();
    expect([...tables.keys()]).toEqual(["Python and the first start", "Signing in", "Locks and requests"]);
    const counts = [...tables.values()].map((q) => q.length);
    expect(counts[0]).toBeGreaterThanOrEqual(8);
    expect(counts[1]).toBeGreaterThanOrEqual(6);
    expect(counts[2]).toBeGreaterThanOrEqual(10);
  });

  it("the matcher accepts run-time values, and rejects invented text and text only the Python helper has", () => {
    expect(canPrint("HomeKit lock request refused: device type be499wifi is not enabled for commands in this version. Nothing was sent.", STRINGS)).toBe(true);
    expect(canPrint("did not confirm LOCKED within 30 s", STRINGS)).toBe(true);
    expect(canPrint("did not confirm LOCKED within 30 minutes", STRINGS)).toBe(false);
    expect(canPrint("HomeKit lock request refused: the moon is in the wrong phase.", STRINGS)).toBe(false);
    const helperOnly = "The Schlage account rejected the sign-in. Check the username and password in the Homebridge UI.";
    expect(readFileSync(join(REPO_ROOT, "python/schlage_helper/errors.py"), "utf8")).toContain(helperOnly);
    expect(canPrint(helperOnly, STRINGS)).toBe(false);
  });
});
