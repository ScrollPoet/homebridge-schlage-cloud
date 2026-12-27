/**
 * The command controller (M5a and M5b design §4–§8) against a scripted
 * helper, with fake timers, the real Discovery/FetchOrder registry and the
 * real state mapping. Synthetic data only. Every test ends by checking the
 * wire invariant (§8.6): every lock request carries `allowUnlock: false`;
 * an unlock request reaches the helper only in a test that turned unlock on,
 * and then always with `allowUnlock: true`.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMAND_TIMEOUT_MS, CommandController, CommandError, CONFIRM_SCHEDULE_MS, HOLD_MS, LATE_WATCH_MS, SETTLE_WAIT_MS,
  type CommandControllerOptions, type CommandHelper,
} from "../src/commandController.js";
import { Discovery } from "../src/discovery.js";
import { FetchOrder } from "../src/helper/fetchOrder.js";
import { DEADLINES_MS, type RpcFailure, type RpcResult } from "../src/helper/helperClient.js";
import type { ActionKind, ListLocksResult, LockSnapshot, LockState, SetLockedParams } from "../src/helper/protocol.js";
import { logId } from "../src/ids.js";
import { Redactor } from "../src/redact.js";
import { fetchStaleAfterMs, POLL_INTERVAL_S } from "../src/settings.js";
import { evaluate, type GlobalView } from "../src/stateMapping.js";
import { SYNTHETIC_DEVICE_ID } from "./support/fixtures.js";
import { RecordingLogger } from "./support/logger.js";
import { isoAt, snap } from "./support/snapshots.js";

const ID = SYNTHETIC_DEVICE_ID;
const ID2 = "00000000-0000-4000-8000-00000000b002";
const G: GlobalView = { helperReady: true, signedIn: true, fetchStaleAfterMs: 120_000, lowBatteryThreshold: 20 };

interface FakeLock { state: LockState; stamp: number; action: ActionKind }
/** What the synthetic lock does after an accepted write. */
type Effect = "confirm" | "never" | "jam" | "query" | "opposite";

type Held<M extends "set_locked" | "list_locks"> = { method: M; params: unknown; resolve: (r: RpcResult<M>) => void };

class FakeHelper extends EventEmitter implements CommandHelper {
  generation = 1;
  busy = { read: false, command: false };
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  locks = new Map<string, FakeLock>();
  seq = 0;
  /** The lock's reaction to a write, and how long after the reply it becomes visible. */
  effect: Effect = "confirm";
  effectAfterMs = 4_000;
  /** Override the set_locked reply; return "hold" to answer by hand. */
  setLocked: ((params: SetLockedParams) => RpcResult<"set_locked"> | "hold") | null = null;
  /** Override the list_locks reply; return "hold" to answer by hand. */
  list: (() => RpcResult<"list_locks"> | "hold") | null = null;
  held: Array<Held<"set_locked"> | Held<"list_locks">> = [];
  /** The writes that really went out (a request can also end as "already" or refused). */
  puts: boolean[] = [];

  isWorkerBusy(worker: "read" | "command"): boolean {
    return this.busy[worker];
  }

  snapshot(id: string, seq: number): LockSnapshot {
    const l = this.locks.get(id)!;
    return snap({
      deviceId: id, lockState: l.state, lastActionKind: l.action, fetchSeq: seq,
      lastContactAt: isoAt(l.stamp), connectivityUpdatedAt: isoAt(l.stamp),
    });
  }

  readAll(): ListLocksResult {
    const fetchSeq = ++this.seq;
    return { locks: [...this.locks.keys()].map((id) => this.snapshot(id, fetchSeq)), skipped: 0, fetchSeq, clockSkewS: null };
  }

  request(method: "set_locked", params: SetLockedParams): Promise<RpcResult<"set_locked">>;
  request(method: "list_locks", params: Record<string, never>): Promise<RpcResult<"list_locks">>;
  request(method: "set_locked" | "list_locks", params: SetLockedParams | Record<string, never>): Promise<RpcResult<"set_locked" | "list_locks">> {
    const worker = method === "set_locked" ? "command" : "read";
    if (this.busy[worker]) throw new Error("WorkerBusyError");
    this.busy[worker] = true;
    this.calls.push({ method, params: { ...params } });
    const settle = (r: RpcResult<"set_locked" | "list_locks">, resolve: (r: never) => void) => {
      this.busy[worker] = false;
      resolve(r as never);
      this.emit("settled", { method, generation: this.generation, late: false, via: "response" });
    };
    return new Promise((resolve) => {
      const reply = method === "set_locked" ? this.setLockedReply(params as SetLockedParams) : this.listReply();
      if (reply === "hold") {
        this.held.push({ method, params, resolve: (r: RpcResult<never>) => settle(r, resolve) } as Held<"set_locked">);
        return;
      }
      queueMicrotask(() => settle(reply, resolve));
    });
  }

  private setLockedReply(params: SetLockedParams): RpcResult<"set_locked"> | "hold" {
    if (this.setLocked) return this.setLocked(params);
    return this.accept(params.deviceId, params.locked, params.unlockUnresolved);
  }

  /** The default helper behaviour: a fresh pre-read, then accepted (or already, or a jam with an unlock unresolved). */
  accept(id: string, locked = true, unresolved = false): RpcResult<"set_locked"> {
    const fetchSeq = ++this.seq;
    const pre = this.snapshot(id, fetchSeq);
    const want: LockState = locked ? "locked" : "unlocked";
    const opposite: LockState = locked ? "unlocked" : "locked";
    if (locked && unresolved && pre.lockState === "jammed") {
      return { ok: true, result: { outcome: "refused", reason: "jammed", fetchSeq }, generation: this.generation };
    }
    if (pre.lockState === want && !(locked && unresolved)) return { ok: true, result: { outcome: "already", snapshot: pre, fetchSeq }, generation: this.generation };
    this.puts.push(locked);
    const l = this.locks.get(id)!;
    const effect = this.effect;
    setTimeout(() => {
      const now = Date.now();
      if (effect === "confirm") Object.assign(l, { state: want, stamp: now, action: "remote" });
      else if (effect === "jam") Object.assign(l, { state: "jammed", stamp: now, action: "remote" });
      else if (effect === "query") Object.assign(l, { stamp: now, action: "cloud_query" });
      else if (effect === "opposite") Object.assign(l, { state: opposite, stamp: now, action: "thumbturn" });
    }, this.effectAfterMs);
    return {
      ok: true,
      result: { outcome: "accepted", preConnectivityUpdatedAt: pre.connectivityUpdatedAt!, preSnapshot: pre, fetchSeq },
      generation: this.generation,
    };
  }

  private listReply(): RpcResult<"list_locks"> | "hold" {
    if (this.list) return this.list();
    return { ok: true, result: this.readAll(), generation: this.generation };
  }

  answer<M extends "set_locked" | "list_locks">(method: M, r: RpcResult<M>): void {
    const i = this.held.findIndex((h) => h.method === method);
    if (i < 0) throw new Error(`no held ${method}`);
    const [h] = this.held.splice(i, 1);
    (h!.resolve as (r: RpcResult<M>) => void)(r);
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

function failure(kind: RpcFailure["kind"], subkind: string | null, outcomeUnknown: boolean, writeAttempted?: boolean): RpcFailure {
  return { kind, subkind, httpStatus: null, excType: null, outcomeUnknown, ...(writeAttempted === undefined ? {} : { writeAttempted }) };
}

let log: RecordingLogger;
let helper: FakeHelper;
let order: FetchOrder;
let discovery: Discovery;
let ctl: CommandController;
let canCommand: boolean;
let helperPresent: boolean;
let resumed: boolean[];
let ended: string[];
let readFailures: RpcFailure[];
/** Whether the controller under test was built with unlock enabled. */
let unlockOn: boolean;

/** Add (or reset) a synthetic lock and apply a full list, as a poll would; `snapOver` patches only this lock's snapshot. */
function addLock(id: string, over: Partial<FakeLock> = {}, snapOver: Parameters<typeof snap>[0] = {}): void {
  helper.locks.set(id, { state: "unlocked", stamp: Date.now() - 60_000, action: "thumbturn", ...over });
  const fetchSeq = ++helper.seq;
  const locks = [...helper.locks.keys()].map((k) => (k === id ? ({ ...helper.snapshot(k, fetchSeq), ...snapOver } as LockSnapshot) : helper.snapshot(k, fetchSeq)));
  discovery.applyList({ locks, skipped: 0, fetchSeq, clockSkewS: null }, helper.generation);
}

/** A poll result, as the platform hands it to the controller (not an own read). */
function poll(): { result: ListLocksResult; ticket: number } {
  const ticket = ctl.readTicket();
  const result = helper.readAll();
  discovery.applyList(result, helper.generation);
  ctl.observe(result, helper.generation, ticket);
  return { result, ticket };
}

function rec(id = ID) {
  return discovery.get(id)!;
}

function ev(id = ID) {
  return evaluate(rec(id), { ...G, helperReady: helperPresent, signedIn: canCommand }, Date.now());
}

function track(p: Promise<void>): { state: () => "pending" | "ok" | string } {
  let state: "pending" | "ok" | string = "pending";
  p.then(() => (state = "ok"), (e: unknown) => (state = e instanceof CommandError ? e.status : "other"));
  return { state: () => state };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-06-01T12:00:00.000Z") });
  log = new RecordingLogger();
  helper = new FakeHelper();
  order = new FetchOrder();
  order.reset(1);
  discovery = new Discovery({ log, redactor: new Redactor(), includeHomeKitModeLocks: false, fetchOrder: () => order });
  canCommand = true;
  helperPresent = true;
  resumed = [];
  ended = [];
  readFailures = [];
  makeController();
  addLock(ID);
});

/** (Re)build the controller; M5b tests pass `unlockEnabled: true`. */
function makeController(extra: Partial<CommandControllerOptions> = {}): void {
  ctl?.stop();
  unlockOn = extra.unlockEnabled === true;
  ctl = new CommandController({
    log,
    helper: () => (helperPresent ? helper : null),
    canCommand: () => canCommand,
    record: (id) => discovery.get(id),
    evaluate: (r) => evaluate(r, { ...G, helperReady: helperPresent, signedIn: canCommand }, Date.now()),
    applySnapshot: (s, g) => void discovery.applyCommandSnapshot(s, g),
    applyRefusal: (id, reason, g, seq) => discovery.applyCommandRefusal(id, reason, g, seq),
    applyList: (r, g) => void discovery.applyList(r, g),
    onReadFailure: (e) => void readFailures.push(e),
    changed: () => undefined,
    ended: (id) => void ended.push(id),
    resumePolling: (readNow) => void resumed.push(readNow),
    ...extra,
  });
}

afterEach(() => {
  ctl.stop();
  vi.useRealTimers();
  for (const c of helper.calls.filter((x) => x.method === "set_locked")) {
    if (c.params.locked === true) {
      expect(c.params).toEqual({ deviceId: expect.any(String), locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null });
    } else {
      expect(unlockOn).toBe(true);
      expect(c.params).toEqual({ deviceId: expect.any(String), locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: expect.any(Number) });
    }
  }
  expect(log.text()).not.toContain(ID);
  expect(log.text()).not.toContain(ID2);
});

describe("constants", () => {
  it("hold 5 s, timeout 30 s, the confirmation schedule, a 10 min late-change watch", () => {
    expect(HOLD_MS).toBe(5_000);
    expect(LATE_WATCH_MS).toBe(10 * 60_000);
    expect(COMMAND_TIMEOUT_MS).toBe(30_000);
    expect(CONFIRM_SCHEDULE_MS).toEqual([3_000, 6_000, 10_000, 15_000, 22_000, 30_000]);
  });

  it("pausing polls for a whole write can never make a lock fetch-stale (design §6)", () => {
    for (let s = POLL_INTERVAL_S.min; s <= POLL_INTERVAL_S.max; s++) {
      expect(s * 1000 + DEADLINES_MS.set_locked.soft).toBeLessThanOrEqual(fetchStaleAfterMs(s));
    }
  });
});

describe("fast checks in onSet (§4.2)", () => {
  it("by default (no unlockEnabled) unlock is refused first, sends nothing, and is logged at most every 10 minutes", async () => {
    addLock(ID, { state: "locked" });
    canCommand = false; // even when nothing else would allow a command
    for (let i = 0; i < 3; i++) await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.calls).toEqual([]);
    const lines = log.at("info").filter((m) => m.includes("asked to unlock"));
    expect(lines).toEqual([`${logId(ID)}: HomeKit asked to unlock. Unlock is off in the plugin settings (Disable unlock); nothing was sent.`]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toBeInstanceOf(CommandError);
    expect(log.at("info").filter((m) => m.includes("asked to unlock"))).toHaveLength(2);
  });

  it("an invalid value is refused", async () => {
    await expect(ctl.handleSet(ID, null)).rejects.toMatchObject({ status: "invalid" });
  });

  it.each([
    ["not signed in", () => void (canCommand = false)],
    ["helper not ready", () => void (helperPresent = false)],
    ["lock disconnected", () => addLock(ID, {}, { connected: false })],
    ["fetch stale", () => void vi.setSystemTime(Date.now() + 121_000)],
  ])("unavailable (%s) is a communication failure and sends nothing", async (_label, make) => {
    make();
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" });
    expect(helper.calls).toEqual([]);
  });

  it("an unknown lock id is a communication failure", async () => {
    await expect(ctl.handleSet("not-known", "secured")).rejects.toMatchObject({ status: "communication" });
  });

  it.each([
    ["not allowlisted", { commandPolicy: "not_allowlisted" }],
    ["read-only type", { commandPolicy: "read_only" }],
    ["no command clock", { connectivityUpdatedAt: null }],
    ["stale command clock", { connectivityUpdatedAt: isoAt(Date.parse("2026-06-01T12:00:00.000Z") - 7_320_001) }],
  ])("%s is not allowed and sends nothing", async (_label, over) => {
    addLock(ID, {}, over as Parameters<typeof snap>[0]);
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.calls).toEqual([]);
  });

  it("a refusal for stale contact gives the age and the limit", async () => {
    addLock(ID, {}, { connectivityUpdatedAt: isoAt(Date.now() - 3.4 * 3_600_000), contactStaleAfterS: 7_200 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(log.at("info")).toContain(
      `${logId(ID)}: HomeKit lock request refused: the lock has not been in contact with the Schlage cloud recently ` +
        "(last contact 3.4 h ago; limit 2.0 h).",
    );
  });

  describe("a type that is not enabled", () => {
    const PLUS = { deviceType: "be499wifi", commandPolicy: "not_allowlisted" } as const;
    const REFUSED = "refused: device type be499wifi is not enabled for commands in this version. Nothing was sent.";
    const lines = () => log.at("info").filter((m) => m.includes("request refused"));

    it("names the type when a lock request is refused", async () => {
      addLock(ID, {}, PLUS);
      await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
      expect(lines()).toEqual([`${logId(ID)}: HomeKit lock request ${REFUSED}`]);
      expect(helper.calls).toEqual([]);
    });

    it("unlock off: gives the type first, then the setting, at most every 10 minutes, and sends nothing", async () => {
      addLock(ID, { state: "locked" }, PLUS);
      for (let i = 0; i < 3; i++) await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
      expect(lines()).toEqual([`${logId(ID)}: HomeKit unlock request ${REFUSED} Unlock is also off in the plugin settings.`]);
      expect(log.text()).not.toContain("asked to unlock");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
      expect(lines()).toHaveLength(2);
      expect(helper.calls).toEqual([]);
    });

    it("unlock on: gives only the type, and sends nothing", async () => {
      makeController({ unlockEnabled: true });
      addLock(ID, { state: "locked" }, PLUS);
      await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
      expect(lines()).toEqual([`${logId(ID)}: HomeKit unlock request ${REFUSED}`]);
      expect(helper.calls).toEqual([]);
    });

    it("helper unlock mismatch: gives the type first, then the mismatch, and sends nothing", async () => {
      makeController({ unlockEnabled: true, helperUnlockAgrees: () => false });
      addLock(ID, { state: "locked" }, PLUS);
      await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
      expect(lines()).toEqual([
        `${logId(ID)}: HomeKit unlock request ${REFUSED} Unlock is also refused because the Schlage helper's unlock setting did not match the plugin's.`,
      ]);
      expect(helper.calls).toEqual([]);
    });
  });

  it("a JAMMED or UNKNOWN current state does not block a lock request (E6)", async () => {
    addLock(ID, { state: "jammed" });
    expect(ev().current).toBe("jammed");
    await expect(ctl.handleSet(ID, "secured")).resolves.toBeUndefined();
    expect(helper.count("set_locked")).toBe(1);
  });
});

describe("the happy path: accepted, then confirmed by an own read (§5–§8)", () => {
  it("answers HomeKit on the reply, shows the target while confirming, and confirms on the first advanced read", async () => {
    const t = track(ctl.handleSet(ID, "secured"));
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    expect(ev()).toMatchObject({ current: "unsecured", target: "secured" }); // the request never sets current
    await settle();
    expect(t.state()).toBe("ok");
    expect(ctl.pollingPaused).toBe(true);
    expect(helper.calls.map((c) => c.method)).toEqual(["set_locked"]);
    expect(helper.calls[0]!.params).toEqual({ deviceId: ID, locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null });
    expect(log.at("info")).toContain(`${logId(ID)}: lock request accepted by the Schlage cloud after 0.0 s; confirming.`);

    await vi.advanceTimersByTimeAsync(3_000); // +3 s: the lock has not moved yet (effect at +4 s)
    expect(helper.count("list_locks")).toBe(1);
    expect(ev()).toMatchObject({ current: "unsecured", target: "secured" });
    await vi.advanceTimersByTimeAsync(3_000); // +6 s: locked with an advanced stamp
    expect(helper.count("list_locks")).toBe(2);
    expect(ev()).toMatchObject({ current: "secured", target: "secured", uncertain: null });
    expect(rec().command).toBeNull();
    expect(ctl.pollingPaused).toBe(false);
    expect(resumed).toEqual([false]); // back to the normal interval: this read was fresh
    expect(ended).toEqual([ID]);
    expect(log.at("info")).toContain(`${logId(ID)} now LOCKED (reported after HomeKit lock request; last action: remote; 6.0 s).`);
    await vi.advanceTimersByTimeAsync(60_000); // no more confirmation reads, and never a second write
    expect(helper.count("list_locks")).toBe(2);
    expect(helper.count("set_locked")).toBe(1);
  });

  it("a late confirmation at +22 s still confirms", async () => {
    helper.effectAfterMs = 20_000;
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(21_000);
    expect(ev().current).toBe("unsecured");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ev().current).toBe("secured");
    expect(helper.count("list_locks")).toBe(5);
    expect(log.at("info").some((m) => m.startsWith(`${logId(ID)} now LOCKED`))).toBe(true);
  });

  it("names a hand action that reached the target", async () => {
    helper.setLocked = (p) => {
      const r = helper.accept(p.deviceId);
      setTimeout(() => Object.assign(helper.locks.get(ID)!, { action: "thumbturn" }), 4_001);
      return r;
    };
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(log.at("info")).toContain(`${logId(ID)} now LOCKED (reported after HomeKit lock request; reached by thumbturn; 6.0 s).`);
  });

  it("joins a second request for the same target: one write", async () => {
    const a = ctl.handleSet(ID, "secured");
    const b = ctl.handleSet(ID, "secured");
    expect(b).toBe(a);
    await settle();
    const c = track(ctl.handleSet(ID, "secured")); // while confirming
    await settle();
    expect(c.state()).toBe("ok");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(helper.count("set_locked")).toBe(1);
  });
});

describe("outcomes without confirmation (§8)", () => {
  it("never confirmed: times out after the +30 s read, resets the target, never retries", async () => {
    helper.effect = "never";
    const t = track(ctl.handleSet(ID, "secured"));
    await settle();
    expect(t.state()).toBe("ok");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.count("list_locks")).toBe(6);
    expect(rec().command).toBeNull();
    expect(ev()).toMatchObject({ current: "unsecured", target: "unsecured" });
    expect(log.at("warn")).toContain(`${logId(ID)} did not confirm LOCKED within 30 s (last read: UNSECURED, contact not advanced; last action: thumbturn). No retry; the lock may still lock later.`);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(helper.count("set_locked")).toBe(1);
    expect(helper.count("list_locks")).toBe(6);
  });

  it("a cloud query advances the stamp without the state: the state half rejects it (O1)", async () => {
    helper.effect = "query";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.at("warn")).toContain(`${logId(ID)} did not confirm LOCKED within 30 s (last read: UNSECURED, contact advanced; last action: thumbturn). No retry; the lock may still lock later.`);
    expect(rec().actionKind).toBe("thumbturn"); // E7: the query did not overwrite the last real action
  });

  it("the opposite state with an advanced stamp keeps reading until the timeout", async () => {
    helper.effect = "opposite";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(rec().command).not.toBeNull();
    await vi.advanceTimersByTimeAsync(24_000);
    expect(helper.count("list_locks")).toBe(6);
    expect(log.at("warn").some((m) => m.includes("did not confirm LOCKED within 30 s (last read: UNSECURED, contact advanced; last action: thumbturn)"))).toBe(true);
    expect(helper.count("set_locked")).toBe(1);
  });

  it("jammed with an advanced stamp ends at once as JAMMED, target back to the last known", async () => {
    helper.effect = "jam";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(rec().command).toBeNull();
    expect(ev()).toMatchObject({ current: "jammed", target: "unsecured" });
    expect(log.at("warn")).toContain(`${logId(ID)} reported JAMMED after a lock request (6.0 s). Check the door; no retry.`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.count("list_locks")).toBe(2);
    expect(helper.count("set_locked")).toBe(1);
  });

  it("already locked on the fresh read: no write, no confirmation reads", async () => {
    helper.locks.get(ID)!.state = "locked"; // changed since Node's last read
    const t = track(ctl.handleSet(ID, "secured"));
    await settle();
    expect(t.state()).toBe("ok");
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    expect(log.at("info")).toContain(`${logId(ID)} already LOCKED (fresh read; no lock request sent).`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.count("list_locks")).toBe(0);
  });

  it("refused by the fresh check: NOT_ALLOWED, target reset", async () => {
    helper.setLocked = () => ({ ok: true, result: { outcome: "refused", reason: "contact_stale", fetchSeq: ++helper.seq }, generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(rec().command).toBeNull();
    expect(ev().target).toBe("unsecured");
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request refused by the fresh check (contact stale); 0.0 s. Nothing was sent.`);
    expect(ended).toEqual([ID]);
  });

  it("an error before the write: COMMUNICATION, target reset, no unknown state", async () => {
    helper.setLocked = () => ({ ok: false, error: failure("session_expired", null, false, false), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" });
    expect(rec().command).toBeNull();
    expect(ev()).toMatchObject({ current: "unsecured", target: "unsecured", uncertain: null });
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request failed before anything was sent (session_expired) after 0.0 s.`);
  });

  it("a write that may have landed: UNKNOWN until a read sent afterwards; an older read does not clear it", async () => {
    const before = ctl.readTicket(); // a poll sent before the outcome
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" });
    expect(ev()).toMatchObject({ current: "unknown", target: "unsecured", uncertain: "command_outcome_unknown" });
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request outcome unknown (cloud) after 0.0 s. Not retried; showing Unknown until the next fresh read.`);
    expect(resumed).toEqual([true]); // a read is kicked at once
    expect(ctl.pollingPaused).toBe(false);

    const old = helper.readAll();
    discovery.applyList(old, 1);
    ctl.observe(old, 1, before);
    expect(ev().current).toBe("unknown");

    helper.locks.get(ID)!.state = "locked";
    helper.locks.get(ID)!.stamp = Date.now();
    helper.locks.get(ID)!.action = "remote";
    poll();
    expect(ev()).toMatchObject({ current: "secured", target: "secured", uncertain: null });
    // The clearing read also reached the target by a remote action: the late-change note (F9), info for lock.
    expect(log.at("info")).toContain(`${logId(ID)} now SECURED (reported by the Schlage cloud after a lock request with unknown outcome; last action: remote). This may be that request arriving late.`);
    expect(helper.count("set_locked")).toBe(1);
  });

  it("a helper exit mid-write is unknown; the first read from the new process clears it", async () => {
    helper.setLocked = () => "hold";
    const t = track(ctl.handleSet(ID, "secured"));
    await settle();
    helper.answer("set_locked", { ok: false, error: failure("local", "helper_exited", true), generation: 1 });
    await settle();
    expect(t.state()).toBe("communication");
    expect(ev().current).toBe("unknown");
    helper.generation = 2;
    order.reset(2);
    helper.seq = 0;
    const r = helper.readAll();
    discovery.applyList(r, 2);
    ctl.observe(r, 2, 0); // ticket 0: the generation alone proves it is newer
    expect(ev().current).toBe("unsecured");
    expect(rec().command).toBeNull();
  });

  it("a reply after the 5 s hold: HomeKit was answered OK; a later refusal only resets the target", async () => {
    helper.setLocked = () => "hold";
    const t = track(ctl.handleSet(ID, "secured"));
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
    expect(t.state()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state()).toBe("ok");
    expect(ev().target).toBe("secured");
    helper.answer("set_locked", { ok: true, result: { outcome: "refused", reason: "disconnected", fetchSeq: ++helper.seq }, generation: 1 });
    await settle();
    expect(t.state()).toBe("ok");
    expect(rec().command).toBeNull();
    expect(ev().unavailable).toBe("disconnected"); // what the fresh check found
    expect(log.at("warn").some((m) => m.includes("refused by the fresh check (disconnected)"))).toBe(true);
  });

  it("an unknown outcome after the hold leaves HomeKit's answer alone and shows UNKNOWN", async () => {
    helper.setLocked = () => "hold";
    const t = track(ctl.handleSet(ID, "secured"));
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    helper.answer("set_locked", { ok: false, error: failure("local", "timeout", true), generation: 1 });
    await settle();
    expect(t.state()).toBe("ok");
    expect(ev().current).toBe("unknown");
  });

  it("a new lock request during an unknown outcome is a fresh user action (E6); UNKNOWN stays until its fresh pre-read (F9a)", async () => {
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toBeInstanceOf(CommandError);
    helper.setLocked = null;
    void ctl.handleSet(ID, "secured");
    // M5a cleared the unknown here and showed a stale snapshot; now it stays until a fresh read.
    expect(rec().command).toEqual({ kind: "unknown", target: "secured" });
    expect(ev()).toMatchObject({ current: "unknown", target: "secured" });
    await settle(); // the accepted reply carries the helper's fresh pre-write read
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    expect(ev()).toMatchObject({ current: "unsecured", target: "secured" });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ev().current).toBe("secured");
    expect(helper.count("set_locked")).toBe(2);
  });
});

describe("queueing and the command worker guard (§4.3)", () => {
  it("one command worker: a second lock waits until the first write really settled", async () => {
    addLock(ID2);
    helper.setLocked = () => "hold";
    void ctl.handleSet(ID, "secured");
    void ctl.handleSet(ID2, "secured");
    await settle();
    expect(helper.calls.map((c) => (c.params as { deviceId: string }).deviceId)).toEqual([ID]);
    // A soft timeout answers the caller, but the worker stays busy until the real reply.
    helper.held[0]!.resolve({ ok: false, error: failure("local", "timeout", true), generation: 1 } as never);
    helper.busy.command = true; // HelperClient keeps the worker busy after a soft timeout
    await settle();
    expect(helper.count("set_locked")).toBe(1);
    helper.setLocked = null;
    helper.busy.command = false;
    helper.emit("settled", { method: "set_locked" });
    ctl.pump(); // what the platform does on 'settled'
    await settle();
    expect(helper.calls.map((c) => (c.params as { deviceId: string }).deviceId)).toEqual([ID, ID2]);
  });

  it("a command not sent within 30 s of the tap is dropped (E4), and nothing is sent later", async () => {
    canCommand = true;
    helper.busy.command = true; // a straggler holds the worker
    const t = track(ctl.handleSet(ID, "secured"));
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(t.state()).toBe("ok");
    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS - HOLD_MS);
    expect(rec().command).toBeNull();
    expect(ev().target).toBe("unsecured");
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request not sent within 30 s (the Schlage helper was busy or not ready); dropped. Nothing was sent.`);
    helper.busy.command = false;
    ctl.pump();
    await settle();
    expect(helper.count("set_locked")).toBe(0);
  });

  it("a queued command waits while signed out and goes out once signed in again", async () => {
    helper.busy.command = true;
    void ctl.handleSet(ID, "secured");
    canCommand = false;
    helper.busy.command = false;
    ctl.pump();
    await settle();
    expect(helper.count("set_locked")).toBe(0);
    canCommand = true;
    ctl.pump();
    await settle();
    expect(helper.count("set_locked")).toBe(1);
  });

  it("polling is not paused while a command only waits in the queue", async () => {
    helper.busy.command = true;
    void ctl.handleSet(ID, "secured");
    expect(ctl.pollingPaused).toBe(false);
  });
});

describe("which reads count (E3)", () => {
  it("a poll result never confirms, even when it shows the target with an advanced stamp", async () => {
    helper.effectAfterMs = 1_000;
    void ctl.handleSet(ID, "secured");
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    poll(); // a poll that was in flight when the command started
    expect(ev().current).toBe("secured"); // shown: it is real state
    expect(rec().command).toEqual({ kind: "active", target: "secured" }); // not confirmed by it
    expect(log.at("info").some((m) => m.includes("now LOCKED"))).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000); // the +3 s own read confirms
    expect(rec().command).toBeNull();
    expect(log.at("info").some((m) => m.includes("now LOCKED (reported after HomeKit lock request"))).toBe(true);
  });

  it("an own read from another helper process does not confirm", async () => {
    void ctl.handleSet(ID, "secured");
    await settle();
    helper.generation = 2;
    order.reset(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.at("warn").some((m) => m.includes("did not confirm LOCKED within 30 s (no read counted)"))).toBe(true);
  });

  it("a slot is skipped while the read worker is busy", async () => {
    void ctl.handleSet(ID, "secured");
    await settle();
    helper.busy.read = true; // an older poll still running
    await vi.advanceTimersByTimeAsync(3_000);
    expect(helper.count("list_locks")).toBe(0);
    helper.busy.read = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(helper.count("list_locks")).toBe(1);
    expect(rec().command).toBeNull(); // confirmed at +6 s
  });

  it("the +30 s read still counts while it runs, up to +35 s", async () => {
    helper.effectAfterMs = 29_000;
    void ctl.handleSet(ID, "secured");
    await settle();
    let n = 0;
    helper.list = () => (++n === 6 ? "hold" : { ok: true, result: helper.readAll(), generation: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rec().command).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    helper.answer("list_locks", { ok: true, result: helper.readAll(), generation: 1 });
    await settle();
    expect(rec().command).toBeNull();
    expect(log.at("info").some((m) => m.startsWith(`${logId(ID)} now LOCKED`))).toBe(true);
  });

  it("a +30 s read that hangs past +35 s cannot keep the command open", async () => {
    helper.effect = "never";
    void ctl.handleSet(ID, "secured");
    await settle();
    let n = 0;
    helper.list = () => (++n === 6 ? "hold" : { ok: true, result: helper.readAll(), generation: 1 });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(rec().command).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(rec().command).toBeNull();
    expect(log.at("warn").some((m) => m.includes("did not confirm LOCKED within 30 s"))).toBe(true);
  });

  it("a failed confirmation read goes to auth and the schedule continues", async () => {
    void ctl.handleSet(ID, "secured");
    await settle();
    let n = 0;
    helper.list = () => (++n === 1 ? { ok: false, error: failure("session_expired", null, false), generation: 1 } : { ok: true, result: helper.readAll(), generation: 1 });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(readFailures).toEqual([expect.objectContaining({ kind: "session_expired" })]);
    expect(rec().command).toBeNull();
  });

  it("one read serves every confirming lock", async () => {
    addLock(ID2);
    void ctl.handleSet(ID, "secured");
    await settle();
    void ctl.handleSet(ID2, "secured");
    await settle();
    expect(helper.count("set_locked")).toBe(2);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(rec(ID).command).toBeNull();
    expect(rec(ID2).command).toBeNull();
    expect(helper.count("list_locks")).toBe(2); // the +3/+6 slots of both, shared
  });
});

describe("shutdown", () => {
  it("stop cancels reads and timers; nothing more is sent", async () => {
    helper.effect = "never";
    void ctl.handleSet(ID, "secured");
    await settle();
    ctl.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.count("list_locks")).toBe(0);
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" }); // nothing new after stop
    expect(helper.count("set_locked")).toBe(1);
  });
});

// ======================================================================== M5b

/** Turn unlock on and start from a locked lock. */
function unlockSetup(extra: Partial<CommandControllerOptions> = {}): void {
  makeController({ unlockEnabled: true, ...extra });
  addLock(ID, { state: "locked" });
}

/** The `locked` value of every set_locked sent so far, in order. */
function writes(): boolean[] {
  return helper.calls.filter((c) => c.method === "set_locked").map((c) => c.params.locked as boolean);
}

/** The first set_locked is held (answered by hand); later ones use the default helper. */
function holdFirstWrite(): void {
  let n = 0;
  helper.setLocked = (p) => (++n === 1 ? "hold" : helper.accept(p.deviceId, p.locked, p.unlockUnresolved));
}

describe("M5b: the opt-in at layer 1 and 2", () => {
  it("unlockEnabled sends one unlock with allowUnlock true and confirms it by an own read (O1)", async () => {
    unlockSetup();
    const t = track(ctl.handleSet(ID, "unsecured"));
    expect(rec().command).toEqual({ kind: "active", target: "unsecured" });
    expect(ev()).toMatchObject({ current: "secured", target: "unsecured" }); // the request never sets current
    await settle();
    expect(t.state()).toBe("ok");
    expect(helper.calls[0]!.params).toEqual({ deviceId: ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: expect.any(Number) });
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to unlock.`);
    expect(log.at("info")).toContain(`${logId(ID)}: unlock request accepted by the Schlage cloud after 0.0 s; confirming.`);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ev().current).toBe("secured");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ev()).toMatchObject({ current: "unsecured", target: "unsecured" });
    expect(log.at("info")).toContain(`${logId(ID)} now UNLOCKED (reported after HomeKit unlock request; last action: remote; 6.0 s).`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
  });

  it("a lock request still carries allowUnlock false when unlock is on", async () => {
    makeController({ unlockEnabled: true });
    void ctl.handleSet(ID, "secured");
    await settle();
    expect(helper.calls[0]!.params).toEqual({ deviceId: ID, locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null });
  });

  it("a helper whose unlock setting disagreed (F1): unlock refused first, with its own line", async () => {
    unlockSetup({ helperUnlockAgrees: () => false });
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.calls).toEqual([]);
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to unlock. Unlock is refused because the Schlage helper's unlock setting did not match the plugin's; nothing was sent.`);
    await expect(ctl.handleSet(ID, "secured")).resolves.toBeUndefined(); // locking is unaffected
  });

  it("unlockEnabled must be the boolean true", async () => {
    makeController({ unlockEnabled: "true" as unknown as boolean });
    unlockOn = false; // the invariant: nothing may reach the helper
    addLock(ID, { state: "locked" });
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.calls).toEqual([]);
  });

  it.each([
    ["not signed in", () => void (canCommand = false), "communication"],
    ["not allowlisted", () => addLock(ID, { state: "locked" }, { commandPolicy: "not_allowlisted" }), "not_allowed"],
    ["stale command clock", () => addLock(ID, { state: "locked", stamp: Date.now() - 7_320_001 }), "not_allowed"],
  ])("an opted-in unlock still needs the other fast checks (%s)", async (_label, make, status) => {
    unlockSetup();
    make();
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status });
    expect(helper.calls).toEqual([]);
    expect(log.at("info").some((m) => m.includes("HomeKit unlock request refused"))).toBe(true);
  });

  it.each([["jammed"], ["unknown"]] as const)("a %s current state does not block an unlock (F7)", async (state) => {
    unlockSetup();
    addLock(ID, { state });
    await expect(ctl.handleSet(ID, "unsecured")).resolves.toBeUndefined();
    expect(writes()).toEqual([false]);
  });
});

describe("M5b: the queue table (§5.3)", () => {
  it("lock confirming + unlock → RESOURCE_BUSY, nothing sent", async () => {
    unlockSetup();
    addLock(ID, { state: "unlocked" });
    void ctl.handleSet(ID, "secured");
    await settle();
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "busy" });
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to unlock while a lock request is in progress; refused (an unlock is never queued). Nothing was sent.`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([true]);
    expect(ev().current).toBe("secured");
  });

  it("lock queued (worker busy) + unlock → RESOURCE_BUSY; the lock goes out later alone", async () => {
    unlockSetup();
    addLock(ID, { state: "unlocked" });
    helper.busy.command = true;
    void ctl.handleSet(ID, "secured");
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "busy" });
    helper.busy.command = false;
    ctl.pump();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([true]);
  });

  it("unlock queued (not sent) + lock → the unlock is cancelled (F5) and only the lock is sent", async () => {
    unlockSetup();
    helper.busy.command = true;
    const u = track(ctl.handleSet(ID, "unsecured"));
    const l = track(ctl.handleSet(ID, "secured"));
    await settle();
    expect(u.state()).toBe("busy");
    expect(log.at("info")).toContain(`${logId(ID)}: unlock request cancelled before sending: a lock request replaced it. Nothing was sent.`);
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    helper.busy.command = false;
    ctl.pump();
    await settle();
    expect(l.state()).toBe("ok");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([true]); // already locked: "already", no unlock ever
  });

  it("unlock confirming + lock → pending lock (E5): sent only after the unlock finished, as its own request", async () => {
    unlockSetup();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    const l = track(ctl.handleSet(ID, "secured"));
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to lock while an unlock request is in progress; the lock request will be sent when the unlock has finished.`);
    await vi.advanceTimersByTimeAsync(4_999); // +5.999 s: the unlock has not confirmed yet
    expect(writes()).toEqual([false]);
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    expect(rec().command).toEqual({ kind: "active", target: "secured" }); // the newest request's target
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    expect(l.state()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(l.state()).toBe("ok"); // HomeKit answered 5 s after its tap (+6 s); the unlock confirmed at +6 s
    const confirmedAt = log.entries.findIndex((x) => x.message.includes("now UNLOCKED"));
    expect(confirmedAt).toBeGreaterThanOrEqual(0);
    await settle();
    expect(writes()).toEqual([false, true]);
    const promotedAt = log.entries.findIndex((x) => x.message.includes("sending the queued lock request"));
    expect(promotedAt).toBeGreaterThan(confirmedAt);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    expect(rec().command).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false, true]);
  });

  it("unlock writing + lock → pending lock too", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    void ctl.handleSet(ID, "secured");
    helper.answer("set_locked", helper.accept(ID, false));
    await vi.advanceTimersByTimeAsync(6_000);
    await settle();
    expect(writes()).toEqual([false, true]);
  });

  it("unlock in progress + unlock → join: one write", async () => {
    unlockSetup();
    const a = ctl.handleSet(ID, "unsecured");
    expect(ctl.handleSet(ID, "unsecured")).toBe(a); // queued
    await settle();
    const c = track(ctl.handleSet(ID, "unsecured")); // confirming
    await settle();
    expect(c.state()).toBe("ok");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
  });

  it("unlock + pending lock + lock → join the pending lock", async () => {
    unlockSetup();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    const a = ctl.handleSet(ID, "secured");
    expect(ctl.handleSet(ID, "secured")).toBe(a);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false, true]);
  });

  it("unlock + pending lock + unlock → RESOURCE_BUSY; the pending lock stays", async () => {
    unlockSetup();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    void ctl.handleSet(ID, "secured");
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "busy" });
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to unlock while a lock request is waiting; refused (an unlock is never queued). Nothing was sent.`);
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false, true]);
    expect(ev().current).toBe("secured");
  });

  it("unknown outcome + unlock → RESOURCE_BUSY until a fresh read clears it (F6)", async () => {
    unlockSetup();
    addLock(ID, { state: "unlocked" });
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" });
    helper.setLocked = null;
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "busy" });
    expect(log.at("info")).toContain(`${logId(ID)}: HomeKit asked to unlock while the last request's outcome is unknown (until the next fresh read); refused (an unlock is never queued). Nothing was sent.`);
    Object.assign(helper.locks.get(ID)!, { state: "locked", stamp: Date.now(), action: "remote" });
    poll();
    expect(ev().current).toBe("secured");
    await expect(ctl.handleSet(ID, "unsecured")).resolves.toBeUndefined();
    expect(writes()).toEqual([true, false]);
  });

  it("unknown outcome + lock → a new command (E6)", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    helper.answer("set_locked", { ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await settle();
    expect(ev().current).toBe("unknown");
    await expect(ctl.handleSet(ID, "secured")).resolves.toBeUndefined();
    expect(writes()).toEqual([false, true]);
  });
});

describe("M5b: send windows (§5.4)", () => {
  it("an unlock still queued at the end of the 5 s hold is dropped with RESOURCE_BUSY and never sent later (F3)", async () => {
    unlockSetup();
    helper.busy.command = true; // another lock's straggling write holds the worker
    const t = track(ctl.handleSet(ID, "unsecured"));
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
    expect(t.state()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state()).toBe("busy");
    expect(rec().command).toBeNull();
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    expect(log.at("warn")).toContain(`${logId(ID)}: unlock request not sent within 5 s (the Schlage helper was busy or not ready); dropped, because an unlock is never sent after HomeKit has its answer. Nothing was sent.`);
    helper.busy.command = false;
    helper.emit("settled", { method: "set_locked" });
    ctl.pump();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(writes()).toEqual([]);
  });

  it("an unlock sent before 5 s but answered later: HomeKit gets OK at 5 s; nothing is sent twice", async () => {
    unlockSetup();
    holdFirstWrite();
    const t = track(ctl.handleSet(ID, "unsecured"));
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(t.state()).toBe("ok");
    helper.answer("set_locked", helper.accept(ID, false));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
    expect(ev().current).toBe("unsecured");
  });

  it("an unlock waiting while signed out is dropped at 5 s, not sent at sign-in", async () => {
    unlockSetup();
    helper.busy.command = true;
    void ctl.handleSet(ID, "unsecured");
    canCommand = false;
    helper.busy.command = false;
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    canCommand = true;
    ctl.pump();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([]);
  });

  it("a pending lock's 30 s window starts when the unlock finishes (F4), not at the tap", async () => {
    unlockSetup();
    helper.effect = "never";
    void ctl.handleSet(ID, "unsecured");
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    void ctl.handleSet(ID, "secured"); // tapped at +2 s; E4 would drop it at +32 s
    await vi.advanceTimersByTimeAsync(28_000); // +30 s: the unlock times out
    expect(log.at("warn").some((m) => m.includes("did not confirm UNLOCKED within 30 s"))).toBe(true);
    await settle();
    expect(writes()).toEqual([false, true]);
  });

  it("a pending lock behind an unlock write that never settles is dropped after the bounded wait plus 30 s, with a check-the-door warning", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    void ctl.handleSet(ID, "secured");
    // A soft timeout: unknown outcome, the worker stays busy until the real reply.
    helper.held[0]!.resolve({ ok: false, error: failure("local", "timeout", true), generation: 1 } as never);
    helper.busy.command = true;
    await settle();
    expect(log.at("info")).toContain(`${logId(ID)}: the earlier unlock request is still running; the lock request will be sent when it ends.`);
    await vi.advanceTimersByTimeAsync(SETTLE_WAIT_MS + COMMAND_TIMEOUT_MS - 1);
    expect(rec().command).toEqual({ kind: "unknown", target: "secured" });
    await vi.advanceTimersByTimeAsync(1);
    expect(log.at("warn")).toContain(`${logId(ID)}: queued lock request not sent within 30 s after the unlock finished (the Schlage helper was busy or not ready); dropped. The door may be unlocked. Check it.`);
    helper.busy.command = false;
    ctl.pump();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
  });
});

describe("M5b: the pending lock runs after every unlock outcome (E5, F8)", () => {
  type Answer = (now: number) => RpcResult<"set_locked"> | "effect";
  const cases: Array<[string, Effect, Answer, string]> = [
    ["confirmed", "confirm", () => "effect", "now UNLOCKED"],
    ["jammed", "jam", () => "effect", "reported JAMMED after an unlock request"],
    ["timed out", "never", () => "effect", "did not confirm UNLOCKED within 30 s"],
    ["refused", "confirm", () => ({ ok: true, result: { outcome: "refused", reason: "disconnected", fetchSeq: ++helper.seq }, generation: 1 }), "unlock request refused by the fresh check (disconnected)"],
    ["already", "confirm", () => {
      helper.locks.get(ID)!.state = "unlocked";
      const fetchSeq = ++helper.seq;
      return { ok: true, result: { outcome: "already", snapshot: helper.snapshot(ID, fetchSeq), fetchSeq }, generation: 1 };
    }, "already UNLOCKED (fresh read; no unlock request sent)"],
    ["failed before the write", "confirm", () => ({ ok: false, error: failure("session_expired", null, false, false), generation: 1 }), "unlock request failed before anything was sent"],
    ["unknown", "confirm", () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 }), "unlock request outcome unknown (cloud)"],
  ];

  it.each(cases)("%s", async (_label, effect, answer, line) => {
    unlockSetup();
    holdFirstWrite();
    helper.effect = effect;
    void ctl.handleSet(ID, "unsecured");
    await settle();
    const l = track(ctl.handleSet(ID, "secured"));
    const a = answer(Date.now());
    helper.answer("set_locked", a === "effect" ? helper.accept(ID, false) : a);
    helper.effect = "confirm";
    await vi.advanceTimersByTimeAsync(36_000);
    expect(log.text()).toContain(line);
    const outcomeAt = log.entries.findIndex((x) => x.message.includes(line));
    const promotedAt = log.entries.findIndex((x) => x.message.includes("sending the queued lock request"));
    expect(promotedAt).toBeGreaterThan(outcomeAt);
    expect(writes()).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(l.state()).toBe("ok");
    expect(rec().command).toBeNull();
    expect(ev().current).toBe("secured");
    expect(writes()).toEqual([false, true]);
  });

  it("unknown with the worker still busy: the pending lock waits until the write really settled", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured");
    await settle();
    void ctl.handleSet(ID, "secured");
    helper.held[0]!.resolve({ ok: false, error: failure("local", "timeout", true), generation: 1 } as never);
    helper.busy.command = true;
    await settle();
    expect(writes()).toEqual([false]);
    expect(ev()).toMatchObject({ current: "unknown", target: "secured" }); // F9a, pending lock's target
    await vi.advanceTimersByTimeAsync(10_000);
    expect(writes()).toEqual([false]);
    helper.busy.command = false;
    helper.emit("settled", { method: "set_locked" });
    ctl.pump();
    await settle();
    expect(writes()).toEqual([false, true]);
  });
});

describe("M5b: unlock outcomes (§8)", () => {
  it("jammed after an unlock: JAMMED, target back, no retry", async () => {
    unlockSetup();
    helper.effect = "jam";
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ev()).toMatchObject({ current: "jammed", target: "secured" });
    expect(log.at("warn")).toContain(`${logId(ID)} reported JAMMED after an unlock request (6.0 s). Check the door; no retry.`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
  });

  it("the opposite state (relocked by hand) keeps reading, then times out naming the last action", async () => {
    unlockSetup();
    helper.effect = "opposite";
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.at("warn")).toContain(`${logId(ID)} did not confirm UNLOCKED within 30 s (last read: SECURED, contact advanced; last action: thumbturn). No retry; the lock may still unlock later.`);
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    expect(writes()).toEqual([false]);
  });

  it("unknown after an unlock: UNKNOWN, says the door may be unlocked, kicks a read, never retries", async () => {
    unlockSetup();
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "communication" });
    expect(ev()).toMatchObject({ current: "unknown", target: "secured" });
    expect(log.at("warn")).toContain(`${logId(ID)}: unlock request outcome unknown (cloud) after 0.0 s. Not retried; the door may be unlocked. Showing Unknown until the next fresh read.`);
    expect(resumed).toEqual([true]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes()).toEqual([false]);
  });

  it("already unlocked on the fresh read: no write, no confirmation reads", async () => {
    unlockSetup();
    helper.locks.get(ID)!.state = "unlocked";
    await expect(ctl.handleSet(ID, "unsecured")).resolves.toBeUndefined();
    expect(log.at("info")).toContain(`${logId(ID)} already UNLOCKED (fresh read; no unlock request sent).`);
    expect(ev().current).toBe("unsecured");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.count("list_locks")).toBe(0);
  });

  it("refused by the helper's fresh check: NOT_ALLOWED, nothing sent", async () => {
    unlockSetup();
    helper.setLocked = () => ({ ok: true, result: { outcome: "refused", reason: "unlock_not_allowed", fetchSeq: ++helper.seq }, generation: 1 });
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(log.at("warn")).toContain(`${logId(ID)}: unlock request refused by the fresh check (unlock not allowed); 0.0 s. Nothing was sent.`);
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
  });
});

describe("M5b: an unknown outcome survives a new command until a counted read (F9a)", () => {
  it("unknown unlock + pending lock: UNKNOWN with the lock's target, until the lock's own fresh pre-read", async () => {
    unlockSetup();
    let n = 0;
    helper.setLocked = (p) => (++n <= 2 ? "hold" : helper.accept(p.deviceId, p.locked));
    void ctl.handleSet(ID, "unsecured");
    await settle();
    void ctl.handleSet(ID, "secured");
    helper.answer("set_locked", { ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await settle();
    // M5a would have shown the stale snapshot (SECURED) here, with the door possibly open.
    expect(ev()).toMatchObject({ current: "unknown", target: "secured", uncertain: "command_outcome_unknown" });
    expect(writes()).toEqual([false, true]); // the lock is being written; its reply not yet in
    // The unlock did land: the lock's fresh pre-write read sees it.
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    helper.answer("set_locked", helper.accept(ID, true));
    await settle();
    expect(ev()).toMatchObject({ current: "unsecured", target: "secured", uncertain: null });
    expect(log.at("info").some((m) => m.startsWith(`${logId(ID)} now UNSECURED (reported by the Schlage cloud after an unlock request with unknown outcome`))).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ev().current).toBe("secured");
  });

  it("a poll sent before the outcome never clears it, even with a command running", async () => {
    unlockSetup();
    addLock(ID, { state: "unlocked" });
    const before = ctl.readTicket();
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toBeInstanceOf(CommandError);
    helper.setLocked = () => "hold";
    void ctl.handleSet(ID, "secured");
    await settle();
    const old = helper.readAll();
    discovery.applyList(old, 1);
    ctl.observe(old, 1, before);
    expect(ev().current).toBe("unknown");
    expect(ctl.owns(ID)).toBe(true);
  });
});

describe("M5b: the late-change watch (F9)", () => {
  /** An unlock that times out (the lock never moves). */
  async function unconfirmedUnlock(): Promise<void> {
    unlockSetup();
    helper.effect = "never";
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.at("warn").some((m) => m.includes("did not confirm UNLOCKED"))).toBe(true);
  }

  it("a remote unlock within 10 min after an unconfirmed unlock is a warning, logged once and marked logged", async () => {
    await unconfirmedUnlock();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    ended = [];
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.at("warn")).toContain(`${logId(ID)} now UNSECURED (reported by the Schlage cloud; last action: remote), 3.0 min after a HomeKit unlock request that did not confirm. This may be that request arriving late.`);
    expect(ended).toEqual([ID]);
    Object.assign(helper.locks.get(ID)!, { state: "locked", stamp: Date.now(), action: "remote" });
    poll();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.at("warn").filter((m) => m.includes("arriving late"))).toHaveLength(1);
  });

  it("an unknown change (missed event) counts too", async () => {
    await unconfirmedUnlock();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "unknown" });
    poll();
    expect(log.at("warn").some((m) => m.includes("arriving late"))).toBe(true);
  });

  it("a hand action is not reported, and it ends the watch", async () => {
    await unconfirmedUnlock();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "thumbturn" });
    poll();
    Object.assign(helper.locks.get(ID)!, { state: "locked", stamp: Date.now(), action: "auto_lock" });
    poll();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.text()).not.toContain("arriving late");
  });

  it("nothing is reported after 10 minutes", async () => {
    await unconfirmedUnlock();
    await vi.advanceTimersByTimeAsync(LATE_WATCH_MS + 1);
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.text()).not.toContain("arriving late");
  });

  it("a stamp that did not advance, or the same state as before, is not a late change", async () => {
    await unconfirmedUnlock();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", action: "remote" }); // stamp unchanged
    poll();
    expect(log.text()).not.toContain("arriving late");
  });

  it("for a lock request it is an info line", async () => {
    helper.effect = "never";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(30_000);
    Object.assign(helper.locks.get(ID)!, { state: "locked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.at("info").some((m) => m.includes("0.0 min after a HomeKit lock request that did not confirm. This may be that request arriving late."))).toBe(true);
    expect(log.at("warn").some((m) => m.includes("arriving late"))).toBe(false);
  });

  it("an unknown unlock cleared by a poll that shows a remote unlock: one warning on the clearing line", async () => {
    unlockSetup();
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "unsecured")).rejects.toBeInstanceOf(CommandError);
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.at("warn")).toContain(`${logId(ID)} now UNSECURED (reported by the Schlage cloud after an unlock request with unknown outcome; last action: remote). This may be that request arriving late.`);
    expect(log.text().match(/arriving late/g)).toHaveLength(1);
  });

  it("own confirmation reads of a later command never report, and a later confirmed unlock ends the watch", async () => {
    await unconfirmedUnlock();
    helper.effect = "confirm";
    void ctl.handleSet(ID, "unsecured"); // the user taps again: a new request, confirmed by own reads
    await vi.advanceTimersByTimeAsync(6_000);
    expect(log.at("info").some((m) => m.includes("now UNLOCKED (reported after HomeKit unlock request"))).toBe(true);
    Object.assign(helper.locks.get(ID)!, { state: "locked", stamp: Date.now(), action: "remote" });
    poll();
    Object.assign(helper.locks.get(ID)!, { state: "unlocked", stamp: Date.now(), action: "remote" });
    poll();
    expect(log.text()).not.toContain("arriving late");
    expect(writes()).toEqual([false, false]);
  });
});

// ==================================================== GHSA-7gfh-3rwf-7hff

const RESULT_TIMEOUT = (): RpcResult<"set_locked"> => ({ ok: false, error: failure("local", "timeout", true), generation: 1 });

/** Move the synthetic lock, as the cloud would report it now. */
function moveLock(over: Partial<FakeLock>, id = ID): void {
  Object.assign(helper.locks.get(id)!, { stamp: Date.now(), action: "remote", ...over });
}

/** Unlock is sent and accepted, but nothing happens at the lock for 30 s. */
async function timedOutUnlock(): Promise<void> {
  unlockSetup();
  helper.effect = "never";
  void ctl.handleSet(ID, "unsecured");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(log.text()).toContain("did not confirm UNLOCKED within 30 s");
  helper.effect = "confirm";
}

/** Unlock is sent and hits the soft timeout; the helper is still running the write. */
async function stalledUnlock(during: () => void = () => undefined): Promise<void> {
  unlockSetup();
  holdFirstWrite();
  void ctl.handleSet(ID, "unsecured");
  await settle();
  during();
  helper.held[0]!.resolve(RESULT_TIMEOUT() as never);
  helper.busy.command = true; // HelperClient keeps the worker busy after a soft timeout
  await settle();
  expect(log.text()).toContain("unlock request outcome unknown (local/timeout)");
}

/** The stalled write really ends: what the platform does on 'settled'. */
async function settleWrite(): Promise<void> {
  helper.busy.command = false;
  ctl.pump();
  await settle();
}

describe("finding 1: a Lock request is never discarded while an unlock is unresolved (G1)", () => {
  it("Lock tapped during an unlock that times out: sent although the lock still reads locked; a late unlock is locked again", async () => {
    unlockSetup();
    helper.effect = "never";
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(2_000);
    void ctl.handleSet(ID, "secured");
    helper.effectAfterMs = 4_000;
    await vi.advanceTimersByTimeAsync(27_999);
    expect(helper.puts).toEqual([false]);
    helper.effect = "confirm";
    await vi.advanceTimersByTimeAsync(1); // +30 s: the unlock times out
    await settle();
    expect(helper.puts).toEqual([false, true]);
    expect(log.text()).not.toContain("already LOCKED");
    moveLock({ state: "unlocked" }); // the unlock lands late, before the lock request does
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(helper.puts).toEqual([false, true]); // once, never retried
  });

  it.each([1_000, 20_000, 9 * 60_000])("Lock tapped %i ms after the unlock timed out: sent although the lock still reads locked", async (after) => {
    await timedOutUnlock();
    for (let t = 0; t < after; t += 30_000) {
      await vi.advanceTimersByTimeAsync(Math.min(30_000, after - t));
      poll();
    }
    expect(ev().current).toBe("secured"); // the old state, still shown
    await expect(ctl.handleSet(ID, "secured")).resolves.toBeUndefined();
    expect(helper.puts).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(helper.puts).toEqual([false, true]);
  });

  it("Lock tapped after an unlock with unknown outcome: sent although a later read shows locked", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured").catch(() => undefined);
    await settle();
    helper.answer("set_locked", { ok: false, error: failure("timeout", "read", true, true), generation: 1 });
    await settle();
    poll();
    expect(ev().current).toBe("secured");
    void ctl.handleSet(ID, "secured");
    await settle();
    expect(helper.puts).toEqual([true]);
  });

  it.each(["during", "after"])("Lock tapped %s an unlock write that is still running: sent once it settles, however long after 30 s", async (when) => {
    const lock = () => void ctl.handleSet(ID, "secured");
    await stalledUnlock(when === "during" ? lock : undefined);
    if (when === "after") lock();
    await vi.advanceTimersByTimeAsync(SETTLE_WAIT_MS - 1_000);
    expect(helper.puts).toEqual([]);
    expect(rec().command).toEqual({ kind: "unknown", target: "secured" });
    await settleWrite();
    expect(helper.puts).toEqual([true]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(helper.puts).toEqual([true]);
  });

  it("the helper is restarted under the unlock: the lock goes out through the new process", async () => {
    await stalledUnlock(() => void ctl.handleSet(ID, "secured"));
    await vi.advanceTimersByTimeAsync(SETTLE_WAIT_MS);
    helperPresent = false;
    ctl.pump(); // what the platform does on 'exited'
    await vi.advanceTimersByTimeAsync(20_000);
    expect(helper.puts).toEqual([]);
    helperPresent = true;
    helper.generation = 2;
    order.reset(2);
    await settleWrite();
    expect(helper.puts).toEqual([true]);
  });

  it("JAMMED: nothing is sent, the lock shows Unknown until the next read, and a warning is logged", async () => {
    await timedOutUnlock();
    moveLock({ state: "jammed" });
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.puts).toEqual([false]);
    expect(ev().current).toBe("unknown");
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request not sent: the lock reports JAMMED and an earlier unlock request is unresolved. Nothing was sent; showing Unknown until the next fresh read. The door may be unlocked. Check it.`);
    await vi.advanceTimersByTimeAsync(30_000);
    poll();
    expect(ev().current).toBe("jammed");
    expect(helper.puts).toEqual([false]);
  });

  it.each(["the late unlock was seen", "10 minutes passed"])("once %s, a lock that reads locked is 'already' again", async (why) => {
    await timedOutUnlock();
    if (why === "10 minutes passed") await vi.advanceTimersByTimeAsync(LATE_WATCH_MS + 1);
    else {
      moveLock({ state: "unlocked" });
      poll();
      moveLock({ state: "locked", action: "thumbturn" });
    }
    poll();
    await expect(ctl.handleSet(ID, "secured")).resolves.toBeUndefined();
    expect(helper.puts).toEqual([false]);
    expect(log.text()).toContain("already LOCKED");
  });
});

describe("finding 2: Unknown holds while the timed-out write is still running", () => {
  it("reads sent before the write settled do not clear it; the first read after does", async () => {
    await stalledUnlock();
    await vi.advanceTimersByTimeAsync(30_000);
    poll();
    expect(ev()).toMatchObject({ current: "unknown", uncertain: "command_outcome_unknown" });
    const inFlight = ctl.readTicket(); // sent before the write settles, answered after
    resumed = [];
    await settleWrite();
    expect(resumed).toEqual([true]); // read again at once
    const old = helper.readAll();
    discovery.applyList(old, 1);
    ctl.observe(old, 1, inFlight);
    expect(ev().current).toBe("unknown");
    poll();
    expect(ev().current).toBe("secured");
  });
});

describe("finding 3: HomeKit and the log ask for the same evidence (G3)", () => {
  it("the requested state without a newer contact shows Unknown, during and after the command, until the lock reports", async () => {
    helper.effect = "never";
    void ctl.handleSet(ID, "secured");
    await settle();
    helper.locks.get(ID)!.state = "locked"; // the cloud says so; the lock has not been in contact
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ev()).toMatchObject({ current: "unknown", target: "secured", uncertain: "awaiting_contact" });
    await vi.advanceTimersByTimeAsync(27_000);
    expect(log.text()).toContain("did not confirm LOCKED within 30 s (last read: SECURED, contact not advanced");
    expect(ev()).toMatchObject({ current: "unknown", target: "unsecured" }); // the target goes back
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "communication" });
    expect(log.text()).not.toContain("already LOCKED");
    moveLock({ state: "locked" });
    poll();
    expect(ev()).toMatchObject({ current: "secured", target: "secured", uncertain: null });
  });

  it("a disconnected lock's report never confirms a request", async () => {
    helper.effect = "never";
    void ctl.handleSet(ID, "secured");
    await settle();
    helper.list = () => {
      moveLock({ state: "locked" });
      const r = helper.readAll();
      return { ok: true, result: { ...r, locks: r.locks.map((s) => ({ ...s, connected: false })) }, generation: 1 };
    };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.text()).not.toContain("now LOCKED");
    expect(log.text()).toContain("did not confirm LOCKED within 30 s (last read: SECURED, contact advanced, disconnected");
  });
});

describe("finding 5: a refusal by the fresh check is availability evidence", () => {
  it.each([["disconnected", "disconnected"], ["missing_from_list", "missing"]] as const)("%s: No Response at once", async (reason, shown) => {
    helper.setLocked = () => ({ ok: true, result: { outcome: "refused", reason, fetchSeq: ++helper.seq }, generation: 1 });
    expect(ev().current).toBe("unsecured");
    await expect(ctl.handleSet(ID, "secured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(ev()).toMatchObject({ unavailable: shown, current: null });
    poll();
    expect(ev().current).toBe("unsecured"); // the next read decides again
  });
});

describe("finding 7: a late unlock is reported whichever read sees it", () => {
  const late = () => log.at("warn").filter((m) => m.includes("arriving late"));

  it("a confirmation read made for another lock", async () => {
    await timedOutUnlock();
    addLock(ID2);
    moveLock({ state: "unlocked" });
    void ctl.handleSet(ID2, "secured");
    await vi.advanceTimersByTimeAsync(6_000);
    poll();
    expect(late()).toHaveLength(1);
  });

  it("the last confirmation read, answered after the +35 s cap", async () => {
    unlockSetup();
    helper.effect = "never";
    let n = 0;
    helper.list = () => (++n === 6 ? "hold" : { ok: true, result: helper.readAll(), generation: 1 });
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(36_000);
    expect(log.text()).toContain("did not confirm UNLOCKED within 30 s");
    moveLock({ state: "unlocked" });
    helper.answer("list_locks", { ok: true, result: helper.readAll(), generation: 1 });
    await settle();
    poll();
    expect(late()).toHaveLength(1);
  });

  it("a check-in that still carries an old hand action does not end the watch", async () => {
    await timedOutUnlock();
    moveLock({ action: "thumbturn" }); // contact advanced, still locked
    poll();
    await vi.advanceTimersByTimeAsync(30_000);
    moveLock({ state: "unlocked" });
    poll();
    expect(late()).toHaveLength(1);
  });
});

describe("finding 8 and G2: the 5 s limit covers the send", () => {
  it("a process that stalled past the deadline does not send the queued unlock", async () => {
    unlockSetup();
    helper.busy.command = true;
    const t = track(ctl.handleSet(ID, "unsecured"));
    vi.setSystemTime(Date.now() + HOLD_MS + 1_500); // time passed, but no timer has run yet
    helper.busy.command = false;
    ctl.pump();
    await settle();
    expect(writes()).toEqual([]);
    expect(t.state()).toBe("busy");
    expect(log.text()).toContain("unlock request not sent within 5 s");
  });

  it("the helper gets the deadline of the tap, not of the send", async () => {
    unlockSetup();
    const tapped = Date.now();
    helper.busy.command = true;
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(3_000);
    await settleWrite();
    expect(helper.calls[0]!.params.sendBy).toBe(tapped + HOLD_MS);
  });

  it("an unlock the helper did not send in time is logged, not retried, and leaves nothing unresolved", async () => {
    unlockSetup();
    holdFirstWrite();
    void ctl.handleSet(ID, "unsecured");
    await vi.advanceTimersByTimeAsync(8_000);
    helper.answer("set_locked", { ok: true, result: { outcome: "refused", reason: "unlock_expired", fetchSeq: ++helper.seq }, generation: 1 });
    await settle();
    expect(log.at("warn")).toContain(`${logId(ID)}: unlock request not sent: the fresh check took longer than the 5 s an unlock may take to go out; 8.0 s. Nothing was sent.`);
    expect(ev()).toMatchObject({ current: "secured", target: "secured" });
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.puts).toEqual([]);
    expect(log.text()).toContain("already LOCKED");
  });
});
