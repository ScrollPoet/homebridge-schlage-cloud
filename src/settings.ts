/**
 * Plugin configuration (plan §8): parse, validate and clamp the platform
 * block from Homebridge's config.
 *
 * The username and password are handed to the `Redactor` before this
 * function returns anything, so no later log line can carry them, and they
 * never appear in a warning or error produced here. Warnings name the field,
 * never its value.
 *
 * Numeric limits here must match `config.schema.json`; test/schema.test.ts
 * keeps the two in step.
 */
import type { Redactor } from "./redact.js";

export const POLL_INTERVAL_S = { min: 30, max: 120, fallback: 30 } as const;
export const LOW_BATTERY_PERCENT = { min: 5, max: 50, fallback: 20 } as const;
export const DEFAULT_NAME = "Schlage";

export interface Settings {
  name: string;
  username: string;
  password: string;
  pollIntervalS: number;
  lowBatteryThreshold: number;
  /**
   * Unlock from HomeKit (M5b, decision E8/F2). True only when the config has
   * `disableUnlock: false`, the boolean. Missing, null, true or anything
   * else keeps unlock refused. Positive, so no code handles a double negative.
   */
  unlockEnabled: boolean;
  includeHomeKitModeLocks: boolean;
  debugLogging: boolean;
  pythonPath: string | undefined;
}

export type SettingsResult =
  | { ok: true; settings: Settings; warnings: string[] }
  | { ok: false; error: string; warnings: string[] };

export const MISSING_CREDENTIALS =
  "Schlage username or password is not set. Enter them in the plugin settings in the Homebridge UI. The plugin will not start until then.";

export function parseSettings(raw: Readonly<Record<string, unknown>>, redactor: Redactor): SettingsResult {
  const warnings: string[] = [];

  // Secrets first, before anything else can produce text.
  const usernameRaw = raw.username;
  const passwordRaw = raw.password;
  redactor.addSecret(usernameRaw);
  if (typeof usernameRaw === "string") redactor.addSecret(usernameRaw.trim());
  redactor.addSecret(passwordRaw);

  const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : DEFAULT_NAME;
  const pollIntervalS = intInRange(raw.pollInterval, "pollInterval", POLL_INTERVAL_S, "s", warnings);
  const lowBatteryThreshold = intInRange(raw.lowBatteryThreshold, "lowBatteryThreshold", LOW_BATTERY_PERCENT, "%", warnings);
  const unlockEnabled = unlockSetting(raw.disableUnlock, warnings);
  const includeHomeKitModeLocks = bool(raw.includeHomeKitModeLocks, "includeHomeKitModeLocks", warnings);
  const debugLogging = bool(raw.debugLogging, "debugLogging", warnings);

  let pythonPath: string | undefined;
  if (raw.pythonPath !== undefined && raw.pythonPath !== null && raw.pythonPath !== "") {
    if (typeof raw.pythonPath === "string") {
      pythonPath = raw.pythonPath.trim() || undefined;
    } else {
      warnings.push("Config: pythonPath is not text; ignoring it.");
    }
  }

  const username = typeof usernameRaw === "string" ? usernameRaw.trim() : "";
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  if (username === "" || password === "") {
    return { ok: false, error: MISSING_CREDENTIALS, warnings };
  }

  return {
    ok: true,
    settings: {
      name, username, password, pollIntervalS, lowBatteryThreshold,
      unlockEnabled, includeHomeKitModeLocks, debugLogging, pythonPath,
    },
    warnings,
  };
}

function intInRange(
  value: unknown,
  field: string,
  range: { min: number; max: number; fallback: number },
  unit: string,
  warnings: string[],
): number {
  if (value === undefined || value === null || value === "") return range.fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    warnings.push(`Config: ${field} is not a number; using ${range.fallback} ${unit}.`);
    return range.fallback;
  }
  const n = Math.round(value);
  if (n < range.min || n > range.max) {
    const clamped = Math.min(Math.max(n, range.min), range.max);
    warnings.push(`Config: ${field} must be ${range.min}-${range.max} ${unit}; using ${clamped} ${unit}.`);
    return clamped;
  }
  return n;
}

export const UNLOCK_NOT_BOOLEAN = "Config: disableUnlock is not true or false; unlock stays off.";

/**
 * `disableUnlock` fails closed (E8, F2): only the boolean `false` enables
 * unlock. Every other value refuses it; a value that is neither missing nor
 * a boolean also warns (the value itself is never logged).
 */
function unlockSetting(value: unknown, warnings: string[]): boolean {
  if (value === false) return true;
  if (value === undefined || value === null || value === true) return false;
  warnings.push(UNLOCK_NOT_BOOLEAN);
  return false;
}

/** The other booleans fail toward false, which is their safe value. */
function bool(value: unknown, field: string, warnings: string[]): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  warnings.push(`Config: ${field} is not true or false; using false.`);
  return false;
}

/** Fetch freshness (plan §6): a read older than this makes every lock unavailable. */
export function fetchStaleAfterMs(pollIntervalS: number): number {
  return Math.min(Math.max(3 * pollIntervalS, 120), 300) * 1000;
}
