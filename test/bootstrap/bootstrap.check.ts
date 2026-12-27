/**
 * Real bootstrap checks (B12): `npm run test:bootstrap`. Opt-in locally; CI
 * runs them on Linux x86_64, Linux arm64 and macOS arm64.
 *
 * Downloads the hash-pinned runtime lock from PyPI TWICE into the gitignored
 * .scratch-storage/ (never ~/.homebridge), using the production pip command
 * and environment:
 *   1. two Node processes bootstrap the same empty storage at once: exactly
 *      one builds, the other waits and reuses it;            (download 1)
 *   2. a second run takes the fast path (no build);
 *   3. a forced identity change builds a new venv, switches the pointer and
 *      keeps the previous one; both pass `hello`.            (download 2)
 * Never logs in and never contacts the Schlage cloud.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { helloCheck, helperLaunch, pinnedPyschlage, readPointer, storagePaths } from "../../src/helper/pythonEnv.js";
import { Redactor } from "../../src/redact.js";
import { silentLogger } from "../../src/logger.js";
import { assertInsideScratch, REPO_ROOT, SCRATCH_ROOT } from "../support/scratch.js";

const PYTHON = process.env.SCHLAGE_BOOTSTRAP_PYTHON ?? "/opt/homebrew/bin/python3.14";
/** The chosen interpreter's own "3.x", so the check works with any supported version. */
const MAJOR_MINOR = execFileSync(PYTHON, ["-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { encoding: "utf8" }).trim();
const RUN = join(SCRATCH_ROOT, `bootstrap-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const PIP_CACHE = join(homedir(), "Library", "Caches", "pip");

interface Outcome {
  result?: { identity: string; venvDir: string; built: boolean; hello: { python: string; pyschlage: string }; interpreter: string };
  error?: { failure: string; message: string };
  logs: Array<{ level: string; message: string }>;
}

function runEnsure(storage: string, salt?: string): Promise<{ outcome: Outcome; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const args = [join(REPO_ROOT, "test", "bootstrap", "runEnsure.mjs"), storage, REPO_ROOT, PYTHON, ...(salt ? [salt] : [])];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.on("error", reject);
    child.on("close", () => {
      const line = out.trim().split("\n").pop() ?? "";
      try {
        resolve({ outcome: JSON.parse(line) as Outcome, ms: Date.now() - started });
      } catch {
        reject(new Error("runEnsure printed no result"));
      }
    });
  });
}

async function cacheMtime(): Promise<number | null> {
  return stat(PIP_CACHE).then((s) => s.mtimeMs, () => null);
}

const report: Record<string, unknown> = { python: PYTHON, run: RUN };
let cacheBefore: number | null;
const storage = join(RUN, "storage");

beforeAll(async () => {
  assertInsideScratch(storage);
  if (!existsSync(join(REPO_ROOT, "dist", "helper", "pythonEnv.js"))) throw new Error("run `npm run build` first");
  cacheBefore = await cacheMtime();
});

afterAll(async () => {
  report.pipCacheMtimeBefore = cacheBefore;
  report.pipCacheMtimeAfter = await cacheMtime();
  // Vitest hides console output from passing runs, so the measurements go to a file.
  const reportPath = join(SCRATCH_ROOT, `${basename(RUN)}-report.json`);
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  if (process.env.SCHLAGE_BOOTSTRAP_KEEP !== "1") {
    assertInsideScratch(RUN);
    await rm(RUN, { recursive: true, force: true });
  }
});

describe("real bootstrap into .scratch-storage/", () => {
  let first: Outcome["result"];

  it("two concurrent bootstraps: one builds, the other waits and reuses it", async () => {
    const [a, b] = await Promise.all([runEnsure(storage), runEnsure(storage)]);
    for (const r of [a, b]) {
      if (r.outcome.error) throw new Error(`bootstrap failed: ${r.outcome.error.failure}`);
    }
    const ra = a.outcome.result!;
    const rb = b.outcome.result!;
    expect(ra.identity).toBe(rb.identity);
    expect([ra.built, rb.built].sort()).toEqual([false, true]);
    const builds = [...a.outcome.logs, ...b.outcome.logs].filter((l) => l.message.startsWith("Building the Python environment"));
    expect(builds).toHaveLength(1);
    const waits = [...a.outcome.logs, ...b.outcome.logs].filter((l) => l.message.startsWith("Waiting for another process"));
    expect(waits).toHaveLength(1);
    const lock = await readFile(join(REPO_ROOT, "python", "requirements.lock"), "utf8");
    expect(ra.hello.pyschlage).toBe(pinnedPyschlage(lock));
    expect(ra.hello.python.startsWith(`${MAJOR_MINOR}.`)).toBe(true);
    first = ra.built ? ra : rb;
    const paths = storagePaths(storage);
    expect(await readPointer(paths)).toMatchObject({ identity: ra.identity, venvPath: ra.venvDir });
    await expect(stat(paths.lock)).rejects.toThrow();
    report.concurrent = { identity: ra.identity, buildMs: Math.max(a.ms, b.ms), interpreter: ra.interpreter, hello: ra.hello };
    report.homeAfterBuild = await readdir(paths.home);
    report.tmpAfterBuild = await readdir(paths.tmp);
  });

  it("a second start takes the fast path", async () => {
    const r = await runEnsure(storage);
    expect(r.outcome.result).toMatchObject({ identity: first!.identity, built: false });
    report.fastPathMs = r.ms;
  });

  it("forced identity change: new venv, pointer switched, previous kept, both pass hello", async () => {
    const r = await runEnsure(storage, "forced-identity-change");
    const second = r.outcome.result!;
    expect(second.built).toBe(true);
    expect(second.identity).not.toBe(first!.identity);
    const paths = storagePaths(storage);
    expect((await readPointer(paths))?.identity).toBe(second.identity);
    expect((await readdir(paths.venvs)).sort()).toEqual([first!.identity, second.identity].sort());
    const lock = await readFile(join(REPO_ROOT, "python", "requirements.lock"), "utf8");
    const expected = { pyschlage: pinnedPyschlage(lock)!, majorMinor: MAJOR_MINOR };
    for (const dir of [first!.venvDir, second.venvDir]) {
      const hello = await helloCheck(helperLaunch(dir, REPO_ROOT, paths), (await import("../../src/helper/pythonEnv.js")).defaultRunner, expected, silentLogger, new Redactor());
      expect(hello.backend).toBe("available");
    }
    report.forced = { identity: second.identity, buildMs: r.ms };
    const du = await new Promise<string>((res) => {
      const c = spawn("du", ["-sk", first!.venvDir]);
      let o = "";
      c.stdout.on("data", (b: Buffer) => (o += b.toString()));
      c.on("close", () => res(o.split(/\s+/)[0] ?? ""));
    });
    report.venvKiB = Number(du);
  });

  it("wrote no bytecode into the plugin's python/ and left the pip cache alone", async () => {
    const found = await new Promise<string>((res) => {
      const c = spawn("find", [join(REPO_ROOT, "python"), "-name", "__pycache__", "-o", "-name", "*.pyc"]);
      let o = "";
      c.stdout.on("data", (b: Buffer) => (o += b.toString()));
      c.on("close", (code) => res(code === 0 ? o : "find failed"));
    });
    expect(found).toBe("");
    expect(await cacheMtime()).toBe(cacheBefore);
  });
});
