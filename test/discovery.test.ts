import { beforeEach, describe, expect, it } from "vitest";
import { Discovery, FALLBACK_NAME, homeKitName, isLockContext, MISSING_WARN_MS, PERSIST_SEEN_MS } from "../src/discovery.js";
import { FetchOrder } from "../src/helper/fetchOrder.js";
import type { ListLocksResult, LockSnapshot } from "../src/helper/protocol.js";
import { logId } from "../src/ids.js";
import { Redactor } from "../src/redact.js";
import { SYNTHETIC_DEVICE_ID } from "./support/fixtures.js";
import { RecordingLogger } from "./support/logger.js";
import { snap, T0 } from "./support/snapshots.js";

const ID_A = SYNTHETIC_DEVICE_ID;
const ID_B = "00000000-0000-4000-8000-00000000b002";
const HOUR = 3_600_000;

let now: number;
let seq: number;
let log: RecordingLogger;
let redactor: Redactor;
let order: FetchOrder;
let d: Discovery;

function make(include = false): Discovery {
  return new Discovery({ log, redactor, includeHomeKitModeLocks: include, fetchOrder: () => order, now: () => now });
}

beforeEach(() => {
  now = T0;
  seq = 0;
  log = new RecordingLogger();
  redactor = new Redactor();
  order = new FetchOrder();
  order.reset(1);
  d = make();
});

function list(...locks: Array<Partial<Record<keyof LockSnapshot, unknown>>>): ListLocksResult {
  seq += 1;
  return { locks: locks.map((o) => snap({ ...o, fetchSeq: seq })), skipped: 0, fetchSeq: seq };
}

describe("new locks", () => {
  it("registers a new lock and applies its snapshot", () => {
    const out = d.applyList(list({ deviceId: ID_A }), 1);
    expect(out.added.map((s) => s.deviceId)).toEqual([ID_A]);
    expect(out.persist).toEqual([]);
    const rec = d.get(ID_A);
    expect(rec).toMatchObject({ presence: "present", appliedAt: T0, lastKnownTarget: "secured", logId: logId(ID_A) });
    expect(rec?.context).toEqual({ deviceId: ID_A, family: "encode", transportClass: "wifi", lastSeenAt: T0 });
    expect(log.at("info")).toEqual([`Found new lock ${logId(ID_A)} (encode, be489wifi).`]);
    expect(log.text()).not.toContain(ID_A);
    expect(redactor.redact(`x ${ID_A}`)).toBe("x <redacted>");
  });

  it("skips a new lock in native HomeKit mode unless opted in", () => {
    for (const mode of ["homekit", "simultaneous"]) {
      const fresh = make();
      expect(fresh.applyList(list({ deviceId: ID_A, operatingMode: mode }), 1).added).toEqual([]);
      fresh.applyList(list({ deviceId: ID_A, operatingMode: mode }), 1);
      expect(fresh.all()).toEqual([]);
    }
    expect(log.at("info").filter((m) => m.startsWith("Skipping"))).toHaveLength(2); // once per Discovery
    const opted = make(true);
    expect(opted.applyList(list({ deviceId: ID_A, operatingMode: "homekit" }), 1).added).toHaveLength(1);
    expect(opted.get(ID_A)?.presence).toBe("present");
  });

  it("skips entries that are not locks", () => {
    const out = d.applyList(list({ deviceId: ID_A, commandPolicy: "not_a_lock", family: "adapter" }), 1);
    expect(out.added).toEqual([]);
    expect(d.all()).toEqual([]);
  });
});

describe("known locks", () => {
  it("applies newer snapshots and drops older ones (FetchOrder)", () => {
    d.applyList(list({ deviceId: ID_A, lockState: "locked" }), 1);
    now += 30_000;
    d.applyList(list({ deviceId: ID_A, lockState: "unlocked" }), 1);
    expect(d.get(ID_A)).toMatchObject({ appliedAt: T0 + 30_000, lastKnownTarget: "unsecured" });
    // A straggler from an older read, and one from a replaced helper.
    d.applyList({ locks: [snap({ deviceId: ID_A, lockState: "locked", fetchSeq: 1 })], skipped: 0, fetchSeq: 1 }, 1);
    d.applyList({ locks: [snap({ deviceId: ID_A, lockState: "locked", fetchSeq: 99 })], skipped: 0, fetchSeq: 99 }, 0);
    expect(d.get(ID_A)?.snapshot?.lockState).toBe("unlocked");
  });

  it("keeps the last known target through jammed and unknown", () => {
    d.applyList(list({ deviceId: ID_A, lockState: "unlocked" }), 1);
    d.applyList(list({ deviceId: ID_A, lockState: "jammed" }), 1);
    d.applyList(list({ deviceId: ID_A, lockState: "unknown" }), 1);
    expect(d.get(ID_A)?.lastKnownTarget).toBe("unsecured");
  });

  it("never renames: a cloud name change is only logged at debug", () => {
    d.applyList(list({ deviceId: ID_A, name: "Front" }), 1);
    d.applyList(list({ deviceId: ID_A, name: "Back" }), 1);
    expect(log.at("debug").some((m) => m.includes("name in the Schlage app changed"))).toBe(true);
    expect(log.text()).not.toContain("Back");
  });

  it("writes lastSeenAt back at most hourly, or when the type changes", () => {
    d.applyList(list({ deviceId: ID_A }), 1);
    now += 30_000;
    expect(d.applyList(list({ deviceId: ID_A }), 1).persist).toEqual([]);
    now = T0 + PERSIST_SEEN_MS;
    expect(d.applyList(list({ deviceId: ID_A }), 1).persist.map((r) => r.deviceId)).toEqual([ID_A]);
    now += 30_000;
    expect(d.applyList(list({ deviceId: ID_A, transportClass: "generation_form" }), 1).persist).toHaveLength(1);
  });
});

describe("absence and the 24-hour warning", () => {
  beforeEach(() => {
    d.applyList(list({ deviceId: ID_A }, { deviceId: ID_B }), 1);
  });

  it("a lock missing from a non-empty list is unavailable at once, and comes back", () => {
    now += 30_000;
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(d.get(ID_A)?.presence).toBe("missing");
    expect(log.at("warn")).toEqual([`${logId(ID_A)} is missing from the Schlage cloud's lock list; it shows No Response. The accessory is kept.`]);
    now += 30_000;
    d.applyList(list({ deviceId: ID_A }, { deviceId: ID_B }), 1);
    expect(d.get(ID_A)?.presence).toBe("present");
  });

  it("an empty list warns once, changes nothing, and refreshes nothing (C5)", () => {
    now += 30_000;
    d.applyList(list(), 1);
    d.applyList(list(), 1);
    expect(d.get(ID_A)).toMatchObject({ presence: "present", appliedAt: T0 });
    expect(log.at("warn")).toHaveLength(1);
    expect(log.at("warn")[0]).toMatch(/returned no locks.*Nothing is removed/);
  });

  it("warns after 24 h of absence, then every 24 h, judged by lastSeenAt", () => {
    now += HOUR;
    d.applyList(list({ deviceId: ID_B }), 1);
    now = T0 + MISSING_WARN_MS - 1;
    d.applyList(list({ deviceId: ID_B }), 1);
    const long = () => log.at("warn").filter((m) => m.includes("has not been listed"));
    expect(long()).toEqual([]);
    now = T0 + MISSING_WARN_MS;
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(long()).toEqual([
      `${logId(ID_A)} has not been listed by the Schlage cloud for 24 h. If it was removed from your Schlage account, ` +
        "remove its accessory in the Homebridge UI (Settings, remove a single cached accessory). The plugin never removes accessories itself.",
    ]);
    now += HOUR;
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(long()).toHaveLength(1);
    now = T0 + 2 * MISSING_WARN_MS;
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(long()).toHaveLength(2);
  });

  it("a failed or empty read never counts as absence", () => {
    now = T0 + 3 * MISSING_WARN_MS;
    d.applyList(list(), 1);
    expect(d.get(ID_A)?.presence).toBe("present");
    expect(log.text()).not.toContain("has not been listed");
  });

  it("a switch to HomeKit mode is handled like a missing lock", () => {
    now += 30_000;
    d.applyList(list({ deviceId: ID_A, operatingMode: "homekit" }, { deviceId: ID_B }), 1);
    expect(d.get(ID_A)).toMatchObject({ presence: "homekit_mode", appliedAt: T0 });
    expect(d.get(ID_A)?.context.lastSeenAt).toBe(T0);
    now = T0 + MISSING_WARN_MS;
    d.applyList(list({ deviceId: ID_A, operatingMode: "homekit" }, { deviceId: ID_B }), 1);
    expect(log.at("warn").some((m) => m.includes("has not been listed"))).toBe(true);
  });
});

describe("restored accessories", () => {
  it("adopts a valid cached context, which survives a restart for the 24-hour rule", () => {
    const ctx = { deviceId: ID_A, family: "encode", transportClass: "wifi", lastSeenAt: T0 - MISSING_WARN_MS };
    const rec = d.restore(ctx);
    expect(rec).toMatchObject({ snapshot: null, appliedAt: null, presence: "present", lastKnownTarget: null });
    expect(rec?.context).toBe(ctx); // live object: Homebridge caches what we change
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(d.get(ID_A)?.presence).toBe("missing");
    expect(log.at("warn").some((m) => m.includes("for 24 h"))).toBe(true);
  });

  it("refuses contexts it did not write, and duplicates", () => {
    for (const bad of [null, {}, { deviceId: "" }, { deviceId: ID_A, family: "encode", transportClass: "wifi", lastSeenAt: "x" }, "str"]) {
      expect(d.restore(bad)).toBeNull();
      expect(isLockContext(bad)).toBe(false);
    }
    const ok = { deviceId: ID_A, family: "encode", transportClass: "wifi", lastSeenAt: null };
    expect(d.restore(ok)).not.toBeNull();
    expect(d.restore({ ...ok })).toBeNull();
  });

  it("a restored lock seen again is applied, not added", () => {
    d.restore({ deviceId: ID_A, family: "encode", transportClass: "wifi", lastSeenAt: null });
    expect(d.applyList(list({ deviceId: ID_A }), 1).added).toEqual([]);
    expect(d.get(ID_A)?.snapshot).not.toBeNull();
  });
});

describe("skipped count", () => {
  it("warns when the count of id-less entries changes to non-zero", () => {
    d.applyList({ ...list({ deviceId: ID_A }), skipped: 2 }, 1);
    d.applyList({ ...list({ deviceId: ID_A }), skipped: 2 }, 1);
    expect(log.at("warn")).toEqual(["The Schlage cloud listed 2 lock(s) without a device id; they are skipped."]);
  });
});

describe("homeKitName", () => {
  it("keeps valid names and repairs or replaces invalid ones", () => {
    expect(homeKitName("Front Door")).toBe("Front Door");
    expect(homeKitName("Kid's Room")).toBe("Kid's Room");
    expect(homeKitName("  Front   Door  ")).toBe("Front Door");
    expect(homeKitName("🚪 Front Door!")).toBe("Front Door");
    expect(homeKitName("Door #2")).toBe("Door 2");
    expect(homeKitName("🚪")).toBe(FALLBACK_NAME);
    expect(homeKitName("")).toBe(FALLBACK_NAME);
    expect(homeKitName("x".repeat(100))).toHaveLength(64);
  });
});
