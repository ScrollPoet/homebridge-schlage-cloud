/** Typed synthetic snapshots for policy tests. */
import { validateSnapshot, type LockSnapshot } from "../../src/helper/protocol.js";
import { snapshot } from "./fixtures.js";

export const T0 = Date.parse("2026-01-01T00:00:00.000Z");

export function isoAt(ms: number): string {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

export function snap(overrides: Partial<Record<keyof LockSnapshot, unknown>> = {}): LockSnapshot {
  return validateSnapshot(snapshot(overrides as Record<string, unknown>), "test");
}
