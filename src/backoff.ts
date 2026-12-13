/**
 * Backoff after a failed cloud request (plan §6, decision C8).
 *
 * | Class               | First delay   | Doubles to a cap of |
 * |---------------------|---------------|---------------------|
 * | normal              | poll interval | 10 min              |
 * | rate_limited_cloud  | 5 min         | 30 min              |
 * | rate_limited_auth   | 15 min        | 60 min              |
 * | forbidden           | 30 min        | 30 min              |
 *
 * Every delay gets ±20 % jitter. The doubling counts consecutive failures of
 * the same class; a change of class starts again from that class's first
 * delay.
 */
import type { RpcFailure } from "./helper/helperClient.js";

export type BackoffClass = "normal" | "rate_limited_cloud" | "rate_limited_auth" | "forbidden";

const MIN = 60_000;
export const BACKOFF_LIMITS: Readonly<Record<Exclude<BackoffClass, "normal">, { baseMs: number; capMs: number }>> = {
  rate_limited_cloud: { baseMs: 5 * MIN, capMs: 30 * MIN },
  rate_limited_auth: { baseMs: 15 * MIN, capMs: 60 * MIN },
  forbidden: { baseMs: 30 * MIN, capMs: 30 * MIN },
};
export const NORMAL_CAP_MS = 10 * MIN;
export const JITTER = 0.2;

export function backoffClass(err: Pick<RpcFailure, "kind" | "subkind">): BackoffClass {
  if (err.kind === "rate_limited") return err.subkind === "auth" ? "rate_limited_auth" : "rate_limited_cloud";
  if (err.kind === "forbidden") return "forbidden";
  return "normal";
}

export function backoffDelayMs(cls: BackoffClass, attempt: number, pollIntervalMs: number, random: () => number): number {
  const { baseMs, capMs } = cls === "normal" ? { baseMs: pollIntervalMs, capMs: NORMAL_CAP_MS } : BACKOFF_LIMITS[cls];
  const base = Math.min(baseMs * 2 ** Math.max(attempt, 0), capMs);
  return Math.round(base * (1 + JITTER * (2 * random() - 1)));
}

/** Tracks consecutive failures for one requester. */
export class Backoff {
  private cls: BackoffClass | null = null;
  private attempt = 0;

  constructor(private readonly pollIntervalMs: number, private readonly random: () => number) {}

  next(err: Pick<RpcFailure, "kind" | "subkind">): number {
    const cls = backoffClass(err);
    if (cls !== this.cls) {
      this.cls = cls;
      this.attempt = 0;
    }
    const delay = backoffDelayMs(cls, this.attempt, this.pollIntervalMs, this.random);
    this.attempt += 1;
    return delay;
  }

  reset(): void {
    this.cls = null;
    this.attempt = 0;
  }
}

export function minutes(ms: number): string {
  const m = ms / MIN;
  return m < 1 ? `${Math.round(ms / 1000)} s` : `${Math.round(m)} min`;
}
