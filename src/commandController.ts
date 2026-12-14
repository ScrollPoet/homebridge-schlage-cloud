/**
 * HomeKit lock commands (M5a, lock only; design report §4–§8, decisions E1–E7).
 *
 * One controller for the platform. It owns every command and every
 * confirmation read. Nothing about a command is persisted, so a restart can
 * never replay one, and no code path sends `set_locked` twice for one request.
 *
 * Request path:
 *   1. Fast checks in `handleSet` (Node's cached state):
 *      unlock → NOT_ALLOWED, always (M5a); unavailable, helper not ready or
 *      not signed in → COMMUNICATION; not eligible, no or stale command clock
 *      → NOT_ALLOWED; the same target already active → join.
 *   2. Queue. One command worker serves every lock: a command is sent only
 *      when the worker is free (the previous `set_locked` really settled,
 *      not just timed out). A command not sent within COMMAND_TIMEOUT_MS of
 *      the tap is dropped (E4).
 *   3. `set_locked {locked: true, allowUnlock: false}`. The helper re-reads,
 *      re-checks and writes once; the PUT reply never reaches Node.
 *   4. HomeKit hold: `handleSet` settles at the first outcome, or after
 *      HOLD_MS; later outcomes only change characteristics.
 *   5. Confirmation (E3): polling is paused from the send until the command
 *      ends, and only reads this controller sends after the `accepted` reply
 *      count. "After" is decided by read tickets, a counter every read
 *      (poll or confirmation) takes when it is sent, not by clock time. Reads at +3/+6/+10/+15/+22/+30 s. Confirmed when a read shows
 *      the target state AND `connectivityUpdatedAt` later than the pre-write
 *      value (O1). Jammed with an advanced stamp ends as JAMMED. Otherwise
 *      the command times out after the +30 s read (at most +35 s).
 *   6. Errors: before the write → target reset; after a write that may have
 *      landed (or a soft timeout, a helper exit, an unreadable reply) → the
 *      lock shows UNKNOWN until the first read sent after that outcome.
 *
 * Unlock is refused here before anything else, and `allowUnlock` is the
 * constant `false`: two of the four independent unlock refusals (the helper's
 * policy and backend are the other two).
 */
import type { EventEmitter } from "node:events";
import { describe } from "./auth.js";
import { actionText, type LockRecord } from "./discovery.js";
import type { RpcFailure, RpcResult } from "./helper/helperClient.js";
import type { ListLocksResult, LockSnapshot, SetLockedResult } from "./helper/protocol.js";
import type { Logger } from "./logger.js";
import { commandClockAt, commandClockFresh, type Evaluation, type TargetState } from "./stateMapping.js";

/** M5a: unlock is never sent. The helper refuses it too (policy and backend). */
export const UNLOCK_ENABLED = false;
/** Always sent as `allowUnlock` in M5a. */
export const ALLOW_UNLOCK = false;
/** D11: HomeKit waits at most this long for `onSet`. */
export const HOLD_MS = 5_000;
/** Decided: commandTimeout stays 30 s, fixed (E2). */
export const COMMAND_TIMEOUT_MS = 30_000;
/** A read sent by the +30 s slot may still count until this point. */
export const FINAL_READ_GRACE_MS = 5_000;
/** Confirmation reads, in ms after the `accepted` reply arrived. */
export const CONFIRM_SCHEDULE_MS: readonly number[] = [3_000, 6_000, 10_000, 15_000, 22_000, 30_000];
/** The unlock refusal is logged at most this often per lock. */
export const UNLOCK_REFUSED_LOG_MS = 10 * 60_000;

/** Why `handleSet` failed, as a HAP status for the accessory to throw. */
export type CommandStatus = "not_allowed" | "communication" | "invalid";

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
  /** The current helper, or null. */
  helper: () => CommandHelper | null;
  /** Helper ready and signed in. */
  canCommand: () => boolean;
  record: (deviceId: string) => LockRecord | undefined;
  evaluate: (rec: LockRecord) => Evaluation;
  /** Apply a `set_locked` snapshot (already / pre-write) through FetchOrder. */
  applySnapshot: (s: LockSnapshot, generation: number) => void;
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

type Phase = "queued" | "writing" | "confirming" | "done";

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
  generation: number | null;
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
}

export class CommandController {
  private readonly now: () => number;
  private readonly commands = new Map<string, Command>();
  private readonly queue: Command[] = [];
  private readonly unknown = new Map<string, Unknown>();
  private readonly unlockLoggedAt = new Map<string, number>();
  private writing: Command | null = null;
  private readTimer: NodeJS.Timeout | null = null;
  private readInFlight: { ticket: number } | null = null;
  private tickets = 0;
  private stopped = false;

  constructor(private readonly opts: CommandControllerOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** True while a command is being written or confirmed: normal polling waits (E3). */
  get pollingPaused(): boolean {
    for (const c of this.commands.values()) if (c.phase === "writing" || c.phase === "confirming") return true;
    return false;
  }

  /** Whether a command or an unknown outcome is in progress for this lock (logging defers to us). */
  owns(deviceId: string): boolean {
    return this.commands.has(deviceId) || this.unknown.has(deviceId);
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
    for (const c of this.commands.values()) this.clearTimers(c);
  }

  // ---------------------------------------------------------------- HomeKit write

  /** The `LockTargetState` onSet. Resolves or throws `CommandError` within HOLD_MS. */
  handleSet(deviceId: string, target: TargetState | null): Promise<void> {
    if (target === null) return Promise.reject(new CommandError("invalid"));
    const rec = this.opts.record(deviceId);
    if (rec === undefined) return Promise.reject(new CommandError("communication"));

    // 1. Unlock first, whatever else is true (M5a).
    if (target === "unsecured" && !UNLOCK_ENABLED) {
      this.logUnlockRefused(rec);
      return Promise.reject(new CommandError("not_allowed"));
    }

    // 2. Availability.
    const ev = this.opts.evaluate(rec);
    if (ev.unavailable !== null || !this.opts.canCommand() || this.opts.helper() === null || this.stopped) {
      this.opts.log.info(`${rec.logId}: HomeKit lock request refused: the lock is not reachable right now.`);
      return Promise.reject(new CommandError("communication"));
    }

    // 3. Advisory eligibility on the cached snapshot (the helper decides on a fresh read).
    const s = rec.snapshot as LockSnapshot; // non-null: available
    const why = s.commandPolicy !== "eligible" ? "this lock type is not enabled for commands"
      : !commandClockFresh(s, this.now()) ? "the lock has not been in contact with the Schlage cloud recently"
      : null;
    if (why !== null) {
      this.opts.log.info(`${rec.logId}: HomeKit lock request refused: ${why}.`);
      return Promise.reject(new CommandError("not_allowed"));
    }

    // 4. Same target already in progress: join it. (Pending lock and
    //    RESOURCE_BUSY need an unlock in flight: M5b.)
    const active = this.commands.get(deviceId);
    if (active !== undefined && active.target === target) {
      this.opts.log.debug(`${rec.logId}: HomeKit lock request joined the one in progress.`);
      return active.hold.promise;
    }

    // 5. New command.
    const cmd = this.newCommand(rec, target);
    this.unknown.delete(deviceId);
    this.commands.set(deviceId, cmd);
    rec.command = { kind: "active", target };
    this.queue.push(cmd);
    this.opts.log.info(`${rec.logId}: HomeKit asked to lock.`);
    cmd.timers.push(setTimeout(() => cmd.hold.resolve(), HOLD_MS));
    cmd.timers.push(setTimeout(() => this.expire(cmd), COMMAND_TIMEOUT_MS));
    this.opts.changed();
    this.pump();
    return cmd.hold.promise;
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

  private expire(cmd: Command): void {
    if (cmd.phase !== "queued") return;
    const i = this.queue.indexOf(cmd);
    if (i >= 0) this.queue.splice(i, 1);
    this.opts.log.warn(`${cmd.logId}: lock request not sent within ${COMMAND_TIMEOUT_MS / 1000} s (the Schlage helper was busy or not ready); dropped. Nothing was sent.`);
    this.finish(cmd, "communication");
  }

  private async send(cmd: Command, helper: CommandHelper): Promise<void> {
    cmd.phase = "writing";
    cmd.generation = helper.generation;
    this.writing = cmd;
    let r: RpcResult<"set_locked">;
    try {
      r = await helper.request("set_locked", { deviceId: cmd.deviceId, locked: cmd.target === "secured", allowUnlock: ALLOW_UNLOCK });
    } catch {
      // WorkerBusyError: the guard above makes this a programming error. Nothing was sent.
      this.writing = null;
      this.opts.log.warn(`${cmd.logId}: lock request could not be sent (the Schlage helper was busy). Nothing was sent.`);
      this.finish(cmd, "communication");
      return;
    }
    this.writing = null;
    // The phase can change while the request runs (stop, or a future cancel path).
    if (this.stopped || (cmd.phase as Phase) === "done") return;
    if (r.ok) this.onWriteResult(cmd, r.result, r.generation);
    else this.onWriteFailure(cmd, r.error);
    this.pump();
  }

  private onWriteResult(cmd: Command, result: SetLockedResult, generation: number): void {
    const secs = this.secs(cmd);
    switch (result.outcome) {
      case "refused":
        this.opts.log.warn(`${cmd.logId}: lock request refused by the fresh check (${result.reason.replace(/_/g, " ")}); ${secs} s. Nothing was sent.`);
        this.finish(cmd, "not_allowed");
        return;
      case "already":
        this.opts.applySnapshot(result.snapshot, generation);
        this.opts.log.info(`${cmd.logId} already LOCKED (fresh read; no lock request sent).`);
        this.finish(cmd, null);
        return;
      case "accepted": {
        this.opts.applySnapshot(result.preSnapshot, generation);
        cmd.pre = Date.parse(result.preConnectivityUpdatedAt);
        cmd.replyAt = this.now();
        cmd.replyTicket = this.tickets;
        cmd.phase = "confirming";
        cmd.slots = CONFIRM_SCHEDULE_MS.map((d) => (cmd.replyAt as number) + d);
        cmd.hold.resolve();
        this.opts.log.info(`${cmd.logId}: lock request accepted by the Schlage cloud after ${secs} s; confirming.`);
        cmd.timers.push(setTimeout(() => this.timeout(cmd), COMMAND_TIMEOUT_MS + FINAL_READ_GRACE_MS));
        this.opts.changed();
        this.armRead();
        return;
      }
    }
  }

  private onWriteFailure(cmd: Command, err: RpcFailure): void {
    const secs = this.secs(cmd);
    if (err.outcomeUnknown) {
      this.opts.log.warn(`${cmd.logId}: lock request outcome unknown (${describe(err)}) after ${secs} s. Not retried; showing Unknown until the next fresh read.`);
      this.markUnknown(cmd);
      return;
    }
    this.opts.log.warn(`${cmd.logId}: lock request failed before anything was sent (${describe(err)}) after ${secs} s.`);
    this.finish(cmd, "communication");
  }

  // ---------------------------------------------------------------- confirmation reads

  private armRead(): void {
    if (this.readTimer) clearTimeout(this.readTimer);
    this.readTimer = null;
    if (this.stopped) return;
    let next: number | null = null;
    for (const c of this.commands.values()) {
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
    for (const c of this.commands.values()) {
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
      for (const c of [...this.commands.values()]) {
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
   */
  observe(result: ListLocksResult, generation: number, ticket: number, ownSentAt: number | null = null): void {
    for (const s of result.locks) {
      const cmd = this.commands.get(s.deviceId);
      if (ownSentAt !== null && cmd !== undefined && cmd.phase === "confirming" && cmd.replyTicket !== null
          && ticket > cmd.replyTicket && generation === cmd.generation) {
        this.check(cmd, s, ownSentAt);
      }
      const u = this.unknown.get(s.deviceId);
      if (u !== undefined && (generation !== u.generation || ticket > u.ticket)) this.clearUnknown(s.deviceId);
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
      const hand = kind === "thumbturn" || kind === "keypad" || kind === "one_touch" || kind === "auto_lock";
      const how = hand ? `reached by ${actionText(kind)}` : `last action: ${actionText(kind)}`;
      this.opts.log.info(`${cmd.logId} now LOCKED (reported after HomeKit lock request; ${how}; ${this.secs(cmd)} s).`);
      this.finish(cmd, null);
      return;
    }
    if (s.lockState === "jammed") {
      this.opts.log.warn(`${cmd.logId} reported JAMMED after a lock request (${this.secs(cmd)} s). Check the door; no retry.`);
      this.finish(cmd, null);
    }
    // The opposite state with an advanced stamp: someone or something acted. Keep reading.
  }

  private timeout(cmd: Command): void {
    if (cmd.phase !== "confirming") return;
    const seen = cmd.lastSeen;
    const last = seen === null ? "no read counted" : `last read: ${stateWord(seen.state)}, contact ${seen.advanced ? "advanced" : "not advanced"}`;
    this.opts.log.warn(`${cmd.logId} did not confirm LOCKED within ${COMMAND_TIMEOUT_MS / 1000} s (${last}). No retry; the lock may still change.`);
    this.finish(cmd, null);
  }

  // ---------------------------------------------------------------- outcomes

  /**
   * End a command. `status` non-null rejects a hold that has not answered
   * yet. `readNow` asks for an immediate read (an unknown outcome).
   */
  private finish(cmd: Command, status: CommandStatus | null, readNow = false): void {
    if (cmd.phase === "done") return;
    cmd.phase = "done";
    this.clearTimers(cmd);
    const i = this.queue.indexOf(cmd);
    if (i >= 0) this.queue.splice(i, 1);
    if (status === null) cmd.hold.resolve();
    else cmd.hold.reject(status);
    if (this.commands.get(cmd.deviceId) === cmd) {
      this.commands.delete(cmd.deviceId);
      const rec = this.opts.record(cmd.deviceId);
      if (rec !== undefined && !this.unknown.has(cmd.deviceId)) rec.command = null;
    }
    this.afterEnd(cmd.deviceId, readNow);
  }

  private markUnknown(cmd: Command): void {
    const deviceId = cmd.deviceId;
    this.unknown.set(deviceId, { generation: cmd.generation ?? -1, ticket: this.tickets });
    const rec = this.opts.record(deviceId);
    if (rec !== undefined) rec.command = { kind: "unknown", target: rec.lastKnownTarget };
    this.finish(cmd, cmd.hold.settled ? null : "communication", true);
  }

  private clearUnknown(deviceId: string): void {
    this.unknown.delete(deviceId);
    const rec = this.opts.record(deviceId);
    if (rec === undefined) return;
    rec.command = null;
    const ev = this.opts.evaluate(rec);
    const state = ev.current === null ? "NO RESPONSE" : ev.current.toUpperCase();
    this.opts.log.info(`${rec.logId} now ${state} (reported by the Schlage cloud after a lock request with unknown outcome; last action: ${actionText(rec.actionKind)}).`);
    this.opts.ended(deviceId);
    this.opts.changed();
  }

  private afterEnd(deviceId: string, readNow: boolean): void {
    this.opts.ended(deviceId);
    this.opts.changed();
    if (!this.pollingPaused) this.opts.resumePolling(readNow);
    this.pump();
  }

  // ---------------------------------------------------------------- helpers

  private newCommand(rec: LockRecord, target: TargetState): Command {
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
      deviceId: rec.deviceId, logId: rec.logId, target, requestedAt: this.now(), phase: "queued", hold,
      timers: [], generation: null, pre: null, replyAt: null, replyTicket: null, slots: [], lastSeen: null,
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
    this.opts.log.info(`${rec.logId}: HomeKit asked to unlock. Unlock is not available in this version; nothing was sent.`);
  }
}

function stateWord(state: LockSnapshot["lockState"]): string {
  switch (state) {
    case "locked": return "SECURED";
    case "unlocked": return "UNSECURED";
    case "jammed": return "JAMMED";
    default: return "UNKNOWN";
  }
}
