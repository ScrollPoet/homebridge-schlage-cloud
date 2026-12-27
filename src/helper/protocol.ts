/**
 * Protocol v1 between the plugin and the Python helper (docs/protocol.md).
 *
 * This module only encodes requests and validates responses. It does no I/O.
 *
 * The helper ships with the plugin, so a response that does not match the
 * documented shape is a bug, not something to guess around. Two failure
 * levels are kept apart:
 *   - `FramingError`: a stdout line that is not a JSON object with a usable
 *     `id`/`ok`. The stream can no longer be trusted, so the supervisor
 *     restarts the helper.
 *   - `ResponseShapeError`: a well-framed response whose result or error
 *     does not validate. Only that request fails (`local`/`bad_response`);
 *     the stream is still in step.
 * Neither error carries any text from the line itself.
 */

export const PROTOCOL_VERSION = 1;
/** Request lines longer than this are rejected by the helper (`line_too_long`). */
export const MAX_LINE_BYTES = 64 * 1024;

// ---------------------------------------------------------------- enums

export const LOCK_STATES = ["locked", "unlocked", "jammed", "unknown"] as const;
export const FAMILIES = [
  "encode", "encode_plus", "encode_lever", "arrive", "sense_pro", "selene", "sense", "adapter", "unknown",
] as const;
export const MATURITIES = ["standard", "experimental", "read_only", "unsupported"] as const;
export const TRANSPORT_CLASSES = [
  "wifi", "ble", "generation_form", "family_form", "sense_bridge", "adapter", "unknown",
] as const;
export const COMMAND_POLICIES = ["eligible", "not_allowlisted", "refused", "read_only", "not_a_lock"] as const;
export const BATTERY_LOW_STATES = ["normal", "low", "critical", "unknown"] as const;
export const OPERATING_MODES = ["schlage", "homekit", "simultaneous", "unknown", "not_reported"] as const;
export const DOOR_STATES = ["open", "closed", "faulty", "unknown", "not_reported"] as const;
/** `cloud_query`: the cloud queried the lock and nobody acted (Node keeps the previous kind; E7). */
export const ACTION_KINDS = [
  "thumbturn", "keypad", "remote", "nfc", "one_touch", "auto_lock", "cloud_query", "unknown",
] as const;
export const CONTACT_SOURCES = ["lastTalkedTime", "connectivityUpdated", "none"] as const;
export const SET_LOCKED_OUTCOMES = ["refused", "already", "accepted"] as const;
export const REFUSAL_REASONS = [
  "missing_from_list", "ble_transport", "not_a_lock", "read_only_type", "not_allowlisted",
  "unlock_not_allowed", "disconnected", "operating_mode", "no_contact_time",
  "contact_threshold_uncalibrated", "contact_stale", "jammed", "unlock_expired",
] as const;
/** Error kinds the helper reports. Node adds `local` for its own failures. */
export const HELPER_ERROR_KINDS = [
  "auth_rejected", "auth_action_required", "auth_unsupported", "session_expired", "forbidden",
  "not_found", "conflict", "cloud_client", "rate_limited", "cloud", "dns", "timeout", "network",
  "internal", "protocol", "backend_unavailable",
] as const;

export type LockState = (typeof LOCK_STATES)[number];
export type Family = (typeof FAMILIES)[number];
export type Maturity = (typeof MATURITIES)[number];
export type TransportClass = (typeof TRANSPORT_CLASSES)[number];
export type CommandPolicy = (typeof COMMAND_POLICIES)[number];
export type BatteryLow = (typeof BATTERY_LOW_STATES)[number];
export type OperatingMode = (typeof OPERATING_MODES)[number];
export type DoorState = (typeof DOOR_STATES)[number];
export type ActionKind = (typeof ACTION_KINDS)[number];
export type ContactSource = (typeof CONTACT_SOURCES)[number];
export type SetLockedOutcome = (typeof SET_LOCKED_OUTCOMES)[number];
export type RefusalReason = (typeof REFUSAL_REASONS)[number];
export type HelperErrorKind = (typeof HELPER_ERROR_KINDS)[number];

// ---------------------------------------------------------------- shapes

export interface LockSnapshot {
  deviceId: string;
  name: string;
  modelName: string;
  deviceType: string;
  family: Family;
  maturity: Maturity;
  transportClass: TransportClass;
  commandPolicy: CommandPolicy;
  documentedType: boolean;
  connected: boolean;
  lockState: LockState;
  batteryLevel: number | null;
  batteryLow: BatteryLow;
  operatingMode: OperatingMode;
  doorState: DoorState;
  firmwareVersion: string | null;
  lastActionKind: ActionKind;
  lastContactAt: string | null;
  contactSource: ContactSource;
  contactStaleAfterS: number;
  /** The command clock (E1): diagnostics `connectivityUpdated`, or null. */
  connectivityUpdatedAt: string | null;
  fetchedAt: string;
  fetchSeq: number;
}

export interface HelloResult {
  protocol: number;
  helperVersion: string;
  python: string;
  backend: "available" | "unavailable";
  pyschlage: string | null;
  loginCount: number;
  /** The helper was started with `--unlock-enabled` (M5b, F1). */
  unlockEnabled: boolean;
}

export interface ListLocksResult {
  locks: LockSnapshot[];
  skipped: number;
  fetchSeq: number;
  /** The helper's clock minus the HTTP `Date` of the reply, in seconds; null if unknown. For log lines only. */
  clockSkewS: number | null;
}

export type SetLockedResult =
  | { outcome: "refused"; reason: RefusalReason; fetchSeq: number }
  | { outcome: "already"; snapshot: LockSnapshot; fetchSeq: number }
  | { outcome: "accepted"; preConnectivityUpdatedAt: string; preSnapshot: LockSnapshot; fetchSeq: number };

export type EmptyResult = Record<string, never>;

export interface HelperError {
  kind: HelperErrorKind;
  subkind: string | null;
  httpStatus: number | null;
  excType: string | null;
  /** Fixed text chosen by the helper per kind. Still redacted before logging. */
  message: string;
}

export interface SetLockedParams {
  deviceId: string;
  locked: boolean;
  allowUnlock: boolean;
  /** Lock requests only (G1): an earlier unlock may still land, so write even if the lock reads locked. */
  unlockUnresolved: boolean;
  /** Unlock requests only (G2): the helper must not start the write after this time (ms since the epoch). */
  sendBy: number | null;
}

export interface MethodMap {
  hello: { params: EmptyResult; result: HelloResult };
  login: { params: { username: string; password: string }; result: EmptyResult };
  list_locks: { params: EmptyResult; result: ListLocksResult };
  set_locked: { params: SetLockedParams; result: SetLockedResult };
  shutdown: { params: EmptyResult; result: EmptyResult };
}
export type Method = keyof MethodMap;
export type Worker = "main" | "read" | "command";

export const METHOD_WORKER: Readonly<Record<Method, Worker>> = {
  hello: "main",
  login: "read",
  list_locks: "read",
  set_locked: "command",
  shutdown: "main",
};

/** Methods whose params are never logged, not even their names. */
export const SENSITIVE_METHODS: ReadonlySet<Method> = new Set<Method>(["login"]);

/** A framed response, before its result or error has been validated. */
export type FramedResponse =
  | { id: number | string | null; ok: true; result: unknown }
  | { id: number | string | null; ok: false; error: unknown; writeAttempted?: unknown };

// ---------------------------------------------------------------- errors

export class FramingError extends Error {
  constructor(readonly reason: "not_json" | "not_object" | "bad_id" | "bad_ok" | "bad_fields" | "too_long") {
    super(`helper stdout framing error: ${reason}`);
    this.name = "FramingError";
  }
}

export class ResponseShapeError extends Error {
  /** `path` names the offending field (e.g. `locks[0].lockState`), never its value. */
  constructor(readonly path: string) {
    super(`helper response failed validation at ${path}`);
    this.name = "ResponseShapeError";
  }
}

export class RequestTooLargeError extends Error {
  constructor(readonly method: Method) {
    super(`request for ${method} exceeds ${MAX_LINE_BYTES} bytes`);
    this.name = "RequestTooLargeError";
  }
}

// ---------------------------------------------------------------- encoding

/** Node always uses integer ids; the helper also accepts short strings. */
export function encodeRequest<M extends Method>(id: number, method: M, params: MethodMap[M]["params"]): string {
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new RangeError("request id must be a non-negative safe integer");
  }
  const body = Object.keys(params).length === 0 ? { id, method } : { id, method, params };
  const line = JSON.stringify(body) + "\n";
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    throw new RequestTooLargeError(method);
  }
  return line;
}

// ---------------------------------------------------------------- framing

/** Longest stdout line accepted. Snapshots for a handful of locks fit easily. */
export const MAX_RESPONSE_LINE_BYTES = 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const validId = (v: unknown): v is number | string | null =>
  v === null ||
  (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ||
  (typeof v === "string" && v.length > 0 && v.length <= 64);

/** Parse one stdout line. Throws `FramingError` if the stream is no longer trustworthy. */
export function frameResponse(line: string): FramedResponse {
  if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_LINE_BYTES) {
    throw new FramingError("too_long");
  }
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    throw new FramingError("not_json");
  }
  if (!isObject(obj)) throw new FramingError("not_object");
  if (!validId(obj.id)) throw new FramingError("bad_id");
  if (obj.ok === true) {
    if (!sameKeys(obj, ["id", "ok", "result"])) throw new FramingError("bad_fields");
    return { id: obj.id, ok: true, result: obj.result };
  }
  if (obj.ok === false) {
    const allowed = "writeAttempted" in obj ? ["id", "ok", "error", "writeAttempted"] : ["id", "ok", "error"];
    if (!sameKeys(obj, allowed)) throw new FramingError("bad_fields");
    return { id: obj.id, ok: false, error: obj.error, writeAttempted: obj.writeAttempted };
  }
  throw new FramingError("bad_ok");
}

function sameKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

// ---------------------------------------------------------------- validation

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

class V {
  constructor(private readonly obj: Record<string, unknown>, private readonly path: string) {}

  static object(value: unknown, path: string, keys: readonly string[]): V {
    if (!isObject(value) || !sameKeys(value, keys)) throw new ResponseShapeError(path);
    return new V(value, path);
  }

  private at(key: string): string {
    return this.path ? `${this.path}.${key}` : key;
  }

  str(key: string, max: number, opts: { nonEmpty?: boolean } = {}): string {
    const v = this.obj[key];
    if (typeof v !== "string" || v.length > max || (opts.nonEmpty === true && v.length === 0)) {
      throw new ResponseShapeError(this.at(key));
    }
    return v;
  }

  strOrNull(key: string, max: number): string | null {
    return this.obj[key] === null ? null : this.str(key, max);
  }

  bool(key: string): boolean {
    const v = this.obj[key];
    if (typeof v !== "boolean") throw new ResponseShapeError(this.at(key));
    return v;
  }

  int(key: string, min: number, max: number): number {
    const v = this.obj[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
      throw new ResponseShapeError(this.at(key));
    }
    return v;
  }

  intOrNull(key: string, min: number, max: number): number | null {
    return this.obj[key] === null ? null : this.int(key, min, max);
  }

  oneOf<T extends string>(key: string, values: readonly T[]): T {
    const v = this.obj[key];
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
      throw new ResponseShapeError(this.at(key));
    }
    return v as T;
  }

  iso(key: string): string {
    const v = this.str(key, 32);
    if (!ISO_UTC.test(v) || Number.isNaN(Date.parse(v))) throw new ResponseShapeError(this.at(key));
    return v;
  }

  isoOrNull(key: string): string | null {
    return this.obj[key] === null ? null : this.iso(key);
  }

  raw(key: string): unknown {
    return this.obj[key];
  }

  child(key: string): string {
    return this.at(key);
  }
}

export const SNAPSHOT_FIELDS = [
  "deviceId", "name", "modelName", "deviceType", "family", "maturity", "transportClass", "commandPolicy",
  "documentedType", "connected", "lockState", "batteryLevel", "batteryLow", "operatingMode", "doorState",
  "firmwareVersion", "lastActionKind", "lastContactAt", "contactSource", "contactStaleAfterS",
  "connectivityUpdatedAt", "fetchedAt", "fetchSeq",
] as const satisfies readonly (keyof LockSnapshot)[];

const MAX_SEQ = Number.MAX_SAFE_INTEGER;

export function validateSnapshot(value: unknown, path: string): LockSnapshot {
  const v = V.object(value, path, SNAPSHOT_FIELDS);
  return {
    deviceId: v.str("deviceId", 256, { nonEmpty: true }),
    name: v.str("name", 200),
    modelName: v.str("modelName", 64),
    deviceType: v.str("deviceType", 64),
    family: v.oneOf("family", FAMILIES),
    maturity: v.oneOf("maturity", MATURITIES),
    transportClass: v.oneOf("transportClass", TRANSPORT_CLASSES),
    commandPolicy: v.oneOf("commandPolicy", COMMAND_POLICIES),
    documentedType: v.bool("documentedType"),
    connected: v.bool("connected"),
    lockState: v.oneOf("lockState", LOCK_STATES),
    batteryLevel: v.intOrNull("batteryLevel", 0, 100),
    batteryLow: v.oneOf("batteryLow", BATTERY_LOW_STATES),
    operatingMode: v.oneOf("operatingMode", OPERATING_MODES),
    doorState: v.oneOf("doorState", DOOR_STATES),
    firmwareVersion: v.strOrNull("firmwareVersion", 64),
    lastActionKind: v.oneOf("lastActionKind", ACTION_KINDS),
    lastContactAt: v.isoOrNull("lastContactAt"),
    contactSource: v.oneOf("contactSource", CONTACT_SOURCES),
    contactStaleAfterS: v.int("contactStaleAfterS", 1, 10 * 24 * 3600),
    connectivityUpdatedAt: v.isoOrNull("connectivityUpdatedAt"),
    fetchedAt: v.iso("fetchedAt"),
    fetchSeq: v.int("fetchSeq", 1, MAX_SEQ),
  };
}

function validateHello(value: unknown): HelloResult {
  const v = V.object(value, "result", ["protocol", "helperVersion", "python", "backend", "pyschlage", "loginCount", "unlockEnabled"]);
  return {
    protocol: v.int("protocol", 1, 1000),
    helperVersion: v.str("helperVersion", 64, { nonEmpty: true }),
    python: v.str("python", 64, { nonEmpty: true }),
    backend: v.oneOf("backend", ["available", "unavailable"] as const),
    pyschlage: v.strOrNull("pyschlage", 64),
    loginCount: v.int("loginCount", 0, MAX_SEQ),
    unlockEnabled: v.bool("unlockEnabled"),
  };
}

/** Any two dates Python can represent are closer than this. */
const MAX_SKEW_S = 1e12;

function validateListLocks(value: unknown): ListLocksResult {
  const v = V.object(value, "result", ["locks", "skipped", "fetchSeq", "clockSkewS"]);
  const fetchSeq = v.int("fetchSeq", 1, MAX_SEQ);
  const raw = v.raw("locks");
  if (!Array.isArray(raw) || raw.length > 64) throw new ResponseShapeError(v.child("locks"));
  const locks = raw.map((s, i) => validateSnapshot(s, `result.locks[${i}]`));
  locks.forEach((s, i) => {
    if (s.fetchSeq !== fetchSeq) throw new ResponseShapeError(`result.locks[${i}].fetchSeq`);
  });
  return { locks, skipped: v.int("skipped", 0, 1000), fetchSeq, clockSkewS: v.intOrNull("clockSkewS", -MAX_SKEW_S, MAX_SKEW_S) };
}

function validateSetLocked(value: unknown): SetLockedResult {
  if (!isObject(value)) throw new ResponseShapeError("result");
  switch (value.outcome) {
    case "refused": {
      const v = V.object(value, "result", ["outcome", "reason", "fetchSeq"]);
      return { outcome: "refused", reason: v.oneOf("reason", REFUSAL_REASONS), fetchSeq: v.int("fetchSeq", 1, MAX_SEQ) };
    }
    case "already": {
      const v = V.object(value, "result", ["outcome", "snapshot", "fetchSeq"]);
      const fetchSeq = v.int("fetchSeq", 1, MAX_SEQ);
      const snapshot = validateSnapshot(v.raw("snapshot"), "result.snapshot");
      if (snapshot.fetchSeq !== fetchSeq) throw new ResponseShapeError("result.snapshot.fetchSeq");
      return { outcome: "already", snapshot, fetchSeq };
    }
    case "accepted": {
      const v = V.object(value, "result", ["outcome", "preConnectivityUpdatedAt", "preSnapshot", "fetchSeq"]);
      const fetchSeq = v.int("fetchSeq", 1, MAX_SEQ);
      const preSnapshot = validateSnapshot(v.raw("preSnapshot"), "result.preSnapshot");
      if (preSnapshot.fetchSeq !== fetchSeq) throw new ResponseShapeError("result.preSnapshot.fetchSeq");
      // The helper only writes after the pre-write check found a command clock,
      // so a missing or mismatched value is a bug, not a state to confirm against.
      const preConnectivityUpdatedAt = v.iso("preConnectivityUpdatedAt");
      if (preSnapshot.connectivityUpdatedAt !== preConnectivityUpdatedAt) {
        throw new ResponseShapeError("result.preConnectivityUpdatedAt");
      }
      return { outcome: "accepted", preConnectivityUpdatedAt, preSnapshot, fetchSeq };
    }
    default:
      throw new ResponseShapeError("result.outcome");
  }
}

function validateEmpty(value: unknown): EmptyResult {
  V.object(value, "result", []);
  return {};
}

const RESULT_VALIDATORS: { [M in Method]: (value: unknown) => MethodMap[M]["result"] } = {
  hello: validateHello,
  login: validateEmpty,
  list_locks: validateListLocks,
  set_locked: validateSetLocked,
  shutdown: validateEmpty,
};

export function validateResult<M extends Method>(method: M, value: unknown): MethodMap[M]["result"] {
  return RESULT_VALIDATORS[method](value);
}

export function validateError(value: unknown): HelperError {
  const v = V.object(value, "error", ["kind", "subkind", "httpStatus", "excType", "message"]);
  return {
    kind: v.oneOf("kind", HELPER_ERROR_KINDS),
    subkind: v.strOrNull("subkind", 64),
    httpStatus: v.intOrNull("httpStatus", 100, 599),
    excType: v.strOrNull("excType", 200),
    message: v.str("message", 200),
  };
}

/**
 * `writeAttempted` is required on set_locked errors and forbidden elsewhere.
 * Exception: a `protocol` error (bad params, `worker_busy`) is answered by the
 * helper's main thread before any worker runs, so it carries no flag and
 * nothing was written; it reads as `false`.
 */
export function validateWriteAttempted(method: Method, kind: HelperErrorKind, value: unknown): boolean | undefined {
  if (method === "set_locked") {
    if (kind === "protocol" && value === undefined) return false;
    if (typeof value !== "boolean") throw new ResponseShapeError("writeAttempted");
    return value;
  }
  if (value !== undefined) throw new ResponseShapeError("writeAttempted");
  return undefined;
}
