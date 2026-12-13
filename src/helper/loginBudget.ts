/**
 * The login budget (plan §3, D4): at most 3 password logins, successful or
 * failed, in any rolling hour, counting helper restarts.
 *
 * Attempt times persist in `<storage>/schlage-cloud/state.json` so that a
 * child-bridge restart cannot reset the count. The file holds no secret.
 *
 * Rules:
 * - An attempt is recorded and persisted BEFORE the login request is sent,
 *   so a crash during login still counts. If it cannot be persisted, the
 *   login is refused (fail safe).
 * - A missing file is an empty budget. A file that exists but cannot be read
 *   or does not validate counts as a fully used budget for one hour (B11),
 *   is logged once, and is rewritten.
 * - Times in the future (the clock went backwards) are clamped to now, so
 *   they still count and expire within the hour.
 *
 * The auth latch (halt after a rejected first login) is not here: it is
 * in-memory only and belongs to the platform.
 */
import { readFile } from "node:fs/promises";
import type { Logger } from "../logger.js";
import { atomicWriteFile, errnoCode } from "../fsutil.js";

export const LOGIN_BUDGET_MAX = 3;
export const LOGIN_BUDGET_WINDOW_MS = 60 * 60 * 1000;
const STATE_VERSION = 1;
const KEEP_ENTRIES = 10;

export type BudgetDecision =
  | { allowed: true; attemptsInWindow: number }
  | { allowed: false; reason: "exhausted" | "state_unwritable"; nextAllowedAt: number | null };

interface StateFile {
  version: 1;
  loginAttempts: number[];
}

export class LoginBudget {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly statePath: string,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Check the budget and, if a login is allowed, record the attempt. */
  tryAcquire(): Promise<BudgetDecision> {
    const run = this.chain.then(() => this.acquire());
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** When the next login would be allowed, without recording anything. */
  async peek(): Promise<{ attemptsInWindow: number; nextAllowedAt: number | null }> {
    const now = this.now();
    const attempts = window(await this.load(now), now);
    return { attemptsInWindow: attempts.length, nextAllowedAt: nextAllowed(attempts) };
  }

  private async acquire(): Promise<BudgetDecision> {
    const now = this.now();
    const attempts = window(await this.load(now), now);
    if (attempts.length >= LOGIN_BUDGET_MAX) {
      return { allowed: false, reason: "exhausted", nextAllowedAt: nextAllowed(attempts) };
    }
    attempts.push(now);
    try {
      await this.save(attempts);
    } catch (err) {
      this.log.error(`Login budget: cannot save ${STATE_NAME} (${errnoCode(err) ?? "error"}); not logging in.`);
      return { allowed: false, reason: "state_unwritable", nextAllowedAt: null };
    }
    return { allowed: true, attemptsInWindow: attempts.length };
  }

  private async load(now: number): Promise<number[]> {
    let text: string;
    try {
      text = await readFile(this.statePath, "utf8");
    } catch (err) {
      if (errnoCode(err) === "ENOENT") return [];
      return this.failSafe(now, `cannot read ${STATE_NAME} (${errnoCode(err) ?? "error"})`);
    }
    const parsed = parseState(text);
    if (parsed === null) {
      return this.failSafe(now, `${STATE_NAME} is not valid`);
    }
    return parsed.loginAttempts.map((t) => Math.min(t, now));
  }

  private async failSafe(now: number, why: string): Promise<number[]> {
    this.log.warn(`Login budget: ${why}; treating the budget as used for one hour.`);
    const full = Array.from({ length: LOGIN_BUDGET_MAX }, () => now);
    await this.save(full).catch(() => undefined);
    return full;
  }

  private save(attempts: number[]): Promise<void> {
    const state: StateFile = { version: STATE_VERSION, loginAttempts: attempts.slice(-KEEP_ENTRIES) };
    return atomicWriteFile(this.statePath, JSON.stringify(state) + "\n");
  }
}

const STATE_NAME = "state.json";

function window(attempts: number[], now: number): number[] {
  return attempts.filter((t) => now - t < LOGIN_BUDGET_WINDOW_MS).sort((a, b) => a - b);
}

function nextAllowed(sortedInWindow: number[]): number | null {
  if (sortedInWindow.length < LOGIN_BUDGET_MAX) return null;
  const oldestThatMustExpire = sortedInWindow[sortedInWindow.length - LOGIN_BUDGET_MAX];
  return oldestThatMustExpire === undefined ? null : oldestThatMustExpire + LOGIN_BUDGET_WINDOW_MS;
}

function parseState(text: string): StateFile | null {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (rec.version !== STATE_VERSION) return null;
  const list = rec.loginAttempts;
  if (!Array.isArray(list) || list.length > 1000) return null;
  if (!list.every((t) => typeof t === "number" && Number.isSafeInteger(t) && t >= 0)) return null;
  return { version: 1, loginAttempts: list as number[] };
}
