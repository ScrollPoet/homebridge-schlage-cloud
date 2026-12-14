/**
 * The read loop (plan §6, D8, D11).
 *
 * - One `list_locks` per tick, only while `canRead()` (helper ready and
 *   signed in). At most one read outstanding: a tick that finds the read
 *   worker busy is skipped.
 * - After a failure, the next read waits for the backoff delay (backoff.ts).
 *   Auth failures are handed to the auth state machine, which kicks the
 *   poller again once signed in.
 * - Logging cadence: a warning when reads start failing or the failure kind
 *   changes, a reminder every 30 minutes while they keep failing, one line on
 *   recovery, and a debug line for every read.
 *
 * While a HomeKit command is written or confirmed, `canRead()` is false and
 * the poller idles; the command controller kicks it when the command ends
 * (E3). Every read takes a ticket from `readTicket()` when it is sent, so
 * the controller can tell reads sent after a command's reply from older ones.
 *
 * Freshness is not decided here. Each lock's snapshot carries its own
 * "applied at" time (stateMapping.ts), so a read that returns an empty or
 * partial list refreshes nothing for the locks it omits (C5).
 */
import type { RpcFailure, RpcResult } from "./helper/helperClient.js";
import type { ListLocksResult } from "./helper/protocol.js";
import { Backoff, minutes } from "./backoff.js";
import { describe } from "./auth.js";
import { errorName, type Logger } from "./logger.js";

export const REMINDER_MS = 30 * 60_000;

export interface PollHelper {
  request(method: "list_locks", params: Record<string, never>): Promise<RpcResult<"list_locks">>;
  isWorkerBusy(worker: "read" | "command"): boolean;
}

export interface PollerOptions {
  pollIntervalS: number;
  log: Logger;
  /** The current helper, or null. */
  helper: () => PollHelper | null;
  /** Helper ready and signed in. */
  canRead: () => boolean;
  /** `ticket` is the read's ticket from `readTicket()` (0 without one). */
  onResult: (result: ListLocksResult, generation: number, ticket: number) => void;
  /** Called as each read is sent; returns its ticket. */
  readTicket?: () => number;
  /** Returns true if auth took the failure over. */
  onAuthFailure: (err: RpcFailure) => boolean;
  /** Called after every read outcome, so the platform re-evaluates. */
  onSettled?: () => void;
  now?: () => number;
  random?: () => number;
}

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopped = true;
  private readonly backoff: Backoff;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private lastSuccessAt: number | null = null;
  private failingSince: number | null = null;
  private failureKey: string | null = null;
  private lastReminderAt: number | null = null;

  constructor(private readonly opts: PollerOptions) {
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.pollIntervalS * 1000;
    this.backoff = new Backoff(this.intervalMs, opts.random ?? Math.random);
  }

  get running(): boolean {
    return !this.stopped;
  }

  /** Start (or resume) reading now. Called when the session becomes usable. */
  kick(): void {
    this.stopped = false;
    this.clearTimer();
    this.run();
  }

  /**
   * Resume after a command paused polling: read at the next interval, unless
   * a read is already running or scheduled. (After an unknown outcome the
   * controller kicks instead, for an immediate read.)
   */
  resume(): void {
    if (this.stopped || this.inFlight || this.timer !== null) return;
    this.schedule(this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    const helper = this.opts.helper();
    if (helper === null || !this.opts.canRead()) return; // idle until kicked
    if (helper.isWorkerBusy("read")) {
      this.opts.log.debug("Poll skipped: the previous read is still running.");
      this.schedule(this.intervalMs);
      return;
    }
    this.inFlight = true;
    const ticket = this.opts.readTicket?.() ?? 0;
    let r: RpcResult<"list_locks">;
    try {
      r = await helper.request("list_locks", {});
    } finally {
      this.inFlight = false;
    }
    if (this.stopped) return;
    if (r.ok) {
      this.succeeded(r.result, r.generation, ticket);
    } else {
      this.failed(r.error);
    }
    this.opts.onSettled?.();
  }

  private succeeded(result: ListLocksResult, generation: number, ticket: number): void {
    const now = this.now();
    if (this.failingSince !== null) {
      this.opts.log.info(`Schlage cloud reads recovered after ${minutes(now - this.failingSince)}.`);
    }
    this.failingSince = null;
    this.failureKey = null;
    this.lastReminderAt = null;
    this.lastSuccessAt = now;
    this.backoff.reset();
    this.opts.log.debug(`Read ${result.locks.length} lock(s), fetchSeq ${result.fetchSeq}; last success ${new Date(now).toISOString()}.`);
    this.opts.onResult(result, generation, ticket);
    this.schedule(this.intervalMs);
  }

  private failed(err: RpcFailure): void {
    if (this.opts.onAuthFailure(err)) return;
    if (err.kind === "local" && (err.subkind === "not_running" || err.subkind === "helper_exited")) {
      return; // the helper's next 'ready' leads to a sign-in, which kicks us
    }
    const now = this.now();
    const key = describe(err);
    const delay = this.backoff.next(err);
    if (this.failingSince === null) this.failingSince = now;
    const last = this.lastSuccessAt === null ? "no successful read yet" : `last success ${minutes(now - this.lastSuccessAt)} ago`;
    if (key !== this.failureKey) {
      this.failureKey = key;
      this.lastReminderAt = now;
      const hint = err.kind === "forbidden" ? " The Schlage cloud refused this client; a plugin update may be needed." : "";
      const log = err.kind === "forbidden" ? this.opts.log.error : this.opts.log.warn;
      log.call(this.opts.log, `Schlage cloud read failed (${key}); ${last}. Next try in ${minutes(delay)}.${hint}`);
    } else if (this.lastReminderAt !== null && now - this.lastReminderAt >= REMINDER_MS) {
      this.lastReminderAt = now;
      this.opts.log.warn(`Schlage cloud reads still failing (${key}) for ${minutes(now - this.failingSince)}; ${last}.`);
    } else {
      this.opts.log.debug(`Schlage cloud read failed (${key}); ${last}. Next try in ${minutes(delay)}.`);
    }
    this.schedule(delay);
  }

  private schedule(ms: number): void {
    this.clearTimer();
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, ms);
  }

  /**
   * H1 backstop. Every read starts here. `tick` is not expected to throw (it
   * checks the read worker right before the request), but if it or a result
   * handler ever does, the error is logged and reading continues at the
   * normal interval instead of becoming an unhandled rejection, which would
   * stop the whole bridge. The log names the error class only.
   */
  private run(): void {
    this.tick().catch((err: unknown) => {
      if (this.stopped) return;
      this.opts.log.error(`Schlage cloud read stopped on an unexpected error (${errorName(err)}); next try in ${minutes(this.intervalMs)}.`);
      this.schedule(this.intervalMs);
    });
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
