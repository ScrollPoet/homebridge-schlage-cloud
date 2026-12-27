/**
 * The lock registry (plan §4, D9, decision C5).
 *
 * | List result                               | Effect                                                     |
 * |-------------------------------------------|------------------------------------------------------------|
 * | failed                                    | (not seen here) nothing changes; freshness decays          |
 * | empty, with known locks                   | one warning; nothing changes; freshness decays (C5)        |
 * | no usable lock, and none known            | one warning per run, unless another line already says why  |
 * | new lock                                  | registered, unless in HomeKit mode and not opted in        |
 * | entry that is not a lock                  | skipped                                                    |
 * | known lock present                        | snapshot applied (through FetchOrder), lastSeenAt updated  |
 * | known lock missing from a non-empty list  | unavailable at once                                        |
 * | the same, but the list has a bad record   | nothing changes; freshness decays: it may be that record   |
 * | known lock switched to HomeKit mode       | same as missing                                            |
 * | missing ≥ 24 h by lastSeenAt              | warning with removal instructions, again every 24 h        |
 *
 * The plugin never unregisters an accessory: removal is the user's action.
 * Absence is judged only from successful, non-empty lists, so a cloud outage
 * never counts towards the 24 hours.
 *
 * Every applied snapshot also updates the lock's remembered action kind
 * (E7): a `cloud_query` (the cloud talked to the lock, nobody acted) keeps the
 * previous kind while the state is unchanged, and reads `unknown` when it
 * comes with a state change, because the event itself was missed.
 *
 * Accessory context holds only `{deviceId, family, transportClass,
 * lastSeenAt}`. The device id never reaches a log line: locks appear as
 * `lock#<id>`, and every device id is added to the Redactor as well.
 */
import { supportNotice } from "./commandSupport.js";
import type { FetchOrder } from "./helper/fetchOrder.js";
import type { ActionKind, ListLocksResult, LockSnapshot, RefusalReason } from "./helper/protocol.js";
import { logId } from "./ids.js";
import type { Logger } from "./logger.js";
import type { Redactor } from "./redact.js";
import { awaitingContact, reportedTarget, type LockView } from "./stateMapping.js";

export const MISSING_WARN_MS = 24 * 60 * 60_000;
/** lastSeenAt is written back to the accessory cache at most this often. */
export const PERSIST_SEEN_MS = 60 * 60_000;
export const FALLBACK_NAME = "Schlage Lock";

export interface LockContext {
  deviceId: string;
  family: string;
  transportClass: string;
  lastSeenAt: number | null;
}

export interface LockRecord extends LockView {
  readonly deviceId: string;
  readonly logId: string;
  /** The accessory's live context object: changes here are what Homebridge caches. */
  readonly context: LockContext;
  missingWarnedAt: number | null;
  persistedSeenAt: number | null;
  cloudName: string | null;
  /** The last real action kind (never `cloud_query`), for log lines. */
  actionKind: ActionKind;
}

export interface ApplyOutcome {
  /** New locks to register as accessories. Their records already exist. */
  added: LockSnapshot[];
  /** Locks whose context changed enough to be written to the accessory cache. */
  persist: LockRecord[];
}

export interface DiscoveryOptions {
  log: Logger;
  redactor: Redactor;
  includeHomeKitModeLocks: boolean;
  fetchOrder: () => FetchOrder;
  now?: () => number;
}

const HOMEKIT_MODES = new Set(["homekit", "simultaneous"]);

export class Discovery {
  private readonly records = new Map<string, LockRecord>();
  private readonly now: () => number;
  private readonly skippedHomeKit = new Set<string>();
  private readonly skippedNotLock = new Set<string>();
  /** Per lock, the policy and type last checked for a support notice in this run. */
  private readonly noticed = new Map<string, string>();
  private emptyWarned = false;
  private noLocksWarned = false;
  private lastSkipped = 0;

  constructor(private readonly opts: DiscoveryOptions) {
    this.now = opts.now ?? Date.now;
  }

  all(): LockRecord[] {
    return [...this.records.values()];
  }

  get(deviceId: string): LockRecord | undefined {
    return this.records.get(deviceId);
  }

  /**
   * Adopt a cached accessory's context object. Returns null if the context is
   * not one this plugin wrote; the caller leaves that accessory alone.
   */
  restore(context: unknown): LockRecord | null {
    if (!isLockContext(context)) return null;
    if (this.records.has(context.deviceId)) return null;
    this.opts.redactor.addSecret(context.deviceId);
    const rec = newRecord(context);
    rec.persistedSeenAt = context.lastSeenAt;
    this.records.set(context.deviceId, rec);
    return rec;
  }

  /** Create the record and context for a lock seen for the first time. */
  private adopt(s: LockSnapshot): LockRecord {
    const context: LockContext = { deviceId: s.deviceId, family: s.family, transportClass: s.transportClass, lastSeenAt: null };
    const rec = newRecord(context);
    this.records.set(s.deviceId, rec);
    return rec;
  }

  applyList(result: ListLocksResult, generation: number): ApplyOutcome {
    const out: ApplyOutcome = { added: [], persist: [] };
    const log = this.opts.log;
    const now = this.now();

    if (result.skipped !== this.lastSkipped) {
      this.lastSkipped = result.skipped;
      if (result.skipped > 0) log.warn(`The Schlage cloud listed ${result.skipped} lock(s) with incomplete data; they are skipped.`);
    }

    if (result.locks.length === 0) {
      if (this.records.size > 0 && !this.emptyWarned) {
        this.emptyWarned = true;
        log.warn(
          `The Schlage cloud returned no locks. Keeping the ${this.records.size} known lock(s) as they are; ` +
            "they show No Response until a read lists them again. Nothing is removed.",
        );
      }
      this.warnNoLocks();
      return out;
    }
    if (this.emptyWarned) {
      this.emptyWarned = false;
      log.info("The Schlage cloud lists locks again.");
    }

    const listed = new Set<string>();
    for (const s of result.locks) {
      this.opts.redactor.addSecret(s.deviceId);
      const id = logId(s.deviceId);
      if (s.commandPolicy === "not_a_lock") {
        if (!this.skippedNotLock.has(s.deviceId)) {
          this.skippedNotLock.add(s.deviceId);
          log.debug(`Skipping ${id}: the cloud lists it, but it is not a lock (${s.deviceType}).`);
        }
        continue;
      }
      const homeKitMode = HOMEKIT_MODES.has(s.operatingMode) && !this.opts.includeHomeKitModeLocks;
      let rec = this.records.get(s.deviceId);
      if (rec === undefined) {
        if (homeKitMode) {
          if (!this.skippedHomeKit.has(s.deviceId)) {
            this.skippedHomeKit.add(s.deviceId);
            log.info(
              `Skipping ${id}: it is in native HomeKit mode, so HomeKit already controls it. ` +
                "Turn on 'Include locks paired directly with HomeKit' to show it here read-only.",
            );
          }
          continue;
        }
        rec = this.adopt(s);
        out.added.push(s);
        log.info(`Found new lock ${id} (${s.family}, ${s.deviceType}).`);
      }
      listed.add(s.deviceId);

      if (homeKitMode) {
        if (!this.opts.fetchOrder().accept(generation, s.deviceId, s.fetchSeq)) continue;
        if (rec.presence !== "homekit_mode") {
          rec.presence = "homekit_mode";
          log.warn(`${id} switched to native HomeKit mode; it shows No Response here. The accessory is kept.`);
        }
        continue;
      }
      if (!this.applyFresh(rec, s, generation, now)) continue;
      this.noteSupport(rec, s);

      const changed = rec.context.family !== s.family || rec.context.transportClass !== s.transportClass;
      rec.context.family = s.family;
      rec.context.transportClass = s.transportClass;
      rec.context.lastSeenAt = now;
      if (changed || rec.persistedSeenAt === null || now - rec.persistedSeenAt >= PERSIST_SEEN_MS) {
        rec.persistedSeenAt = now;
        if (!out.added.some((a) => a.deviceId === s.deviceId)) out.persist.push(rec);
      }
    }

    // A record the helper could not read may be a known lock: no lock is judged
    // missing by such a list. It shows No Response once its data is too old.
    if (result.skipped > 0) return out;
    for (const rec of this.records.values()) {
      if (listed.has(rec.deviceId)) continue;
      if (!this.opts.fetchOrder().accept(generation, rec.deviceId, result.fetchSeq)) continue;
      this.markMissing(rec);
    }
    this.warnLongMissing(now);
    this.warnNoLocks();
    return out;
  }

  /** A successful read left the plugin without any lock, and no other visible line says why. */
  private warnNoLocks(): void {
    if (this.noLocksWarned || this.records.size > 0 || this.skippedHomeKit.size > 0 || this.lastSkipped > 0) return;
    this.noLocksWarned = true;
    this.opts.log.warn(
      "Signed in, but this Schlage account lists no locks. Check that the plugin uses the account that owns the lock. " +
        "A lock added directly to Apple Home may not be listed by the Schlage cloud.",
    );
  }

  /**
   * Apply the snapshot a `set_locked` result carries (`already`, or the
   * pre-write read of `accepted`): a real fresh read of one lock. Only for a
   * known lock that is not in HomeKit mode; FetchOrder still decides.
   */
  applyCommandSnapshot(s: LockSnapshot, generation: number): boolean {
    const rec = this.records.get(s.deviceId);
    if (rec === undefined) return false;
    if (HOMEKIT_MODES.has(s.operatingMode) && !this.opts.includeHomeKitModeLocks) return false;
    return this.applyFresh(rec, s, generation, this.now());
  }

  /**
   * A `set_locked` refusal is a fresh read too. If it found the lock missing
   * or disconnected, stop showing the older state at once (No Response).
   */
  applyCommandRefusal(deviceId: string, reason: RefusalReason, generation: number, fetchSeq: number): void {
    const rec = this.records.get(deviceId);
    if (rec === undefined || (reason !== "missing_from_list" && reason !== "disconnected")) return;
    if (!this.opts.fetchOrder().accept(generation, deviceId, fetchSeq)) return;
    if (reason === "missing_from_list") this.markMissing(rec);
    else if (rec.snapshot !== null) rec.snapshot = { ...rec.snapshot, connected: false };
  }

  private markMissing(rec: LockRecord): void {
    if (rec.presence !== "present") return;
    rec.presence = "missing";
    this.opts.log.warn(`${rec.logId} is missing from the Schlage cloud's lock list; it shows No Response. The accessory is kept.`);
  }

  /** Say once per start, and again if the type or its policy changes, that a lock gets no commands. */
  private noteSupport(rec: LockRecord, s: LockSnapshot): void {
    const key = `${s.commandPolicy} ${s.deviceType}`;
    if (this.noticed.get(rec.deviceId) === key) return;
    this.noticed.set(rec.deviceId, key);
    const notice = supportNotice(s);
    if (notice !== null) this.opts.log[notice.level](`${rec.logId}: ${notice.text}`);
  }

  private applyFresh(rec: LockRecord, s: LockSnapshot, generation: number, now: number): boolean {
    const id = rec.logId;
    if (!this.opts.fetchOrder().accept(generation, s.deviceId, s.fetchSeq)) {
      this.opts.log.debug(`Dropped an older snapshot for ${id} (fetchSeq ${s.fetchSeq}).`);
      return false;
    }
    if (rec.presence !== "present") {
      this.opts.log.info(`${id} is listed by the Schlage cloud again.`);
      rec.presence = "present";
      rec.missingWarnedAt = null;
    }
    if (rec.cloudName !== null && rec.cloudName !== s.name) {
      this.opts.log.debug(`${id}: its name in the Schlage app changed. The HomeKit name is kept.`);
    }
    rec.actionKind = rememberedActionKind(rec.snapshot, rec.actionKind, s);
    rec.cloudName = s.name;
    rec.snapshot = s;
    rec.appliedAt = now;
    if (!awaitingContact(rec, s)) rec.lastKnownTarget = reportedTarget(s) ?? rec.lastKnownTarget;
    return true;
  }

  private warnLongMissing(now: number): void {
    for (const rec of this.records.values()) {
      if (rec.presence === "present") continue;
      const since = rec.context.lastSeenAt;
      if (since === null) {
        // Never seen as an eligible lock in any run: start the clock now.
        rec.context.lastSeenAt = now;
        continue;
      }
      if (now - since < MISSING_WARN_MS) continue;
      if (rec.missingWarnedAt !== null && now - rec.missingWarnedAt < MISSING_WARN_MS) continue;
      rec.missingWarnedAt = now;
      const hours = Math.floor((now - since) / 3_600_000);
      this.opts.log.warn(
        `${rec.logId} has not been listed by the Schlage cloud for ${hours} h. If it was removed from your Schlage account, ` +
          "remove its accessory in the Homebridge UI (Settings, remove a single cached accessory). The plugin never removes accessories itself.",
      );
    }
  }
}

function newRecord(context: LockContext): LockRecord {
  return {
    deviceId: context.deviceId,
    logId: logId(context.deviceId),
    context,
    snapshot: null,
    appliedAt: null,
    presence: "present",
    lastKnownTarget: null,
    requestedAfter: {},
    missingWarnedAt: null,
    persistedSeenAt: null,
    cloudName: null,
    actionKind: "unknown",
    command: null,
  };
}

/**
 * E7: a cloud query is not an action. It keeps the previous real kind while
 * the lock state is unchanged; with a state change the acting event was
 * missed, so the kind is unknown.
 */
export function rememberedActionKind(previous: LockSnapshot | null, kept: ActionKind, next: LockSnapshot): ActionKind {
  if (next.lastActionKind !== "cloud_query") return next.lastActionKind;
  if (previous !== null && previous.lockState === next.lockState) return kept;
  return "unknown";
}

export function isLockContext(value: unknown): value is LockContext {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.deviceId === "string" && c.deviceId.length > 0 && c.deviceId.length <= 256 &&
    typeof c.family === "string" && c.family.length <= 64 &&
    typeof c.transportClass === "string" && c.transportClass.length <= 64 &&
    (c.lastSeenAt === null || (typeof c.lastSeenAt === "number" && Number.isSafeInteger(c.lastSeenAt) && c.lastSeenAt >= 0))
  );
}

/** HAP-NodeJS's naming rule (util/checkName.js): start and end with a letter or number. */
const HOMEKIT_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}’'&!._:;()/,-]*[\p{L}\p{N}])?$/u;
const NAME_MAX = 64;

/** A name HomeKit accepts, made from the cloud name; the fallback if nothing usable is left. */
export function homeKitName(cloudName: string): string {
  let name = cloudName
    .replace(/[^\p{L}\p{N}\p{Zs}’'&!._:;()/,-]/gu, " ")
    .replace(/\p{Zs}+/gu, " ")
    .trim();
  if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX);
  name = name.replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+$/u, "");
  return HOMEKIT_NAME.test(name) ? name : FALLBACK_NAME;
}

/** An action kind as words for log lines. */
export function actionText(kind: ActionKind): string {
  switch (kind) {
    case "auto_lock": return "auto-lock";
    case "one_touch": return "one-touch";
    case "cloud_query": return "unknown"; // never stored; defensive
    default: return kind;
  }
}
