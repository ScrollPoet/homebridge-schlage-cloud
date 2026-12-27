import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Backoff, backoffClass, backoffDelayMs } from "../src/backoff.js";
import type { RpcFailure, RpcResult } from "../src/helper/helperClient.js";
import type { ListLocksResult } from "../src/helper/protocol.js";
import { Poller, REMINDER_MS, type PollHelper } from "../src/poller.js";
import { RecordingLogger } from "./support/logger.js";
import { snap } from "./support/snapshots.js";

const MIN = 60_000;

describe("backoff", () => {
  const f = (kind: RpcFailure["kind"], subkind: string | null = null) => ({ kind, subkind });

  it("classifies failure kinds", () => {
    expect(backoffClass(f("rate_limited", "auth"))).toBe("rate_limited_auth");
    expect(backoffClass(f("rate_limited", "cloud"))).toBe("rate_limited_cloud");
    expect(backoffClass(f("rate_limited"))).toBe("rate_limited_cloud");
    expect(backoffClass(f("forbidden"))).toBe("forbidden");
    for (const k of ["network", "dns", "timeout", "cloud", "cloud_client", "session_expired", "internal", "local"] as const) {
      expect(backoffClass(f(k))).toBe("normal");
    }
  });

  it("doubles to each class's cap (plan §6, C8)", () => {
    const mid = () => 0.5;
    const seq = (cls: Parameters<typeof backoffDelayMs>[0], n: number, poll = 30_000) =>
      Array.from({ length: n }, (_, i) => backoffDelayMs(cls, i, poll, mid));
    expect(seq("normal", 7)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
    expect(seq("normal", 3, 120_000)).toEqual([120_000, 240_000, 480_000]);
    expect(seq("rate_limited_cloud", 4)).toEqual([5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN]);
    expect(seq("rate_limited_auth", 4)).toEqual([15 * MIN, 30 * MIN, 60 * MIN, 60 * MIN]);
    expect(seq("forbidden", 3)).toEqual([30 * MIN, 30 * MIN, 30 * MIN]);
  });

  it("jitters ±20 %", () => {
    expect(backoffDelayMs("normal", 0, 30_000, () => 0)).toBe(24_000);
    expect(backoffDelayMs("normal", 0, 30_000, () => 1)).toBe(36_000);
    expect(backoffDelayMs("forbidden", 0, 30_000, () => 0)).toBe(24 * MIN);
  });

  it("restarts from the first delay when the class changes", () => {
    const b = new Backoff(30_000, () => 0.5);
    expect(b.next(f("network"))).toBe(30_000);
    expect(b.next(f("network"))).toBe(60_000);
    expect(b.next(f("rate_limited", "cloud"))).toBe(5 * MIN);
    expect(b.next(f("network"))).toBe(30_000);
    b.reset();
    expect(b.next(f("network"))).toBe(30_000);
  });
});

// ------------------------------------------------------------------ poller

function list(n = 1, fetchSeq = 1): RpcResult<"list_locks"> {
  const locks = Array.from({ length: n }, () => snap({ fetchSeq }));
  return { ok: true, result: { locks, skipped: 0, fetchSeq, clockSkewS: null }, generation: 1 };
}
function fail(kind: RpcFailure["kind"], subkind: string | null = null): RpcResult<"list_locks"> {
  return { ok: false, error: { kind, subkind, httpStatus: null, excType: null, outcomeUnknown: false }, generation: 1 };
}

class FakeReader implements PollHelper {
  calls = 0;
  replies: Array<RpcResult<"list_locks"> | Promise<RpcResult<"list_locks">>> = [];
  busy = false;
  request(): Promise<RpcResult<"list_locks">> {
    this.calls += 1;
    return Promise.resolve(this.replies.shift() ?? list());
  }
  isWorkerBusy(): boolean {
    return this.busy;
  }
}

let log: RecordingLogger;
let reader: FakeReader;
let canRead: boolean;
let results: ListLocksResult[];
let authFailures: RpcFailure[];
let authTakes: boolean;
let poller: Poller;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  log = new RecordingLogger();
  reader = new FakeReader();
  canRead = true;
  results = [];
  authFailures = [];
  authTakes = false;
  poller = new Poller({
    pollIntervalS: 30, log, random: () => 0.5,
    helper: () => reader,
    canRead: () => canRead,
    onResult: (r) => results.push(r),
    onAuthFailure: (e) => {
      authFailures.push(e);
      return authTakes;
    },
  });
});

afterEach(() => {
  poller.stop();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("poller", () => {
  it("reads at once when kicked, then every interval", async () => {
    poller.kick();
    await settle();
    expect(reader.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reader.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader.calls).toBe(2);
    expect(results).toHaveLength(2);
    expect(log.at("debug")[0]).toMatch(/^Read 1 lock\(s\), fetchSeq 1; last success 1970-01-01T00:00:00.000Z\.$/);
  });

  it("idles while it cannot read, until kicked again", async () => {
    canRead = false;
    poller.kick();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(reader.calls).toBe(0);
    canRead = true;
    poller.kick();
    await settle();
    expect(reader.calls).toBe(1);
  });

  it("skips a tick while the read worker is busy (one read outstanding)", async () => {
    reader.busy = true;
    poller.kick();
    await settle();
    expect(reader.calls).toBe(0);
    expect(log.at("debug")).toContain("Poll skipped: the previous read is still running.");
    reader.busy = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.calls).toBe(1);
  });

  it("never overlaps its own reads, even when kicked mid-read", async () => {
    let release!: (r: RpcResult<"list_locks">) => void;
    reader.replies.push(new Promise((r) => (release = r)));
    poller.kick();
    await settle();
    poller.kick();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(reader.calls).toBe(1);
    release(list());
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.calls).toBe(2);
  });

  it("backs off by kind and logs a transition, debug repeats, and recovery", async () => {
    reader.replies.push(fail("network"), fail("network"), fail("rate_limited", "cloud"), list());
    poller.kick();
    await settle();
    expect(log.at("warn")).toEqual(["Schlage cloud read failed (network); no successful read yet. Next try in 30 s."]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.calls).toBe(2);
    expect(log.at("warn")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reader.calls).toBe(3);
    expect(log.at("warn")[1]).toBe("Schlage cloud read failed (rate_limited/cloud); no successful read yet. Next try in 5 min.");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(reader.calls).toBe(4);
    // 30 s + 60 s + 5 min of failing = 6.5 min, rounded.
    expect(log.at("info")).toEqual(["Schlage cloud reads recovered after 7 min."]);
  });

  it("forbidden logs an error with the update hint and waits 30 minutes", async () => {
    reader.replies.push(fail("forbidden"));
    poller.kick();
    await settle();
    expect(log.at("error")[0]).toMatch(/\(forbidden\).*Next try in 30 min\. .*plugin update may be needed/);
    await vi.advanceTimersByTimeAsync(30 * MIN - 1);
    expect(reader.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader.calls).toBe(2);
  });

  it("reminds every 30 minutes while still failing, with the time since the last success", async () => {
    reader.replies.push(list());
    for (let i = 0; i < 20; i++) reader.replies.push(fail("dns"));
    poller.kick();
    await settle();
    // Failures land at 0.5, 1, 2, 4, 8, 16, 26, 36 min (backoff capped at 10 min);
    // the reminder comes with the first failure at least 30 min after the warning.
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(log.at("warn").filter((m) => m.startsWith("Schlage cloud reads still failing"))).toEqual([]);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    const reminders = log.at("warn").filter((m) => m.startsWith("Schlage cloud reads still failing"));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toBe("Schlage cloud reads still failing (dns) for 36 min; last success 36 min ago.");
    expect(REMINDER_MS).toBe(30 * MIN);
  });

  it("hands auth failures to auth and idles when it takes them", async () => {
    authTakes = true;
    reader.replies.push(fail("auth_rejected"));
    poller.kick();
    await settle();
    expect(authFailures.map((e) => e.kind)).toEqual(["auth_rejected"]);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(reader.calls).toBe(1);
  });

  it("a 401 backs off without involving a login", async () => {
    reader.replies.push(fail("session_expired"));
    poller.kick();
    await settle();
    expect(authFailures).toHaveLength(1); // offered to auth, which declines
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.calls).toBe(2);
  });

  it("waits for the helper after it exited", async () => {
    reader.replies.push(fail("local", "helper_exited"));
    poller.kick();
    await settle();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(reader.calls).toBe(1);
  });

  it("passes empty lists through: freshness is per lock, decided elsewhere", async () => {
    reader.replies.push(list(0));
    poller.kick();
    await settle();
    expect(results[0]?.locks).toEqual([]);
  });

  it("stop() ends the loop", async () => {
    poller.kick();
    await settle();
    poller.stop();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(reader.calls).toBe(1);
  });
});

describe("H1: unexpected errors", () => {
  it("a throw while reading is logged by class name and reading continues at the interval, never unhandled", async () => {
    let throws = 1;
    const original = reader.request.bind(reader);
    reader.request = () => {
      if (throws-- > 0) throw new RangeError("synthetic detail that must not be logged");
      return original();
    };
    poller.kick();
    await settle();
    expect(log.at("error")).toEqual(["Schlage cloud read stopped on an unexpected error (RangeError); next try in 30 s."]);
    expect(results).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reader.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader.calls).toBe(1);
    expect(results).toHaveLength(1);
    expect(log.text()).not.toContain("synthetic detail");
  });
});
