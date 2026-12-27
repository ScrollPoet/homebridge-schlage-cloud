import { describe, expect, it } from "vitest";
import {
  commandClockAt, commandClockFresh, CONTACT_SKEW_MS, contactFresh, evaluate, nextBoundary, reportedTarget, type GlobalView, type LockView,
} from "../src/stateMapping.js";
import { isoAt, snap, T0 } from "./support/snapshots.js";

const G: GlobalView = { helperReady: true, signedIn: true, fetchStaleAfterMs: 120_000, lowBatteryThreshold: 20 };
const NOW = T0 + 10 * 60_000;

function view(over: Partial<LockView> & { s?: Parameters<typeof snap>[0] } = {}): LockView {
  const { s, ...rest } = over;
  return {
    snapshot: snap({ lastContactAt: isoAt(NOW - 60_000), ...s }),
    appliedAt: NOW - 10_000,
    presence: "present",
    lastKnownTarget: "secured",
    requestedAfter: {},
    command: null,
    ...rest,
  };
}

const UNAVAILABLE = { uncertain: null, current: null, target: null, batteryLevel: null, lowBattery: null };

describe("row 1: unavailable answers every characteristic with an error", () => {
  const cases: Array<[string, LockView, GlobalView, string]> = [
    ["helper not ready", view(), { ...G, helperReady: false }, "helper_not_ready"],
    ["not signed in (incl. halted)", view(), { ...G, signedIn: false }, "not_signed_in"],
    ["no snapshot since start", view({ snapshot: null, appliedAt: null }), G, "no_data"],
    ["missing from the list", view({ presence: "missing" }), G, "missing"],
    ["switched to HomeKit mode", view({ presence: "homekit_mode" }), G, "homekit_mode"],
    ["fetch stale", view({ appliedAt: NOW - 120_001 }), G, "fetch_stale"],
    ["disconnected", view({ s: { connected: false } }), G, "disconnected"],
  ];
  for (const [label, v, g, reason] of cases) {
    it(label, () => {
      expect(evaluate(v, g, NOW)).toEqual({ unavailable: reason, ...UNAVAILABLE });
    });
  }

  it("fetch freshness is inclusive at the boundary", () => {
    expect(evaluate(view({ appliedAt: NOW - 120_000 }), G, NOW).unavailable).toBeNull();
  });
});

describe("row 2: uncertain shows UNKNOWN with the last known target", () => {
  it("lockState unknown", () => {
    expect(evaluate(view({ s: { lockState: "unknown" }, lastKnownTarget: "unsecured" }), G, NOW)).toEqual({
      unavailable: null, uncertain: "lock_state_unknown", current: "unknown", target: "unsecured", batteryLevel: 80, lowBattery: false,
    });
  });

  it("contact older than the lock's own threshold", () => {
    const v = view({ s: { lastContactAt: isoAt(NOW - 7_320_001), contactStaleAfterS: 7320 } });
    expect(evaluate(v, G, NOW)).toMatchObject({ uncertain: "contact_stale", current: "unknown", target: "secured", batteryLevel: 80 });
    const edge = view({ s: { lastContactAt: isoAt(NOW - 7_320_000), contactStaleAfterS: 7320 } });
    expect(evaluate(edge, G, NOW)).toMatchObject({ uncertain: null, current: "secured" });
  });

  it("no contact source", () => {
    const v = view({ s: { lastContactAt: null, contactSource: "none" } });
    expect(evaluate(v, G, NOW)).toMatchObject({ uncertain: "contact_stale", current: "unknown" });
  });

  it("contact time too far in the future (clock skew)", () => {
    expect(evaluate(view({ s: { lastContactAt: isoAt(NOW + CONTACT_SKEW_MS + 1) } }), G, NOW)).toMatchObject({ uncertain: "contact_stale" });
    expect(evaluate(view({ s: { lastContactAt: isoAt(NOW + CONTACT_SKEW_MS) } }), G, NOW)).toMatchObject({ uncertain: null, current: "secured" });
  });

  it("a jammed lock with stale contact is UNKNOWN, not JAMMED", () => {
    const v = view({ s: { lockState: "jammed", lastContactAt: null, contactSource: "none" } });
    expect(evaluate(v, G, NOW)).toMatchObject({ current: "unknown" });
  });

  it("with no locked/unlocked value seen yet, the target is an error, never invented (C4)", () => {
    expect(evaluate(view({ s: { lockState: "unknown" }, lastKnownTarget: null }), G, NOW)).toMatchObject({ current: "unknown", target: null });
  });
});

describe("row 3: jammed", () => {
  it("shows JAMMED and keeps the last known target", () => {
    expect(evaluate(view({ s: { lockState: "jammed" }, lastKnownTarget: "unsecured" }), G, NOW)).toMatchObject({
      unavailable: null, uncertain: null, current: "jammed", target: "unsecured",
    });
    expect(evaluate(view({ s: { lockState: "jammed" }, lastKnownTarget: null }), G, NOW).target).toBeNull();
  });
});

describe("row 4: normal", () => {
  it("target equals current", () => {
    expect(evaluate(view({ s: { lockState: "locked" }, lastKnownTarget: "unsecured" }), G, NOW)).toMatchObject({ current: "secured", target: "secured" });
    expect(evaluate(view({ s: { lockState: "unlocked" } }), G, NOW)).toMatchObject({ current: "unsecured", target: "unsecured" });
  });
});

describe("battery", () => {
  const b = (s: Parameters<typeof snap>[0]) => {
    const e = evaluate(view({ s }), G, NOW);
    return [e.batteryLevel, e.lowBattery];
  };
  it("prefers the lock's own low-battery state", () => {
    expect(b({ batteryLow: "low", batteryLevel: 90 })).toEqual([90, true]);
    expect(b({ batteryLow: "critical", batteryLevel: null })).toEqual([null, true]);
    expect(b({ batteryLow: "normal", batteryLevel: 5 })).toEqual([5, false]);
  });
  it("falls back to the threshold, inclusive", () => {
    expect(b({ batteryLow: "unknown", batteryLevel: 20 })).toEqual([20, true]);
    expect(b({ batteryLow: "unknown", batteryLevel: 21 })).toEqual([21, false]);
  });
  it("never invents a value", () => {
    expect(b({ batteryLow: "unknown", batteryLevel: null })).toEqual([null, null]);
  });
});

describe("helpers", () => {
  it("reportedTarget", () => {
    expect(reportedTarget(snap({ lockState: "locked" }))).toBe("secured");
    expect(reportedTarget(snap({ lockState: "unlocked" }))).toBe("unsecured");
    expect(reportedTarget(snap({ lockState: "jammed" }))).toBeNull();
    expect(reportedTarget(snap({ lockState: "unknown" }))).toBeNull();
  });

  it("contactFresh clamps small negative ages to zero", () => {
    expect(contactFresh(snap({ lastContactAt: isoAt(NOW + 1000), contactStaleAfterS: 1 }), NOW)).toBe(true);
  });

  it("nextBoundary is the earliest future change", () => {
    const v = view({ appliedAt: NOW, s: { lastContactAt: isoAt(NOW - 7_000_000), contactStaleAfterS: 7320 } });
    expect(nextBoundary(v, G, NOW)).toBe(NOW + 120_001);
    const v2 = view({ appliedAt: NOW, s: { lastContactAt: isoAt(NOW - 7_300_000), contactStaleAfterS: 7320 } });
    expect(nextBoundary(v2, G, NOW)).toBe(NOW + 20_001);
    const future = view({ appliedAt: NOW, s: { lastContactAt: isoAt(NOW + CONTACT_SKEW_MS + 5_000) } });
    expect(nextBoundary(future, G, NOW)).toBe(NOW + 5_000);
    expect(nextBoundary({ snapshot: null, appliedAt: null, presence: "present", lastKnownTarget: null, requestedAfter: {}, command: null }, G, NOW)).toBeNull();
  });
});

describe("command overlay (M5a design §7–§8; M5b §8.3, F9a)", () => {
  // The M5b overlay table. The controller sets the overlay; stateMapping only maps it.
  it.each([
    // [label, snapshot state, overlay, expected current, expected target]
    ["unknown, no command: UNKNOWN, pre-command target", "locked", { kind: "unknown", target: "secured" }, "unknown", "secured"],
    ["unknown + a new (or pending) lock: UNKNOWN, the lock's target", "locked", { kind: "unknown", target: "secured" }, "unknown", "secured"],
    ["unknown after an unlock, a stale LOCKED snapshot: still UNKNOWN, never SECURED", "locked", { kind: "unknown", target: "secured" }, "unknown", "secured"],
    ["active unlock, no unknown: current from the snapshot, the unlock's target", "locked", { kind: "active", target: "unsecured" }, "secured", "unsecured"],
    ["unlock + pending lock: the newest request's target", "locked", { kind: "active", target: "secured" }, "secured", "secured"],
    ["no command: the M4 table", "unlocked", null, "unsecured", "unsecured"],
  ] as const)("%s", (_label, lockState, command, current, target) => {
    const v = view({ s: { lockState }, lastKnownTarget: reportedTarget({ lockState } as never) ?? null, command });
    expect(evaluate(v, G, NOW)).toMatchObject({ current, target });
  });

  it("an active command shows its target and never changes current", () => {
    const v = view({ s: { lockState: "unlocked" }, lastKnownTarget: "unsecured", command: { kind: "active", target: "secured" } });
    expect(evaluate(v, G, NOW)).toMatchObject({ unavailable: null, uncertain: null, current: "unsecured", target: "secured" });
  });

  it("an unknown outcome shows UNKNOWN with the pre-command target", () => {
    const v = view({ s: { lockState: "unlocked" }, lastKnownTarget: "unsecured", command: { kind: "unknown", target: "unsecured" } });
    expect(evaluate(v, G, NOW)).toMatchObject({ unavailable: null, uncertain: "command_outcome_unknown", current: "unknown", target: "unsecured" });
  });

  it("an unknown outcome with no recorded target falls back to the last known target", () => {
    const v = view({ lastKnownTarget: "secured", command: { kind: "unknown", target: null } });
    expect(evaluate(v, G, NOW).target).toBe("secured");
  });

  it("unavailability wins over any overlay", () => {
    for (const command of [{ kind: "active", target: "secured" }, { kind: "unknown", target: "secured" }] as const) {
      expect(evaluate(view({ command, presence: "missing" }), G, NOW).unavailable).toBe("missing");
      expect(evaluate(view({ command }), { ...G, signedIn: false }, NOW).unavailable).toBe("not_signed_in");
    }
  });

  it("battery is unaffected by the overlay", () => {
    const plain = evaluate(view({ s: { batteryLevel: 15 } }), G, NOW);
    const v = view({ s: { batteryLevel: 15 }, command: { kind: "unknown", target: null } });
    expect(evaluate(v, G, NOW)).toMatchObject({ batteryLevel: 15, lowBattery: plain.lowBattery });
  });
});

describe("the command clock (connectivityUpdatedAt, E1)", () => {
  it("is independent of the display clock", () => {
    const s = snap({ lastContactAt: isoAt(NOW - 60_000), connectivityUpdatedAt: null });
    expect(contactFresh(s, NOW)).toBe(true);
    expect(commandClockAt(s)).toBeNull();
    expect(commandClockFresh(s, NOW)).toBe(false);
  });

  it("is fresh up to contactStaleAfterS inclusive, and refuses future stamps beyond the skew", () => {
    const at = (ms: number) => snap({ connectivityUpdatedAt: isoAt(ms), contactStaleAfterS: 7320 });
    expect(commandClockFresh(at(NOW - 7_320_000), NOW)).toBe(true);
    expect(commandClockFresh(at(NOW - 7_320_001), NOW)).toBe(false);
    expect(commandClockFresh(at(NOW + CONTACT_SKEW_MS), NOW)).toBe(true);
    expect(commandClockFresh(at(NOW + CONTACT_SKEW_MS + 1), NOW)).toBe(false);
    expect(commandClockAt(at(NOW - 5))).toBe(NOW - 5);
  });
});

describe("a requested state needs a contact newer than the request (G3)", () => {
  const at = NOW - 60_000;
  const requested = (state: "locked" | "unlocked", stamp: number | null, after: number) => view({
    s: { lockState: state, lastContactAt: isoAt(at), connectivityUpdatedAt: stamp === null ? null : isoAt(stamp) },
    lastKnownTarget: "unsecured", requestedAfter: { secured: after },
  });

  it("no newer contact: UNKNOWN, with the last known target", () => {
    expect(evaluate(requested("locked", at, at), G, NOW)).toMatchObject({ uncertain: "awaiting_contact", current: "unknown", target: "unsecured" });
    expect(evaluate(requested("locked", null, at), G, NOW).current).toBe("unknown");
  });

  it("a newer contact shows it, and the other state is never held back", () => {
    expect(evaluate(requested("locked", at, at - 1), G, NOW)).toMatchObject({ uncertain: null, current: "secured" });
    expect(evaluate(requested("unlocked", at, at), G, NOW)).toMatchObject({ uncertain: null, current: "unsecured" });
  });
});
