/**
 * The per-characteristic table (plan §5, decisions C4 and C5), as one pure
 * function. It knows nothing about HAP: it returns plain values, and
 * `lockAccessory.ts` turns them into HAP constants or a
 * `SERVICE_COMMUNICATION_FAILURE` error.
 *
 * | Row | Condition                                    | Current       | Target           | Battery            |
 * |-----|----------------------------------------------|---------------|------------------|--------------------|
 * | 1   | unavailable (see `Unavailable`)              | error         | error            | error              |
 * | 2   | lockState unknown, contact stale, or a       | UNKNOWN       | last known (C4)  | value, else error  |
 * |     | requested state without newer contact (G3)   |               |                  |                    |
 * | 3   | contact fresh, jammed                        | JAMMED        | last known (C4)  | value, else error  |
 * | 4   | contact fresh, locked / unlocked             | SECURED/UNSEC | equals current   | value, else error  |
 *
 * G3: once a request was accepted, a change to the state it asked for counts
 * only when the lock itself has been in contact since (the same command clock
 * that confirms the request), so HomeKit and the log agree.
 *
 * "Last known" is the last locked/unlocked value of any snapshot this
 * process applied, G3 reports excepted. If there is none, the target is an error rather than an
 * invented value. Cached state from a previous run is never used.
 *
 * Command overlay (M5a design §7; M5b §8.3, decision F9a). Row 1 still wins. Then:
 *
 * | Command state                                  | Current              | Target                                    |
 * |------------------------------------------------|----------------------|-------------------------------------------|
 * | unknown outcome not cleared, any command or none | UNKNOWN            | the newest request's target, else the pre-command target |
 * | active or pending command, no unknown           | from the table above | the newest request's target (a pending lock's first) |
 *
 * The command controller builds the overlay; an unknown outcome is cleared
 * only by a fresh read sent after it, never by a new command.
 *
 * `LockCurrentState` is never taken from a request: only a fresh snapshot
 * changes it.
 */
import type { LockSnapshot } from "./helper/protocol.js";

/** Allowance for the cloud's clock running ahead of ours (plan §6). */
export const CONTACT_SKEW_MS = 120_000;

export type Unavailable =
  | "helper_not_ready"
  | "not_signed_in"
  | "no_data"
  | "missing"
  | "homekit_mode"
  | "fetch_stale"
  | "disconnected";

export type Uncertain = "lock_state_unknown" | "contact_stale" | "awaiting_contact" | "command_outcome_unknown";
export type CurrentState = "secured" | "unsecured" | "jammed" | "unknown";
export type TargetState = "secured" | "unsecured";

/** `null` means: answer with SERVICE_COMMUNICATION_FAILURE. */
export type Answer<T> = T | null;

/** Set by the command controller while a HomeKit command is in progress or its outcome is unknown. */
export type CommandOverlay =
  | { kind: "active"; target: TargetState }
  | { kind: "unknown"; target: TargetState | null };

export interface LockView {
  /** The last snapshot applied for this lock in this process, or null. */
  snapshot: LockSnapshot | null;
  /** Node's clock when that snapshot was applied (fetch freshness, per lock). */
  appliedAt: number | null;
  presence: "present" | "missing" | "homekit_mode";
  lastKnownTarget: TargetState | null;
  /** G3, per requested state: the command clock (ms) just before that request was written. */
  requestedAfter: Partial<Record<TargetState, number>>;
  /** The command overlay, or null when no command is in progress. */
  command: CommandOverlay | null;
}

export interface GlobalView {
  helperReady: boolean;
  signedIn: boolean;
  fetchStaleAfterMs: number;
  lowBatteryThreshold: number;
}

export interface Evaluation {
  unavailable: Unavailable | null;
  uncertain: Uncertain | null;
  current: Answer<CurrentState>;
  target: Answer<TargetState>;
  batteryLevel: Answer<number>;
  lowBattery: Answer<boolean>;
}

const UNAVAILABLE_ANSWERS = { current: null, target: null, batteryLevel: null, lowBattery: null } as const;

export function evaluate(lock: LockView, global: GlobalView, now: number): Evaluation {
  const reason = unavailableReason(lock, global, now);
  if (reason !== null) return { unavailable: reason, uncertain: null, ...UNAVAILABLE_ANSWERS };
  const base = evaluateAvailable(lock, global, now);
  const overlay = lock.command;
  if (overlay === null) return base;
  if (overlay.kind === "unknown") {
    return { ...base, uncertain: "command_outcome_unknown", current: "unknown", target: overlay.target ?? lock.lastKnownTarget };
  }
  return { ...base, target: overlay.target };
}

function evaluateAvailable(lock: LockView, global: GlobalView, now: number): Evaluation {
  const s = lock.snapshot as LockSnapshot; // non-null: checked by unavailableReason

  const batteryLevel = s.batteryLevel;
  const lowBattery = lowBatteryAnswer(s, global.lowBatteryThreshold);
  const battery = { batteryLevel, lowBattery };

  let uncertain: Uncertain | null = null;
  if (!contactFresh(s, now)) uncertain = "contact_stale";
  else if (s.lockState === "unknown") uncertain = "lock_state_unknown";
  else if (awaitingContact(lock, s)) uncertain = "awaiting_contact";
  if (uncertain !== null) {
    return { unavailable: null, uncertain, current: "unknown", target: lock.lastKnownTarget, ...battery };
  }
  if (s.lockState === "jammed") {
    return { unavailable: null, uncertain: null, current: "jammed", target: lock.lastKnownTarget, ...battery };
  }
  const state: TargetState = s.lockState === "locked" ? "secured" : "unsecured";
  return { unavailable: null, uncertain: null, current: state, target: state, ...battery };
}

function unavailableReason(lock: LockView, global: GlobalView, now: number): Unavailable | null {
  if (!global.helperReady) return "helper_not_ready";
  if (!global.signedIn) return "not_signed_in";
  if (lock.snapshot === null || lock.appliedAt === null) return "no_data";
  if (lock.presence === "missing") return "missing";
  if (lock.presence === "homekit_mode") return "homekit_mode";
  if (now - lock.appliedAt > global.fetchStaleAfterMs) return "fetch_stale";
  if (!lock.snapshot.connected) return "disconnected";
  return null;
}

/** Contact freshness (plan §6, clock 2), with the snapshot's own threshold. */
export function contactFresh(s: LockSnapshot, now: number): boolean {
  const at = contactTime(s);
  if (at === null) return false;
  const age = now - at;
  if (age < -CONTACT_SKEW_MS) return false;
  return Math.max(age, 0) <= s.contactStaleAfterS * 1000;
}

function contactTime(s: LockSnapshot): number | null {
  if (s.contactSource === "none" || s.lastContactAt === null) return null;
  const t = Date.parse(s.lastContactAt);
  return Number.isNaN(t) ? null : t;
}

function lowBatteryAnswer(s: LockSnapshot, threshold: number): Answer<boolean> {
  if (s.batteryLow === "low" || s.batteryLow === "critical") return true;
  if (s.batteryLow === "normal") return false;
  return s.batteryLevel === null ? null : s.batteryLevel <= threshold;
}

/**
 * Command-clock freshness (E1): `connectivityUpdatedAt` within the lock's own
 * threshold, with the same skew allowance. The helper re-checks this on a
 * fresh read before any write; Node's check only avoids a pointless request.
 */
export function commandClockFresh(s: LockSnapshot, now: number): boolean {
  const at = commandClockAt(s);
  if (at === null) return false;
  const age = now - at;
  if (age < -CONTACT_SKEW_MS) return false;
  return Math.max(age, 0) <= s.contactStaleAfterS * 1000;
}

/** `connectivityUpdatedAt` in ms, or null. */
export function commandClockAt(s: Pick<LockSnapshot, "connectivityUpdatedAt">): number | null {
  if (s.connectivityUpdatedAt === null) return null;
  const t = Date.parse(s.connectivityUpdatedAt);
  return Number.isNaN(t) ? null : t;
}

/** G3: the snapshot shows a requested state, but the lock has not been in contact since that request. */
export function awaitingContact(lock: Pick<LockView, "requestedAfter">, s: LockSnapshot): boolean {
  const state = reportedTarget(s);
  const after = state === null ? undefined : lock.requestedAfter[state];
  if (after === undefined) return false;
  const at = commandClockAt(s);
  return at === null || at <= after;
}

/** The locked/unlocked value a snapshot reports, for `lastKnownTarget`. */
export function reportedTarget(s: LockSnapshot): TargetState | null {
  if (s.lockState === "locked") return "secured";
  if (s.lockState === "unlocked") return "unsecured";
  return null;
}

/**
 * The next moment at which `evaluate` could give a different answer with no
 * new input: the fetch-stale boundary, the contact-stale boundary, or the end
 * of a future-skew window. Null if nothing is pending.
 */
export function nextBoundary(lock: LockView, global: GlobalView, now: number): number | null {
  const candidates: number[] = [];
  if (lock.appliedAt !== null) candidates.push(lock.appliedAt + global.fetchStaleAfterMs + 1);
  const s = lock.snapshot;
  const at = s === null ? null : contactTime(s);
  if (s !== null && at !== null) {
    candidates.push(at - CONTACT_SKEW_MS); // a future contact time becomes acceptable
    candidates.push(at + s.contactStaleAfterS * 1000 + 1);
  }
  const future = candidates.filter((t) => t > now);
  return future.length === 0 ? null : Math.min(...future);
}
