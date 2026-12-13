import { describe, expect, it } from "vitest";
import { pluginLogger } from "../src/logger.js";
import { Redactor } from "../src/redact.js";
import { fetchStaleAfterMs, MISSING_CREDENTIALS, parseSettings } from "../src/settings.js";
import { RecordingLogger } from "./support/logger.js";

const USER = "synthetic.user@example.invalid";
const PASS = ["synthetic", "settings", "pw"].join("-");

describe("parseSettings", () => {
  it("accepts a minimal config and fills the fallbacks", () => {
    const r = parseSettings({ platform: "SchlageCloud", username: ` ${USER} `, password: ` ${PASS} ` }, new Redactor());
    expect(r).toEqual({
      ok: true,
      warnings: [],
      settings: {
        name: "Schlage", username: USER, password: ` ${PASS} `, pollIntervalS: 30, lowBatteryThreshold: 20,
        disableUnlock: false, includeHomeKitModeLocks: false, debugLogging: false, pythonPath: undefined,
      },
    });
  });

  it("refuses to start without credentials, with a message that names no value", () => {
    for (const raw of [{}, { username: USER }, { password: PASS }, { username: "  ", password: PASS }, { username: USER, password: "" }, { username: 5, password: PASS }]) {
      const r = parseSettings(raw, new Redactor());
      expect(r).toMatchObject({ ok: false, error: MISSING_CREDENTIALS });
    }
  });

  it("adds the credentials to the redactor before returning", () => {
    const redactor = new Redactor();
    parseSettings({ username: ` ${USER} `, password: PASS }, redactor);
    expect(redactor.redact(`a ${PASS} b ${USER} c`)).not.toMatch(/synthetic/);
    // Even when the config is unusable, what was given is still redacted.
    const r2 = new Redactor();
    parseSettings({ password: PASS }, r2);
    expect(r2.redact(PASS)).toBe("<redacted>");
  });

  it("clamps out-of-range numbers with a warning naming only the field", () => {
    const r = parseSettings({ username: USER, password: PASS, pollInterval: 5, lowBatteryThreshold: 99 }, new Redactor());
    if (!r.ok) throw new Error("expected ok");
    expect(r.settings.pollIntervalS).toBe(30);
    expect(r.settings.lowBatteryThreshold).toBe(50);
    expect(r.warnings).toEqual([
      "Config: pollInterval must be 30-120 s; using 30 s.",
      "Config: lowBatteryThreshold must be 5-50 %; using 50 %.",
    ]);
    const hi = parseSettings({ username: USER, password: PASS, pollInterval: 600, lowBatteryThreshold: 1 }, new Redactor());
    expect(hi).toMatchObject({ ok: true, settings: { pollIntervalS: 120, lowBatteryThreshold: 5 } });
    const frac = parseSettings({ username: USER, password: PASS, pollInterval: 44.6 }, new Redactor());
    expect(frac).toMatchObject({ ok: true, settings: { pollIntervalS: 45 }, warnings: [] });
  });

  it("falls back on wrong types, with warnings", () => {
    const r = parseSettings(
      { username: USER, password: PASS, pollInterval: "60", disableUnlock: "yes", debugLogging: 1, includeHomeKitModeLocks: true, pythonPath: 7 },
      new Redactor(),
    );
    if (!r.ok) throw new Error("expected ok");
    expect(r.settings).toMatchObject({ pollIntervalS: 30, disableUnlock: false, debugLogging: false, includeHomeKitModeLocks: true, pythonPath: undefined });
    expect(r.warnings).toHaveLength(4);
    for (const w of r.warnings) expect(w).not.toContain(PASS);
  });

  it("keeps pythonPath and the name", () => {
    const r = parseSettings({ username: USER, password: PASS, name: " Front ", pythonPath: " /usr/bin/python3.14 " }, new Redactor());
    expect(r).toMatchObject({ ok: true, settings: { name: "Front", pythonPath: "/usr/bin/python3.14" } });
  });
});

describe("fetchStaleAfterMs", () => {
  it("is clamp(3 × interval, 120 s, 300 s)", () => {
    expect(fetchStaleAfterMs(30)).toBe(120_000);
    expect(fetchStaleAfterMs(45)).toBe(135_000);
    expect(fetchStaleAfterMs(100)).toBe(300_000);
    expect(fetchStaleAfterMs(120)).toBe(300_000);
  });
});

describe("pluginLogger", () => {
  it("redacts every level and routes debug to info only when asked", () => {
    const redactor = new Redactor();
    redactor.addSecret(PASS);
    const base = new RecordingLogger();
    const quiet = pluginLogger(base, redactor, false);
    quiet.debug(`d ${PASS}`);
    quiet.info(`i ${PASS}`);
    quiet.warn("w");
    quiet.error("e");
    expect(base.entries).toEqual([
      { level: "debug", message: "d <redacted>" },
      { level: "info", message: "i <redacted>" },
      { level: "warn", message: "w" },
      { level: "error", message: "e" },
    ]);
    const loud = new RecordingLogger();
    pluginLogger(loud, redactor, true).debug("x");
    expect(loud.entries).toEqual([{ level: "info", message: "[debug] x" }]);
  });
});
