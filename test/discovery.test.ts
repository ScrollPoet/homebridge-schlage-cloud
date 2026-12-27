import { beforeEach, describe, expect, it } from "vitest";
import {
  actionText, Discovery, FALLBACK_NAME, homeKitName, isLockContext, MISSING_WARN_MS, PERSIST_SEEN_MS, rememberedActionKind,
} from "../src/discovery.js";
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
  return { locks: locks.map((o) => snap({ ...o, fetchSeq: seq })), skipped: 0, fetchSeq: seq, clockSkewS: null };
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

describe("locks that get no commands", () => {
  const PLUS = { deviceId: ID_A, deviceType: "be499wifi", family: "encode_plus", commandPolicy: "not_allowlisted" };
  const warned = () => log.at("warn").filter((m) => m.startsWith(`${logId(ID_A)}: device type be499wifi is recognized, but`));

  it("warns once per run for a known type that is not enabled", () => {
    for (let i = 0; i < 3; i++) d.applyList(list(PLUS), 1);
    expect(warned()).toHaveLength(1);
  });

  it("warns again after a restart, for a lock restored from the accessory cache", () => {
    d.applyList(list(PLUS), 1);
    const context = d.get(ID_A)!.context;
    d = make();
    expect(d.restore({ ...context })).not.toBeNull();
    d.applyList(list(PLUS), 1);
    d.applyList(list(PLUS), 1);
    expect(log.at("info").filter((m) => m.startsWith("Found new lock"))).toHaveLength(1);
    expect(warned()).toHaveLength(2);
  });

  it("says it again when the type or its policy changes, and nothing for an eligible type", () => {
    d.applyList(list({ deviceId: ID_A }), 1);
    expect(log.at("warn")).toEqual([]);
    d.applyList(list(PLUS), 1);
    d.applyList(list({ ...PLUS, deviceType: "be489ble", commandPolicy: "refused" }), 1);
    expect(log.at("warn")).toEqual(warned());
    expect(warned()).toHaveLength(1);
    expect(log.at("info").filter((m) => m.includes("be489ble is a Bluetooth type"))).toHaveLength(1);
  });
});

describe("known locks", () => {
  it("applies newer snapshots and drops older ones (FetchOrder)", () => {
    d.applyList(list({ deviceId: ID_A, lockState: "locked" }), 1);
    now += 30_000;
    d.applyList(list({ deviceId: ID_A, lockState: "unlocked" }), 1);
    expect(d.get(ID_A)).toMatchObject({ appliedAt: T0 + 30_000, lastKnownTarget: "unsecured" });
    // A straggler from an older read, and one from a replaced helper.
    d.applyList({ locks: [snap({ deviceId: ID_A, lockState: "locked", fetchSeq: 1 })], skipped: 0, fetchSeq: 1, clockSkewS: null }, 1);
    d.applyList({ locks: [snap({ deviceId: ID_A, lockState: "locked", fetchSeq: 99 })], skipped: 0, fetchSeq: 99, clockSkewS: null }, 0);
    expect(d.get(ID_A)?.snapshot?.lockState).toBe("unlocked");
  });

  it("an older list cannot mark a lock missing or switched to HomeKit mode after newer evidence (GHSA-7gfh finding 4)", () => {
    d.applyList(list({ deviceId: ID_A }), 1);
    const older = d.get(ID_A)!.snapshot!.fetchSeq;
    expect(d.applyCommandSnapshot(snap({ deviceId: ID_A, lockState: "unlocked", fetchSeq: older + 2 }), 1)).toBe(true);
    d.applyList({ locks: [snap({ deviceId: ID_B, fetchSeq: older + 1 })], skipped: 0, fetchSeq: older + 1, clockSkewS: null }, 1);
    expect(d.get(ID_A)?.presence).toBe("present");
    d.applyList({ locks: [snap({ deviceId: ID_A, operatingMode: "homekit", fetchSeq: older + 1 })], skipped: 0, fetchSeq: older + 1, clockSkewS: null }, 1);
    expect(d.get(ID_A)?.presence).toBe("present");
    d.applyList({ locks: [snap({ deviceId: ID_B, fetchSeq: older + 3 })], skipped: 0, fetchSeq: older + 3, clockSkewS: null }, 1);
    expect(d.get(ID_A)?.presence).toBe("missing");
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

describe("an account without a usable lock", () => {
  const warned = () => log.at("warn").filter((m) => m.startsWith("Signed in, but this Schlage account lists no locks."));

  it("warns once across many empty reads", () => {
    for (let i = 0; i < 50; i++) d.applyList(list(), 1);
    expect(log.at("warn")).toEqual(warned());
    expect(warned()).toHaveLength(1);
  });

  it("warns when the account lists only an adapter", () => {
    for (let i = 0; i < 3; i++) d.applyList(list({ deviceId: ID_A, commandPolicy: "not_a_lock", family: "adapter" }), 1);
    expect(warned()).toHaveLength(1);
  });

  it("stays quiet when a HomeKit-mode lock was skipped with its own line", () => {
    d.applyList(list({ deviceId: ID_A, operatingMode: "homekit" }), 1);
    d.applyList(list(), 1);
    expect(log.at("info").filter((m) => m.startsWith("Skipping"))).toHaveLength(1);
    expect(log.at("warn")).toEqual([]);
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
  it("warns when the count of bad records changes to non-zero", () => {
    d.applyList({ ...list({ deviceId: ID_A }), skipped: 2 }, 1);
    d.applyList({ ...list({ deviceId: ID_A }), skipped: 2 }, 1);
    expect(log.at("warn")).toEqual(["The Schlage cloud listed 2 lock(s) with incomplete data; they are skipped."]);
  });

  it("while a record was skipped, no known lock is judged missing or gets the 24-hour warning", () => {
    d.applyList(list({ deviceId: ID_A }, { deviceId: ID_B }), 1);
    for (let hour = 0; hour < 50; hour++) {
      now += HOUR;
      d.applyList({ ...list({ deviceId: ID_B }), skipped: 1 }, 1);
    }
    expect(d.get(ID_A)).toMatchObject({ presence: "present", appliedAt: T0 }); // its data ages out instead
    expect(log.at("warn")).toEqual(["The Schlage cloud listed 1 lock(s) with incomplete data; they are skipped."]);
    // Once every record is readable again, absence counts.
    d.applyList(list({ deviceId: ID_B }), 1);
    expect(d.get(ID_A)?.presence).toBe("missing");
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

describe("last action memory (E7)", () => {
  it("a cloud query does not overwrite the last real action while the state is unchanged", () => {
    d.applyList(list({ lockState: "locked", lastActionKind: "keypad" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("keypad");
    d.applyList(list({ lockState: "locked", lastActionKind: "cloud_query" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("keypad");
    d.applyList(list({ lockState: "locked", lastActionKind: "cloud_query" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("keypad");
  });

  it("a cloud query that comes with a state change means the cause is unknown", () => {
    d.applyList(list({ lockState: "locked", lastActionKind: "keypad" }), 1);
    d.applyList(list({ lockState: "unlocked", lastActionKind: "cloud_query" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("unknown");
  });

  it("a cloud query on the first read is unknown; any real action replaces the memory", () => {
    d.applyList(list({ lastActionKind: "cloud_query" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("unknown");
    d.applyList(list({ lastActionKind: "auto_lock" }), 1);
    expect(d.get(ID_A)?.actionKind).toBe("auto_lock");
  });

  it("rememberedActionKind and actionText", () => {
    const locked = snap({ lockState: "locked" });
    expect(rememberedActionKind(null, "unknown", snap({ lastActionKind: "thumbturn" }))).toBe("thumbturn");
    expect(rememberedActionKind(locked, "remote", snap({ lockState: "locked", lastActionKind: "cloud_query" }))).toBe("remote");
    expect(rememberedActionKind(locked, "remote", snap({ lockState: "jammed", lastActionKind: "cloud_query" }))).toBe("unknown");
    expect(actionText("auto_lock")).toBe("auto-lock");
    expect(actionText("one_touch")).toBe("one-touch");
    expect(actionText("cloud_query")).toBe("unknown");
    expect(actionText("keypad")).toBe("keypad");
  });

  it("a command snapshot applies through FetchOrder like a list read", () => {
    d.applyList(list({ lockState: "unlocked" }), 1);
    seq += 1;
    expect(d.applyCommandSnapshot(snap({ lockState: "locked", fetchSeq: seq }), 1)).toBe(true);
    expect(d.get(ID_A)?.snapshot?.lockState).toBe("locked");
    expect(d.get(ID_A)?.lastKnownTarget).toBe("secured");
    expect(d.applyCommandSnapshot(snap({ lockState: "unlocked", fetchSeq: seq - 1 }), 1)).toBe(false); // older
    expect(d.applyCommandSnapshot(snap({ deviceId: ID_B, fetchSeq: seq + 1 }), 1)).toBe(false); // unknown lock
  });
});
