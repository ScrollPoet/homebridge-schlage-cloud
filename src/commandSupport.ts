/**
 * Log wording for locks that cannot be used fully: a device type that gets no
 * lock or unlock requests, or an account that does not own the lock. Wording
 * only: nothing here decides whether a request is sent.
 *
 * The device type is text from the cloud, and the log redactor does not strip
 * line breaks. So every function here is total: it never throws, and it prints
 * the type only when it is short and plain. Anything else gets generic wording.
 */
import type { LockSnapshot } from "./helper/protocol.js";
import { commandClockAt } from "./stateMapping.js";

export const ISSUES_URL = "https://github.com/ScrollPoet/homebridge-schlage-cloud/issues";

/** The longest documented devicetypeId has 11 characters. */
const PLAIN_TYPE = /^[A-Za-z0-9_-]{1,32}$/;

function named(deviceType: unknown, generic: string): string {
  return typeof deviceType === "string" && PLAIN_TYPE.test(deviceType) ? `device type ${deviceType}` : generic;
}

/** Why a request was refused, for "HomeKit … request refused: ". */
export function typeRefusal(deviceType: unknown): string {
  return `${named(deviceType, "this device type")} is not enabled for commands in this version. Nothing was sent.`;
}

/** The refusal for a lock out of contact, with the numbers it was judged by. */
export function staleContact(s: Pick<LockSnapshot, "connectivityUpdatedAt" | "contactStaleAfterS">, now: number): string {
  const hours = (ms: number): string => (ms / 3_600_000).toFixed(1);
  const at = commandClockAt(s);
  const last = at === null ? "no contact time reported"
    : at > now ? `last contact ${hours(at - now)} h in the future`
    : `last contact ${hours(now - at)} h ago`;
  return `the lock has not been in contact with the Schlage cloud recently (${last}; limit ${hours(s.contactStaleAfterS * 1000)} h).`;
}

export interface SupportNotice {
  level: "info" | "warn";
  text: string;
}

/**
 * The once-per-start notice for a lock that gets no commands, or null for an
 * eligible one. Only a known type that is waiting for evidence is a warning;
 * the others are read-only by design.
 */
export function supportNotice(s: Pick<LockSnapshot, "deviceType" | "commandPolicy" | "documentedType">): SupportNotice | null {
  const type = named(s.deviceType, "this lock's device type");
  const report = `To report this lock type: ${ISSUES_URL}`;
  switch (s.commandPolicy) {
    case "eligible":
      return null;
    case "not_allowlisted":
      return {
        level: "warn",
        text: `${type} is recognized, but this version does not send lock or unlock requests to this lock type. State and battery still work. ${report}`,
      };
    case "refused":
      return { level: "info", text: `${type} is a Bluetooth type. The plugin never sends lock or unlock requests to Bluetooth types.` };
    default:
      return s.documentedType === true
        ? { level: "info", text: `${type} is read-only in this version. No lock or unlock requests are sent to it.` }
        : { level: "info", text: `${type} is not recognized, so the lock is read-only. ${report}` };
  }
}

/**
 * What to add to a "No Response (disconnected)" line. A lock read through a
 * shared (guest) account has no battery level and no contact time, and never
 * reads as connected; an owner's offline lock should still have at least one.
 */
export function guestHint(s: Pick<LockSnapshot, "batteryLevel" | "lastContactAt"> | null): string {
  if (s === null || s.batteryLevel !== null || s.lastContactAt !== null) return "";
  return " The Schlage cloud does not report this lock as connected. Shared (guest) accounts never see this; use the account that owns the lock.";
}
