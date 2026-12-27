/**
 * HomeKit lock and unlock commands (M5a lock; M5b unlock behind an opt-in;
 * design reports §4–§8, decisions E1–E8 and F1–F12).
 *
 * One controller for the platform. It owns every command and every
 * confirmation read. Nothing about a command is persisted, so a restart can
 * never replay one, and no code path sends `set_locked` twice for one request.
 *
 * Request path:
 *   1. Fast checks in `handleSet` (Node's cached state), in this order:
 *      invalid value → INVALID; unlock while unlock is off (or the helper's
 *      unlock setting disagreed, F1) → NOT_ALLOWED, before anything else;
 *      unavailable, helper not ready or not signed in → COMMUNICATION; not
 *      eligible, no or stale command clock → NOT_ALLOWED; then the queue
 *      table below.
 *   2. Queue. One command worker serves every lock: a command is sent only
 *      when the worker is free (the previous `set_locked` really settled,
 *      not just timed out). Send windows (§5.4):
 *        lock          30 s from the tap (E4)
 *        unlock        only within the 5 s HomeKit hold (F3); otherwise
 *                      RESOURCE_BUSY and nothing is ever sent
 *        pending lock  30 s from when the unlock ahead of it finished (F4)
 *   3. `set_locked {locked, allowUnlock}`. `allowUnlock` is true only for an
 *      unlock with unlock enabled. The helper re-reads, re-checks and writes
 *      once; the PUT reply never reaches Node.
 *   4. HomeKit hold: `handleSet` settles at the first outcome, or after
 *      HOLD_MS; later outcomes only change characteristics.
 *   5. Confirmation (E3): polling is paused from the send until the command
 *      ends, and only reads this controller sends after the `accepted` reply
 *      count. "After" is decided by read tickets, a counter every read (poll,
 *      confirmation, or a `set_locked` pre-write read) takes when it is sent,
 *      not by clock time. Reads at +3/+6/+10/+15/+22/+30 s. Confirmed when a
 *      read shows the target state AND `connectivityUpdatedAt` later than the
 *      pre-write value (O1). Jammed with an advanced stamp ends as JAMMED.
 *      Otherwise the command times out after the +30 s read (at most +35 s).
 *   6. Errors: before the write → target reset; after a write that may have
 *      landed (or a soft timeout, a helper exit, an unreadable reply) → the
 *      lock shows UNKNOWN until the first read sent after that outcome, even
 *      if a new command starts meanwhile (F9a).
 *
 * Queue table, per lock (§5.3):
 *
 * | In progress                       | New request | Result                                   |
 * |-----------------------------------|-------------|------------------------------------------|
 * | nothing                           | either      | new command                              |
 * | lock (any phase)                  | lock        | join                                     |
 * | lock (any phase)                  | unlock      | BUSY: an unlock never follows a lock     |
 * | unlock, queued (not sent)         | lock        | cancel the unlock (F5); new lock         |
 * | unlock, writing or confirming     | lock        | pending lock (E5)                        |
 * | unlock, writing or confirming     | unlock      | join                                     |
 * | unlock + pending lock             | lock        | join the pending lock                    |
 * | unlock + pending lock             | unlock      | BUSY                                     |
 * | unknown outcome, not yet cleared  | lock        | new command (E6); current stays UNKNOWN  |
 * | unknown outcome, not yet cleared  | unlock      | BUSY until a fresh read (F6)             |
 *
 * A pending lock is promoted when the unlock ahead of it finishes, whatever
 * the outcome (F8), and is then an ordinary lock request: its own fresh
 * check, one write, its own confirmation. It is the user's separate request,
 * not a retry.
 *
 * Late-change watch (F9): for 10 minutes after a command ends without
 * confirmation (timeout or unknown), a poll that shows the lock reaching that
 * command's target with an advanced stamp and a `remote`/`unknown` action is
 * logged as possibly that request arriving late (a warning for unlock).
 *
 * Unlock is refused here first unless `unlockEnabled` (layer 1), and
 * `allowUnlock` on the wire is computed from it (layer 2). The helper's
 * policy (layer 3) and backend (layer 4) check their own copy of the opt-in,
 * from the `--unlock-enabled` spawn flag.
 */
import type { EventEmitter } from "node:events";
import { describe } from "./auth.js";
import { typeRefusal } from "./commandSupport.js";
import { actionText, type LockRecord } from "./discovery.js";
import type { RpcFailure, RpcResult } from "./helper/helperClient.js";
import type { ActionKind, ListLocksResult, LockSnapshot, RefusalReason, SetLockedResult } from "./helper/protocol.js";
import type { Logger } from "./logger.js";
import { commandClockAt, commandClockFresh, type Evaluation, type TargetState } from "./stateMapping.js";

/** D11: HomeKit waits at most this long for `onSet`. Also the unlock send window (F3). */
export const HOLD_MS = 5_000;
/** Decided: commandTimeout stays 30 s, fixed (E2, F12). Also the lock and pending-lock send windows (E4, F4). */
export const COMMAND_TIMEOUT_MS = 30_000;
/** A read sent by the +30 s slot may still count until this point. */
export const FINAL_READ_GRACE_MS = 5_000;
/** Confirmation reads, in ms after the `accepted` reply arrived. */
export const CONFIRM_SCHEDULE_MS: readonly number[] = [3_000, 6_000, 10_000, 15_000, 22_000, 30_000];
/** The unlock-is-off refusal is logged at most this often per lock. */
export const UNLOCK_REFUSED_LOG_MS = 10 * 60_000;
/** F9: how long after an unconfirmed command a matching change is reported as possibly late. */
export const LATE_WATCH_MS = 10 * 60_000;

/** Why `handleSet` failed, as a HAP status for the accessory to throw. */
export type CommandStatus = "not_allowed" | "communication" | "invalid" | "busy";

export class CommandError extends Error {
  constructor(readonly status: CommandStatus) {
    super(`command refused: ${status}`);
    this.name = "CommandError";
  }
}

export interface CommandHelper extends EventEmitter {
  readonly generation: number;
  isWorkerBusy(worker: "read" | "command"): boolean;
  request(method: "set_locked", params: { deviceId: string; locked: boolean; allowUnlock: boolean }): Promise<RpcResult<"set_locked">>;
  request(method: "list_locks", params: Record<string, never>): Promise<RpcResult<"list_locks">>;
}

export interface CommandControllerOptions {
  log: Logger;
  now?: () => number;
  /**
   * Unlock opt-in from the settings (`disableUnlock: false`). Layer 1 and the
   * source of the wire's `allowUnlock` (layer 2). Defaults to false.
   */
  unlockEnabled?: boolean;
  /**
   * False once a helper reported an unlock setting different from the
   * plugin's (F1): unlock is then refused at layer 1. Defaults to true.
   */
  helperUnlockAgrees?: () => boolean;
  /** The current helper, or null. */
  helper: () => CommandHelper | null;
  /** Helper ready and signed in. */
  canCommand: () => boolean;
  record: (deviceId: string) => LockRecord | undefined;
  evaluate: (rec: LockRecord) => Evaluation;
  /** Apply a `set_locked` snapshot (already / pre-write) through FetchOrder. */
  applySnapshot: (s: LockSnapshot, generation: number) => void;
  /** A `set_locked` refusal: its fresh read may have found the lock missing or disconnected. */
  applyRefusal: (deviceId: string, reason: RefusalReason, generation: number, fetchSeq: number) => void;
  /** Apply a confirmation read like a poll result (registry, accessories). */
  applyList: (result: ListLocksResult, generation: number) => void;
  /** A failed confirmation read: auth decides whether it is its business. */
  onReadFailure: (err: RpcFailure) => void;
  /** Something about these locks changed: re-evaluate and push. */
  changed: () => void;
  /**
   * A command (or an unknown outcome) ended for this lock, and its outcome is
   * logged: take the current state as logged, and put the target back in step.
   * Called before `changed()`.
   */
  ended: (deviceId: string) => void;
  /** Polling may run again: at once (`readNow`, after an unknown outcome) or at the next interval. */
  resumePolling: (readNow: boolean) => void;
}

/** `pending`: a lock waiting for the unlock ahead of it to finish (E5). */
type Phase = "pending" | "queued" | "writing" | "confirming" | "done";

interface Hold {
  promise: Promise<void>;
  settled: boolean;
  resolve: () => void;
  reject: (status: CommandStatus) => void;
}

interface Command {
  readonly deviceId: string;
  readonly logId: string;
  readonly target: TargetState;
  readonly requestedAt: number;
  phase: Phase;
  readonly hold: Hold;
  timers: NodeJS.Timeout[];
  /** Promoted from pending: its send window started when the unlock ahead finished (F4). */
  promoted: boolean;
  generation: number | null;
  /** The read ticket taken when `set_locked` was sent (its pre-write read is a fresh read). */
  sendTicket: number | null;
  /** `connectivityUpdatedAt` of the pre-write read, in ms. */
  pre: number | null;
  /** When the `accepted` reply arrived. */
  replyAt: number | null;
  /** The last read ticket handed out before the `accepted` reply: later tickets count. */
  replyTicket: number | null;
  slots: number[];
  /** The latest counted read of this lock, for the timeout line. */
  lastSeen: { state: LockSnapshot["lockState"]; advanced: boolean } | null;
}

interface Unknown {
  generation: number;
  /** The last read ticket handed out before the outcome: any later read clears it. */
  ticket: number;
  /** The target shown while no command is in progress (the pre-command target). */
  target: TargetState | null;
  /** Which request's outcome is unknown, for the clearing line. */
  verb: Verb;
}

interface LateWatch {
  target: TargetState;
  endedAt: number;
  /** The latest command clock seen for this lock, in ms. */
  stamp: number | null;
  /** The latest lock state seen for this lock. */
  state: LockSnapshot["lockState"] | null;
}

type Verb = "lock" | "unlock";

/** A transition the late-change watch reports: a warning for unlock, info for lock. */
interface LateLine {
  level: "warn" | "info";
  text: string;
}

const HAND_ACTIONS: ReadonlySet<ActionKind> = new Set(["thumbturn", "keypad", "one_touch", "auto_lock"]);

export class CommandController {
  private readonly now: () => number;
  private readonly unlockEnabled: boolean;
  /** The command being queued, written or confirmed, per lock. */
  private readonly active = new Map<string, Command>();
  /** A lock waiting for the active unlock to finish (E5), per lock. */
  private readonly pending = new Map<string, Command>();
  private readonly queue: Command[] = [];
  private readonly unknown = new Map<string, Unknown>();
  private readonly late = new Map<string, LateWatch>();
  private readonly unlockLoggedAt = new Map<string, number>();
  private writing: Command | null = null;
  private readTimer: NodeJS.Timeout | null = null;
  private readInFlight: { ticket: number } | null = null;
  private tickets = 0;
  private stopped = false;

  constructor(private readonly opts: CommandControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.unlockEnabled = opts.unlockEnabled === true;
  }

  /** True while a command is being written or confirmed: normal polling waits (E3). */
  get pollingPaused(): boolean {
    for (const c of this.active.values()) if (c.phase === "writing" || c.phase === "confirming") return true;
    return false;
  }

  /** Whether a command or an unknown outcome is in progress for this lock (logging defers to us). */
  owns(deviceId: string): boolean {
    return this.active.has(deviceId) || this.pending.has(deviceId) || this.unknown.has(deviceId);
  }

  /** Every read takes a ticket when it is sent (the poller too), so "sent after" never depends on the clock. */
  readTicket(): number {
    this.tickets += 1;
    return this.tickets;
  }

  stop(): void {
    this.stopped = true;
    if (this.readTimer) clearTimeout(this.readTimer);
    this.readTimer = null;
    for (const c of this.active.values()) this.clearTimers(c);
    for (const c of this.pending.values()) this.clearTimers(c);
  }

  // ---------------------------------------------------------------- HomeKit write

  /** The `LockTargetState` onSet. Resolves or throws `CommandError` within HOLD_MS. */
  handleSet(deviceId: string, target: TargetState | null): Promise<void> {
    if (target === null) return Promise.reject(new CommandError("invalid"));
    const rec = this.opts.record(deviceId);
    if (rec === undefined) return Promise.reject(new CommandError("communication"));
    const verb: Verb = target === "secured" ? "lock" : "unlock";

    // 1. Unlock opt-in first, whatever else is true (layer 1).
    if (verb === "unlock" && !this.unlockAllowed()) {
      this.logUnlockRefused(rec);
      return Promise.reject(new CommandError("not_allowed"));
    }

    // 2. Availability.
    const ev = this.opts.evaluate(rec);
    if (ev.unavailable !== null || !this.opts.canCommand() || this.opts.helper() === null || this.stopped) {
      this.opts.log.info(`${rec.logId}: HomeKit ${verb} request refused: the lock is not reachable right now.`);
      return Promise.reject(new CommandError("communication"));
    }

    // 3. Advisory eligibility on the cached snapshot (the helper decides on a fresh read).
    const s = rec.snapshot as LockSnapshot; // non-null: available
    const why = s.commandPolicy !== "eligible" ? typeRefusal(s.deviceType)
      : !commandClockFresh(s, this.now()) ? "the lock has not been in contact with the Schlage cloud recently."
      : null;
    if (why !== null) {
      this.opts.log.info(`${rec.logId}: HomeKit ${verb} request refused: ${why}`);
      return Promise.reject(new CommandError("not_allowed"));
    }

    // 4. The queue table (§5.3).
    return verb === "lock" ? this.requestLock(rec) : this.requestUnlock(rec);
  }

  private requestLock(rec: LockRecord): Promise<void> {
    const pend = this.pending.get(rec.deviceId);
    if (pend !== undefined) {
      this.opts.log.debug(`${rec.logId}: HomeKit lock request joined the queued one.`);
      return pend.hold.promise;
    }
    const act = this.active.get(rec.deviceId);
    if (act !== undefined && act.target === "secured") {
      this.opts.log.debug(`${rec.logId}: HomeKit lock request joined the one in progress.`);
      return act.hold.promise;
    }
    if (act !== undefined && act.phase === "queued") {
      // F5: the unlock has sent nothing yet; the newer lock intent replaces it.
      this.opts.log.info(`${rec.logId}: unlock request cancelled before sending: a lock request replaced it. Nothing was sent.`);
      this.finish(act, "busy");
    } else if (act !== undefined) {
      // E5: an unlock is writing or confirming. The lock waits until it has finished.
      const cmd = this.newCommand(rec, "secured", "pending");
      this.pending.set(rec.deviceId, cmd);
      cmd.timers.push(setTimeout(() => cmd.hold.resolve(), HOLD_MS));
      this.opts.log.info(`${rec.logId}: HomeKit asked to lock while an unlock request is in progress; the lock request will be sent when the unlock has finished.`);
      this.syncOverlay(rec.deviceId);
      this.opts.changed();
      return cmd.hold.promise;
    }
    return this.start(rec, "secured");
  }

  private requestUnlock(rec: LockRecord): Promise<void> {
    const busy = (why: string): Promise<void> => {
      this.opts.log.info(`${rec.logId}: HomeKit asked to unlock while ${why}; refused (an unlock is never queued). Nothing was sent.`);
      return Promise.reject(new CommandError("busy"));
    };
    if (this.unknown.has(rec.deviceId)) return busy("the last request's outcome is unknown (until the next fresh read)");
    if (this.pending.has(rec.deviceId)) return busy("a lock request is waiting");
    const act = this.active.get(rec.deviceId);
    if (act !== undefined && act.target === "secured") return busy("a lock request is in progress");
    if (act !== undefined) {
      this.opts.log.debug(`${rec.logId}: HomeKit unlock request joined the one in progress.`);
      return act.hold.promise;
    }
    return this.start(rec, "unsecured");
  }

  /** A new active command, queued for the worker. */
  private start(rec: LockRecord, target: TargetState): Promise<void> {
    const cmd = this.newCommand(rec, target, "queued");
    this.active.set(rec.deviceId, cmd);
    this.queue.push(cmd);
    if (target === "secured") {
      this.opts.log.info(`${rec.logId}: HomeKit asked to lock.`);
      cmd.timers.push(setTimeout(() => cmd.hold.resolve(), HOLD_MS));
      cmd.timers.push(setTimeout(() => this.expire(cmd), COMMAND_TIMEOUT_MS));
    } else {
      this.opts.log.info(`${rec.logId}: HomeKit asked to unlock.`);
      // F3: one timer decides both the hold and the send window, so there is no race between them.
      cmd.timers.push(setTimeout(() => this.unlockHoldEnds(cmd), HOLD_MS));
    }
    this.syncOverlay(rec.deviceId);
    this.opts.changed();
    this.pump();
    return cmd.hold.promise;
  }

  /** F3: at the end of the hold an unlock that is still queued is dropped; it is never sent later. */
  private unlockHoldEnds(cmd: Command): void {
    if (cmd.phase === "queued") {
      this.opts.log.warn(`${cmd.logId}: unlock request not sent within ${HOLD_MS / 1000} s (the Schlage helper was busy or not ready); dropped, because an unlock is never sent after HomeKit has its answer. Nothing was sent.`);
      this.finish(cmd, "busy");
      return;
    }
    cmd.hold.resolve();
  }

  // ---------------------------------------------------------------- queue

  /** Send the next queued command if the command worker is free. Safe to call any time. */
  pump(): void {
    if (this.stopped || this.writing !== null) return;
    const helper = this.opts.helper();
    if (helper === null || !this.opts.canCommand() || helper.isWorkerBusy("command")) return;
    const cmd = this.queue.shift();
    if (cmd === undefined) return;
    void this.send(cmd, helper);
  }

  /** A lock (or a promoted pending lock) not sent within its window (E4, F4). */
  private expire(cmd: Command): void {
    if (cmd.phase !== "queued") return;
    const i = this.queue.indexOf(cmd);
    if (i >= 0) this.queue.splice(i, 1);
    if (cmd.promoted) {
      this.opts.log.warn(`${cmd.logId}: queued lock request not sent within ${COMMAND_TIMEOUT_MS / 1000} s after the unlock finished (the Schlage helper was busy or not ready); dropped. The door may be unlocked. Check it.`);
    } else {
      this.opts.log.warn(`${cmd.logId}: lock request not sent within ${COMMAND_TIMEOUT_MS / 1000} s (the Schlage helper was busy or not ready); dropped. Nothing was sent.`);
    }
    this.finish(cmd, "communication");
  }

  private async send(cmd: Command, helper: CommandHelper): Promise<void> {
    cmd.phase = "writing";
    cmd.generation = helper.generation;
    // The helper's fresh pre-write read is a read sent now.
    cmd.sendTicket = this.readTicket();
    this.writing = cmd;
    const locked = cmd.target === "secured";
    // Layer 2: true only for an unlock while unlock is enabled.
    const allowUnlock = this.unlockEnabled && cmd.target === "unsecured";
    let r: RpcResult<"set_locked">;
    try {
      r = await helper.request("set_locked", { deviceId: cmd.deviceId, locked, allowUnlock });
    } catch {
      // WorkerBusyError: the guard above makes this a programming error. Nothing was sent.
      this.writing = null;
      this.opts.log.warn(`${cmd.logId}: ${verbOf(cmd)} request could not be sent (the Schlage helper was busy). Nothing was sent.`);
      this.finish(cmd, "communication");
      return;
    }
    this.writing = null;
    // The phase can change while the request runs (stop).
    if (this.stopped || (cmd.phase as Phase) === "done") return;
    if (r.ok) this.onWriteResult(cmd, r.result, r.generation);
    else this.onWriteFailure(cmd, r.error);
    this.pump();
  }

  private onWriteResult(cmd: Command, result: SetLockedResult, generation: number): void {
    const secs = this.secs(cmd);
    const verb = verbOf(cmd);
    switch (result.outcome) {
      case "refused":
        this.opts.applyRefusal(cmd.deviceId, result.reason, generation, result.fetchSeq);
        this.opts.log.warn(`${cmd.logId}: ${verb} request refused by the fresh check (${result.reason.replace(/_/g, " ")}); ${secs} s. Nothing was sent.`);
        this.finish(cmd, "not_allowed");
        return;
      case "already":
        this.opts.applySnapshot(result.snapshot, generation);
        this.freshRead(cmd, result.snapshot, generation);
        this.opts.log.info(`${cmd.logId} already ${stateOf(cmd)} (fresh read; no ${verb} request sent).`);
        this.finish(cmd, null);
        return;
      case "accepted": {
        this.opts.applySnapshot(result.preSnapshot, generation);
        this.freshRead(cmd, result.preSnapshot, generation);
        cmd.pre = Date.parse(result.preConnectivityUpdatedAt);
        cmd.replyAt = this.now();
        cmd.replyTicket = this.tickets;
        cmd.phase = "confirming";
        cmd.slots = CONFIRM_SCHEDULE_MS.map((d) => (cmd.replyAt as number) + d);
        cmd.hold.resolve();
        this.opts.log.info(`${cmd.logId}: ${verb} request accepted by the Schlage cloud after ${secs} s; confirming.`);
        cmd.timers.push(setTimeout(() => this.timeout(cmd), COMMAND_TIMEOUT_MS + FINAL_READ_GRACE_MS));
        this.syncOverlay(cmd.deviceId);
        this.opts.changed();
        this.armRead();
        return;
      }
    }
  }

  /**
   * The helper's pre-write snapshot is a fresh read sent after `send`: it
   * clears an older unknown outcome (F9a) and feeds the late-change watch.
   */
  private freshRead(cmd: Command, s: LockSnapshot, generation: number): void {
    this.watchSeen(s);
    const u = this.unknown.get(cmd.deviceId);
    if (u !== undefined && cmd.sendTicket !== null && (generation !== u.generation || cmd.sendTicket > u.ticket)) {
      this.clearUnknown(cmd.deviceId, null);
    }
  }

  private onWriteFailure(cmd: Command, err: RpcFailure): void {
    const secs = this.secs(cmd);
    const verb = verbOf(cmd);
    if (err.outcomeUnknown) {
      const rest = verb === "unlock"
        ? "Not retried; the door may be unlocked. Showing Unknown until the next fresh read."
        : "Not retried; showing Unknown until the next fresh read.";
      this.opts.log.warn(`${cmd.logId}: ${verb} request outcome unknown (${describe(err)}) after ${secs} s. ${rest}`);
      this.markUnknown(cmd);
      return;
    }
    this.opts.log.warn(`${cmd.logId}: ${verb} request failed before anything was sent (${describe(err)}) after ${secs} s.`);
    this.finish(cmd, "communication");
  }

  // ---------------------------------------------------------------- confirmation reads

  private armRead(): void {
    if (this.readTimer) clearTimeout(this.readTimer);
    this.readTimer = null;
    if (this.stopped) return;
    let next: number | null = null;
    for (const c of this.active.values()) {
      if (c.phase !== "confirming") continue;
      const slot = c.slots[0];
      if (slot !== undefined && (next === null || slot < next)) next = slot;
    }
    if (next === null) return;
    this.readTimer = setTimeout(() => void this.readSlot(), Math.max(next - this.now(), 0));
  }

  private async readSlot(): Promise<void> {
    this.readTimer = null;
    const now = this.now();
    // Every confirming command's due slots are served (or skipped) by this one read.
    for (const c of this.active.values()) {
      if (c.phase === "confirming") c.slots = c.slots.filter((t) => t > now);
    }
    const helper = this.opts.helper();
    if (helper === null || !this.opts.canCommand() || this.readInFlight !== null || helper.isWorkerBusy("read")) {
      this.opts.log.debug("Confirmation read skipped: the read channel is busy or not ready.");
      this.afterRead();
      return;
    }
    const ticket = this.readTicket();
    const sentAt = now;
    this.readInFlight = { ticket };
    let r: RpcResult<"list_locks">;
    try {
      r = await helper.request("list_locks", {});
    } catch {
      this.readInFlight = null;
      this.afterRead();
      return;
    }
    this.readInFlight = null;
    if (this.stopped) return;
    if (r.ok) {
      this.opts.applyList(r.result, r.generation);
      this.observe(r.result, r.generation, ticket, sentAt);
    } else {
      this.opts.log.debug(`Confirmation read failed (${describe(r.error)}).`);
      this.opts.onReadFailure(r.error);
    }
    this.afterRead();
  }

  /**
   * After a confirmation read (or a skipped slot): time out commands with no
   * slot left, unless a read of ours is still running (it was sent inside the
   * window and calls back here; the +35 s cap bounds it). Then re-arm.
   */
  private afterRead(): void {
    if (this.readInFlight === null) {
      for (const c of [...this.active.values()]) {
        if (c.phase === "confirming" && c.slots.length === 0) this.timeout(c);
      }
    }
    this.armRead();
    this.opts.changed();
  }

  /**
   * Every applied list result passes through here: poll results (`ownSentAt`
   * null) and this controller's confirmation reads. Only own reads with a
   * ticket after the `accepted` reply can confirm (E3). Any read with a ticket
   * after an unknown outcome, or from a newer helper process, clears it.
   * Poll results also feed the late-change watch (F9).
   */
  observe(result: ListLocksResult, generation: number, ticket: number, ownSentAt: number | null = null): void {
    for (const s of result.locks) {
      const cmd = this.active.get(s.deviceId);
      if (ownSentAt !== null && cmd !== undefined && cmd.phase === "confirming" && cmd.replyTicket !== null
          && ticket > cmd.replyTicket && generation === cmd.generation) {
        this.check(cmd, s, ownSentAt);
      }
      const lateLine = ownSentAt === null && !this.active.has(s.deviceId) ? this.lateChange(s) : null;
      this.watchSeen(s);
      const u = this.unknown.get(s.deviceId);
      if (u !== undefined && (generation !== u.generation || ticket > u.ticket)) {
        this.clearUnknown(s.deviceId, lateLine);
      } else if (lateLine !== null) {
        // The controller logs this transition itself, then marks it logged.
        if (lateLine.level === "warn") this.opts.log.warn(lateLine.text);
        else this.opts.log.info(lateLine.text);
        this.opts.ended(s.deviceId);
        this.opts.changed();
      }
    }
  }

  private check(cmd: Command, s: LockSnapshot, sentAt: number): void {
    const cu = commandClockAt(s);
    const advanced = cu !== null && cmd.pre !== null && cu > cmd.pre;
    const wanted = cmd.target === "secured" ? "locked" : "unlocked";
    cmd.lastSeen = { state: s.lockState, advanced };
    const offset = ((sentAt - (cmd.replyAt as number)) / 1000).toFixed(1);
    this.opts.log.debug(`${cmd.logId}: confirmation read +${offset} s: ${s.lockState.toUpperCase()}, contact ${advanced ? "advanced" : "not advanced"}.`);
    if (!advanced) return;
    const rec = this.opts.record(cmd.deviceId);
    const kind = rec?.actionKind ?? "unknown";
    if (s.lockState === wanted) {
      const how = HAND_ACTIONS.has(kind) ? `reached by ${actionText(kind)}` : `last action: ${actionText(kind)}`;
      this.opts.log.info(`${cmd.logId} now ${stateOf(cmd)} (reported after HomeKit ${verbOf(cmd)} request; ${how}; ${this.secs(cmd)} s).`);
      // The target was reached: an older watch for the same target is moot.
      if (this.late.get(cmd.deviceId)?.target === cmd.target) this.late.delete(cmd.deviceId);
      this.finish(cmd, null);
      return;
    }
    if (s.lockState === "jammed") {
      this.opts.log.warn(`${cmd.logId} reported JAMMED after ${verbOf(cmd) === "lock" ? "a lock" : "an unlock"} request (${this.secs(cmd)} s). Check the door; no retry.`);
      this.finish(cmd, null);
    }
    // The opposite state with an advanced stamp: someone or something acted. Keep reading.
  }

  private timeout(cmd: Command): void {
    if (cmd.phase !== "confirming") return;
    const seen = cmd.lastSeen;
    const kind = this.opts.record(cmd.deviceId)?.actionKind ?? "unknown";
    const last = seen === null
      ? "no read counted"
      : `last read: ${stateWord(seen.state)}, contact ${seen.advanced ? "advanced" : "not advanced"}; last action: ${actionText(kind)}`;
    const later = verbOf(cmd) === "unlock" ? "the lock may still unlock later" : "the lock may still lock later";
    this.opts.log.warn(`${cmd.logId} did not confirm ${stateOf(cmd)} within ${COMMAND_TIMEOUT_MS / 1000} s (${last}). No retry; ${later}.`);
    this.startWatch(cmd);
    this.finish(cmd, null);
  }

  // ---------------------------------------------------------------- outcomes

  /**
   * End a command. `status` non-null rejects a hold that has not answered
   * yet. `readNow` asks for an immediate read (an unknown outcome). When the
   * active command ends, a pending lock for the same lock is promoted (E5, F8).
   */
  private finish(cmd: Command, status: CommandStatus | null, readNow = false): void {
    if (cmd.phase === "done") return;
    cmd.phase = "done";
    this.clearTimers(cmd);
    const i = this.queue.indexOf(cmd);
    if (i >= 0) this.queue.splice(i, 1);
    if (status === null) cmd.hold.resolve();
    else cmd.hold.reject(status);
    if (this.pending.get(cmd.deviceId) === cmd) this.pending.delete(cmd.deviceId);
    if (this.active.get(cmd.deviceId) === cmd) {
      this.active.delete(cmd.deviceId);
      this.promote(cmd.deviceId);
    }
    this.syncOverlay(cmd.deviceId);
    this.afterEnd(cmd.deviceId, readNow);
  }

  /** E5/F4: the unlock ahead has finished; the pending lock goes to the queue with a fresh 30 s window. */
  private promote(deviceId: string): void {
    const cmd = this.pending.get(deviceId);
    if (cmd === undefined || this.stopped) return;
    this.pending.delete(deviceId);
    cmd.phase = "queued";
    cmd.promoted = true;
    this.active.set(deviceId, cmd);
    this.queue.push(cmd);
    cmd.timers.push(setTimeout(() => this.expire(cmd), COMMAND_TIMEOUT_MS));
    this.opts.log.info(`${cmd.logId}: the unlock request has finished; sending the queued lock request.`);
  }

  private markUnknown(cmd: Command): void {
    const deviceId = cmd.deviceId;
    const rec = this.opts.record(deviceId);
    this.unknown.set(deviceId, {
      generation: cmd.generation ?? -1, ticket: this.tickets, target: rec?.lastKnownTarget ?? null, verb: verbOf(cmd),
    });
    this.startWatch(cmd);
    this.finish(cmd, cmd.hold.settled ? null : "communication", true);
  }

  /** `late` non-null: the clearing read is also a possibly late change (F9); the line says so. */
  private clearUnknown(deviceId: string, late: LateLine | null): void {
    const u = this.unknown.get(deviceId);
    this.unknown.delete(deviceId);
    const rec = this.opts.record(deviceId);
    if (rec === undefined || u === undefined) return;
    this.syncOverlay(deviceId);
    const ev = this.opts.evaluate(rec);
    const state = ev.current === null ? "NO RESPONSE" : ev.current.toUpperCase();
    const text = `${rec.logId} now ${state} (reported by the Schlage cloud after ${u.verb === "lock" ? "a lock" : "an unlock"} request with unknown outcome; last action: ${actionText(rec.actionKind)}).`;
    if (late === null) this.opts.log.info(text);
    else if (late.level === "warn") this.opts.log.warn(`${text} This may be that request arriving late.`);
    else this.opts.log.info(`${text} This may be that request arriving late.`);
    this.opts.ended(deviceId);
    this.opts.changed();
  }

  private afterEnd(deviceId: string, readNow: boolean): void {
    this.opts.ended(deviceId);
    this.opts.changed();
    if (!this.pollingPaused) this.opts.resumePolling(readNow);
    this.pump();
  }

  /**
   * The overlay `stateMapping` reads (F9a): an uncleared unknown outcome
   * keeps current UNKNOWN even while a newer command runs; the target is the
   * newest request's (a pending lock's first), else the pre-command target.
   */
  private syncOverlay(deviceId: string): void {
    const rec = this.opts.record(deviceId);
    if (rec === undefined) return;
    const u = this.unknown.get(deviceId);
    const cmd = this.pending.get(deviceId) ?? this.active.get(deviceId);
    if (u !== undefined) rec.command = { kind: "unknown", target: cmd?.target ?? u.target };
    else if (cmd !== undefined) rec.command = { kind: "active", target: cmd.target };
    else rec.command = null;
  }

  // ---------------------------------------------------------------- late-change watch (F9)

  private startWatch(cmd: Command): void {
    const s = this.opts.record(cmd.deviceId)?.snapshot ?? null;
    const stamp = s === null ? cmd.pre : maxOrNull(commandClockAt(s), cmd.pre);
    this.late.set(cmd.deviceId, { target: cmd.target, endedAt: this.now(), stamp, state: s?.lockState ?? null });
  }

  /** Remember the latest state and stamp for a watched lock. */
  private watchSeen(s: LockSnapshot): void {
    const w = this.late.get(s.deviceId);
    if (w === undefined) return;
    w.stamp = maxOrNull(commandClockAt(s), w.stamp);
    w.state = s.lockState;
  }

  /**
   * A poll of a watched lock: the line to log if it reached the watched
   * target with an advanced stamp and no hand action, else null. Ends the
   * watch at 10 min, at a hand-action change, or when it reports.
   */
  private lateChange(s: LockSnapshot): LateLine | null {
    const w = this.late.get(s.deviceId);
    if (w === undefined) return null;
    const now = this.now();
    if (now - w.endedAt > LATE_WATCH_MS) {
      this.late.delete(s.deviceId);
      return null;
    }
    const cu = commandClockAt(s);
    const advanced = cu !== null && (w.stamp === null || cu > w.stamp);
    if (!advanced) return null;
    const rec = this.opts.record(s.deviceId);
    const kind = rec?.actionKind ?? "unknown";
    if (HAND_ACTIONS.has(kind)) {
      this.late.delete(s.deviceId);
      return null;
    }
    const wanted = w.target === "secured" ? "locked" : "unlocked";
    if (s.lockState !== wanted || w.state === wanted || (kind !== "remote" && kind !== "unknown")) return null;
    this.late.delete(s.deviceId);
    const mins = ((now - w.endedAt) / 60_000).toFixed(1);
    const unlock = w.target === "unsecured";
    const state = unlock ? "UNSECURED" : "SECURED";
    const logId = rec?.logId ?? "lock";
    return {
      level: unlock ? "warn" : "info",
      text: `${logId} now ${state} (reported by the Schlage cloud; last action: ${actionText(kind)}), ${mins} min after a HomeKit ${unlock ? "unlock" : "lock"} request that did not confirm. This may be that request arriving late.`,
    };
  }

  // ---------------------------------------------------------------- helpers

  private unlockAllowed(): boolean {
    return this.unlockEnabled && (this.opts.helperUnlockAgrees?.() ?? true);
  }

  private newCommand(rec: LockRecord, target: TargetState, phase: "queued" | "pending"): Command {
    let resolve!: () => void;
    let reject!: (status: CommandStatus) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = (status) => rej(new CommandError(status));
    });
    // A hold rejected after HomeKit stopped waiting must not surface as unhandled.
    promise.catch(() => undefined);
    const hold: Hold = {
      promise,
      settled: false,
      resolve: () => {
        if (hold.settled) return;
        hold.settled = true;
        resolve();
      },
      reject: (status) => {
        if (hold.settled) return;
        hold.settled = true;
        reject(status);
      },
    };
    return {
      deviceId: rec.deviceId, logId: rec.logId, target, requestedAt: this.now(), phase, hold, timers: [], promoted: false,
      generation: null, sendTicket: null, pre: null, replyAt: null, replyTicket: null, slots: [], lastSeen: null,
    };
  }

  private clearTimers(cmd: Command): void {
    for (const t of cmd.timers) clearTimeout(t);
    cmd.timers = [];
  }

  private secs(cmd: Command): string {
    return ((this.now() - cmd.requestedAt) / 1000).toFixed(1);
  }

  private logUnlockRefused(rec: LockRecord): void {
    const now = this.now();
    const last = this.unlockLoggedAt.get(rec.deviceId);
    if (last !== undefined && now - last < UNLOCK_REFUSED_LOG_MS) return;
    this.unlockLoggedAt.set(rec.deviceId, now);
    // A type that gets no commands comes first: turning unlock on would not help.
    const s = rec.snapshot;
    if (s !== null && s.commandPolicy !== "eligible") {
      const also = this.unlockEnabled
        ? "Unlock is also refused because the Schlage helper's unlock setting did not match the plugin's."
        : "Unlock is also off in the plugin settings.";
      this.opts.log.info(`${rec.logId}: HomeKit unlock request refused: ${typeRefusal(s.deviceType)} ${also}`);
      return;
    }
    const why = this.unlockEnabled
      ? "Unlock is refused because the Schlage helper's unlock setting did not match the plugin's"
      : "Unlock is off in the plugin settings (Disable unlock)";
    this.opts.log.info(`${rec.logId}: HomeKit asked to unlock. ${why}; nothing was sent.`);
  }
}

function verbOf(cmd: Command): Verb {
  return cmd.target === "secured" ? "lock" : "unlock";
}

function stateOf(cmd: Command): string {
  return cmd.target === "secured" ? "LOCKED" : "UNLOCKED";
}

function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function stateWord(state: LockSnapshot["lockState"]): string {
  switch (state) {
    case "locked": return "SECURED";
    case "unlocked": return "UNSECURED";
    case "jammed": return "JAMMED";
    default: return "UNKNOWN";
  }
}
