/**
 * The command controller (M5a, design §4–§8) against a scripted helper, with
 * fake timers, the real Discovery/FetchOrder registry and the real state
 * mapping. Synthetic data only. Every test ends by checking that no unlock
 * ever reached the helper.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALLOW_UNLOCK, COMMAND_TIMEOUT_MS, CommandController, CommandError, CONFIRM_SCHEDULE_MS, HOLD_MS, UNLOCK_ENABLED,
  type CommandHelper,
} from "../src/commandController.js";
import { Discovery } from "../src/discovery.js";
import { FetchOrder } from "../src/helper/fetchOrder.js";
import { DEADLINES_MS, type RpcFailure, type RpcResult } from "../src/helper/helperClient.js";
import type { ActionKind, ListLocksResult, LockSnapshot, LockState } from "../src/helper/protocol.js";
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
  setLocked: ((params: { deviceId: string }) => RpcResult<"set_locked"> | "hold") | null = null;
  /** Override the list_locks reply; return "hold" to answer by hand. */
  list: (() => RpcResult<"list_locks"> | "hold") | null = null;
  held: Array<Held<"set_locked"> | Held<"list_locks">> = [];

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
    return { locks: [...this.locks.keys()].map((id) => this.snapshot(id, fetchSeq)), skipped: 0, fetchSeq };
  }

  request(method: "set_locked", params: { deviceId: string; locked: boolean; allowUnlock: boolean }): Promise<RpcResult<"set_locked">>;
  request(method: "list_locks", params: Record<string, never>): Promise<RpcResult<"list_locks">>;
  request(method: "set_locked" | "list_locks", params: Record<string, unknown>): Promise<RpcResult<"set_locked" | "list_locks">> {
    const worker = method === "set_locked" ? "command" : "read";
    if (this.busy[worker]) throw new Error("WorkerBusyError");
    this.busy[worker] = true;
    this.calls.push({ method, params });
    const settle = (r: RpcResult<"set_locked" | "list_locks">, resolve: (r: never) => void) => {
      this.busy[worker] = false;
      resolve(r as never);
      this.emit("settled", { method, generation: this.generation, late: false, via: "response" });
    };
    return new Promise((resolve) => {
      const reply = method === "set_locked" ? this.setLockedReply(params as { deviceId: string }) : this.listReply();
      if (reply === "hold") {
        this.held.push({ method, params, resolve: (r: RpcResult<never>) => settle(r, resolve) } as Held<"set_locked">);
        return;
      }
      queueMicrotask(() => settle(reply, resolve));
    });
  }

  private setLockedReply(params: { deviceId: string }): RpcResult<"set_locked"> | "hold" {
    if (this.setLocked) return this.setLocked(params);
    return this.accept(params.deviceId);
  }

  /** The default helper behaviour: a fresh pre-read, then accepted (or already). */
  accept(id: string): RpcResult<"set_locked"> {
    const fetchSeq = ++this.seq;
    const pre = this.snapshot(id, fetchSeq);
    if (pre.lockState === "locked") return { ok: true, result: { outcome: "already", snapshot: pre, fetchSeq }, generation: this.generation };
    const l = this.locks.get(id)!;
    const effect = this.effect;
    setTimeout(() => {
      const now = Date.now();
      if (effect === "confirm") Object.assign(l, { state: "locked", stamp: now, action: "remote" });
      else if (effect === "jam") Object.assign(l, { state: "jammed", stamp: now, action: "remote" });
      else if (effect === "query") Object.assign(l, { stamp: now, action: "cloud_query" });
      else if (effect === "opposite") Object.assign(l, { state: "unlocked", stamp: now, action: "thumbturn" });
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

/** Add (or reset) a synthetic lock and apply a full list, as a poll would; `snapOver` patches only this lock's snapshot. */
function addLock(id: string, over: Partial<FakeLock> = {}, snapOver: Parameters<typeof snap>[0] = {}): void {
  helper.locks.set(id, { state: "unlocked", stamp: Date.now() - 60_000, action: "thumbturn", ...over });
  const fetchSeq = ++helper.seq;
  const locks = [...helper.locks.keys()].map((k) => (k === id ? ({ ...helper.snapshot(k, fetchSeq), ...snapOver } as LockSnapshot) : helper.snapshot(k, fetchSeq)));
  discovery.applyList({ locks, skipped: 0, fetchSeq }, helper.generation);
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
  ctl = new CommandController({
    log,
    helper: () => (helperPresent ? helper : null),
    canCommand: () => canCommand,
    record: (id) => discovery.get(id),
    evaluate: (r) => evaluate(r, { ...G, helperReady: helperPresent, signedIn: canCommand }, Date.now()),
    applySnapshot: (s, g) => void discovery.applyCommandSnapshot(s, g),
    applyList: (r, g) => void discovery.applyList(r, g),
    onReadFailure: (e) => void readFailures.push(e),
    changed: () => undefined,
    ended: (id) => void ended.push(id),
    resumePolling: (readNow) => void resumed.push(readNow),
  });
  addLock(ID);
});

afterEach(() => {
  ctl.stop();
  vi.useRealTimers();
  for (const c of helper.calls.filter((x) => x.method === "set_locked")) {
    expect(c.params).toEqual({ deviceId: expect.any(String), locked: true, allowUnlock: false });
  }
  expect(log.text()).not.toContain(ID);
  expect(log.text()).not.toContain(ID2);
});

describe("M5a constants", () => {
  it("unlock is disabled and never allowed on the wire; the timeout is 30 s", () => {
    expect(UNLOCK_ENABLED).toBe(false);
    expect(ALLOW_UNLOCK).toBe(false);
    expect(HOLD_MS).toBe(5_000);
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
  it("unlock is refused first, sends nothing, and is logged at most every 10 minutes", async () => {
    canCommand = false; // even when nothing else would allow a command
    for (let i = 0; i < 3; i++) await expect(ctl.handleSet(ID, "unsecured")).rejects.toMatchObject({ status: "not_allowed" });
    expect(helper.calls).toEqual([]);
    const lines = log.at("info").filter((m) => m.includes("asked to unlock"));
    expect(lines).toEqual([`${logId(ID)}: HomeKit asked to unlock. Unlock is not available in this version; nothing was sent.`]);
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
    expect(helper.calls[0]!.params).toEqual({ deviceId: ID, locked: true, allowUnlock: false });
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
    expect(log.at("warn")).toContain(`${logId(ID)} did not confirm LOCKED within 30 s (last read: UNSECURED, contact not advanced). No retry; the lock may still change.`);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(helper.count("set_locked")).toBe(1);
    expect(helper.count("list_locks")).toBe(6);
  });

  it("a cloud query advances the stamp without the state: the state half rejects it (O1)", async () => {
    helper.effect = "query";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.at("warn")).toContain(`${logId(ID)} did not confirm LOCKED within 30 s (last read: UNSECURED, contact advanced). No retry; the lock may still change.`);
    expect(rec().actionKind).toBe("thumbturn"); // E7: the query did not overwrite the last real action
  });

  it("the opposite state with an advanced stamp keeps reading until the timeout", async () => {
    helper.effect = "opposite";
    void ctl.handleSet(ID, "secured");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(rec().command).not.toBeNull();
    await vi.advanceTimersByTimeAsync(24_000);
    expect(helper.count("list_locks")).toBe(6);
    expect(log.at("warn").some((m) => m.includes("did not confirm LOCKED within 30 s (last read: UNSECURED, contact advanced)"))).toBe(true);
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
    expect(log.at("info")).toContain(`${logId(ID)} now SECURED (reported by the Schlage cloud after a lock request with unknown outcome; last action: remote).`);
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
    expect(ev().target).toBe("unsecured");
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

  it("a new lock request during an unknown outcome is a fresh user action (E6)", async () => {
    helper.setLocked = () => ({ ok: false, error: failure("cloud", null, true, true), generation: 1 });
    await expect(ctl.handleSet(ID, "secured")).rejects.toBeInstanceOf(CommandError);
    helper.setLocked = null;
    void ctl.handleSet(ID, "secured");
    expect(rec().command).toEqual({ kind: "active", target: "secured" });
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
