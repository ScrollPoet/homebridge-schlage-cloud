/**
 * Identifiers derived from a lock's cloud device id.
 *
 * These schemes are frozen in docs/identifiers.md. Changing any prefix or
 * length breaks HomeKit rooms and automations (accessory UUID), the serial
 * number HomeKit shows, or the correlation of old log lines (log id).
 *
 * None of these values can be turned back into the device id.
 */
import { createHash } from "node:crypto";

export const PACKAGE_NAME = "homebridge-schlage-cloud";
export const PLATFORM_ALIAS = "SchlageCloud";

/** Directory under Homebridge's storage path that holds everything this plugin writes. */
export const STORAGE_SUBDIR = "schlage-cloud";

const LOG_ID_PREFIX = "homebridge-schlage-cloud:";
const SERIAL_PREFIX = "homebridge-schlage-cloud:serial:";
const ACCESSORY_UUID_PREFIX = "homebridge-schlage-cloud:lock:";

/** Hex characters of the log id (48 bits). Must match python/schlage_helper/redact.py. */
export const LOG_ID_HEX = 12;
/** Hex characters of the serial number (64 bits, D13). */
export const SERIAL_HEX = 16;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** `lock#` + 12 lowercase hex. The same value the helper writes in its own logs. */
export function logId(deviceId: string): string {
  return "lock#" + sha256Hex(LOG_ID_PREFIX + deviceId).slice(0, LOG_ID_HEX);
}

/** The SerialNumber characteristic: 16 lowercase hex. */
export function serialNumber(deviceId: string): string {
  return sha256Hex(SERIAL_PREFIX + deviceId).slice(0, SERIAL_HEX);
}

/**
 * The string passed to `api.hap.uuid.generate()` to make the accessory UUID.
 * The UUID itself comes from HAP-NodeJS, so this module never computes it.
 */
export function accessoryUuidSeed(deviceId: string): string {
  return ACCESSORY_UUID_PREFIX + deviceId;
}
