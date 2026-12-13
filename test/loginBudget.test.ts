import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOGIN_BUDGET_WINDOW_MS, LoginBudget } from "../src/helper/loginBudget.js";
import { RecordingLogger } from "./support/logger.js";
import { makeScratchDir } from "./support/scratch.js";

const T0 = Date.UTC(2026, 0, 1);
let dir: { path: string; cleanup: () => Promise<void> };
let statePath: string;
let now: number;
let log: RecordingLogger;

function budget(): LoginBudget {
  return new LoginBudget(statePath, log, () => now);
}

beforeEach(async () => {
  dir = await makeScratchDir("budget");
  statePath = join(dir.path, "state.json");
  now = T0;
  log = new RecordingLogger();
});
afterEach(async () => dir.cleanup());

describe("LoginBudget", () => {
  it("allows 3 attempts per rolling hour, then reports when the next is allowed", async () => {
    const b = budget();
    for (let i = 0; i < 3; i++) {
      now = T0 + i * 60_000;
      expect(await b.tryAcquire()).toMatchObject({ allowed: true, attemptsInWindow: i + 1 });
    }
    now = T0 + 10 * 60_000;
    expect(await b.tryAcquire()).toEqual({ allowed: false, reason: "exhausted", nextAllowedAt: T0 + LOGIN_BUDGET_WINDOW_MS });
    now = T0 + LOGIN_BUDGET_WINDOW_MS;
    expect((await b.tryAcquire()).allowed).toBe(true);
  });

  it("persists across instances, so a restart cannot reset the count", async () => {
    for (let i = 0; i < 3; i++) expect((await budget().tryAcquire()).allowed).toBe(true);
    expect((await budget().tryAcquire()).allowed).toBe(false);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    expect(state).toEqual({ version: 1, loginAttempts: [T0, T0, T0] });
  });

  it("serializes concurrent calls in one process", async () => {
    const b = budget();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => b.tryAcquire()));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it.each([
    ["not JSON", "{oops"],
    ["wrong version", '{"version":2,"loginAttempts":[]}'],
    ["bad entries", '{"version":1,"loginAttempts":["x"]}'],
    ["array", "[]"],
  ])("treats a corrupt state file (%s) as a fully used budget for one hour", async (_l, content) => {
    await writeFile(statePath, content);
    expect(await budget().tryAcquire()).toEqual({ allowed: false, reason: "exhausted", nextAllowedAt: T0 + LOGIN_BUDGET_WINDOW_MS });
    expect(log.at("warn").join()).toContain("treating the budget as used for one hour");
    // Rewritten as valid state; the next hour is blocked, then logins resume.
    now = T0 + LOGIN_BUDGET_WINDOW_MS;
    expect((await budget().tryAcquire()).allowed).toBe(true);
  });

  it("clamps future timestamps (clock went backwards) so they still count but expire", async () => {
    await writeFile(statePath, JSON.stringify({ version: 1, loginAttempts: [T0 + 5 * LOGIN_BUDGET_WINDOW_MS] }));
    const peek = await budget().peek();
    expect(peek.attemptsInWindow).toBe(1);
    now = T0 + LOGIN_BUDGET_WINDOW_MS - 1;
    expect((await budget().peek()).attemptsInWindow).toBe(1);
  });

  it("refuses to log in when the attempt cannot be saved", async () => {
    await chmod(dir.path, 0o500);
    try {
      expect(await budget().tryAcquire()).toEqual({ allowed: false, reason: "state_unwritable", nextAllowedAt: null });
      expect(log.at("error").join()).toContain("not logging in");
    } finally {
      await chmod(dir.path, 0o700);
    }
  });

  it("drops attempts older than the window when it saves", async () => {
    const b = budget();
    for (let i = 0; i < 20; i++) {
      now = T0 + i * LOGIN_BUDGET_WINDOW_MS;
      await b.tryAcquire();
    }
    expect(JSON.parse(await readFile(statePath, "utf8")).loginAttempts).toEqual([now]);
  });
});
