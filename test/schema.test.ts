/** Keeps config.schema.json, config.example.json and settings.ts in step. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLATFORM_ALIAS } from "../src/ids.js";
import { Redactor } from "../src/redact.js";
import { DEFAULT_NAME, LOW_BATTERY_PERCENT, parseSettings, POLL_INTERVAL_S } from "../src/settings.js";
import { REPO_ROOT } from "./support/scratch.js";

const schema = JSON.parse(readFileSync(join(REPO_ROOT, "config.schema.json"), "utf8"));
const example = JSON.parse(readFileSync(join(REPO_ROOT, "config.example.json"), "utf8"));
const props = schema.schema.properties as Record<string, Record<string, unknown>>;

describe("config.schema.json", () => {
  it("declares the frozen platform alias, as a singular dynamic platform", () => {
    expect(schema.pluginAlias).toBe(PLATFORM_ALIAS);
    expect(schema.pluginType).toBe("platform");
    expect(schema.singular).toBe(true);
  });

  it("masks the password and requires the credentials", () => {
    expect(props.password).toMatchObject({ type: "string", widget: "password", required: true });
    expect(props.username).toMatchObject({ type: "string", format: "email", required: true });
    expect(props.name).toMatchObject({ default: DEFAULT_NAME, required: true });
  });

  it("uses the same ranges as settings.ts, with placeholders instead of defaults", () => {
    expect(props.pollInterval).toMatchObject({ type: "integer", minimum: POLL_INTERVAL_S.min, maximum: POLL_INTERVAL_S.max, placeholder: POLL_INTERVAL_S.fallback });
    expect(props.lowBatteryThreshold).toMatchObject({ type: "integer", minimum: LOW_BATTERY_PERCENT.min, maximum: LOW_BATTERY_PERCENT.max, placeholder: LOW_BATTERY_PERCENT.fallback });
    for (const p of Object.values(props)) {
      if (p !== props.name) expect(p).not.toHaveProperty("default");
    }
  });

  it("lists exactly the fields settings.ts reads, and no command timeout yet", () => {
    expect(Object.keys(props).sort()).toEqual(
      ["debugLogging", "disableUnlock", "includeHomeKitModeLocks", "lowBatteryThreshold", "name", "password", "pollInterval", "pythonPath", "username"],
    );
  });

  it("places every field in the layout exactly once", () => {
    const keys: string[] = [];
    const walk = (items: unknown[]): void => {
      for (const item of items) {
        if (typeof item === "string") keys.push(item);
        else if (item && typeof item === "object" && Array.isArray((item as { items?: unknown[] }).items)) walk((item as { items: unknown[] }).items);
      }
    };
    walk(schema.layout);
    expect(keys.sort()).toEqual(Object.keys(props).sort());
  });

  it("says the plugin is unofficial, read-only, and downloads from PyPI", () => {
    expect(schema.headerDisplay).toMatch(/Unofficial/);
    expect(schema.headerDisplay).toMatch(/read-only/);
    expect(schema.headerDisplay).toMatch(/PyPI/);
    expect(schema.headerDisplay).toMatch(/child bridge/);
  });
});

describe("config.example.json", () => {
  it("is placeholder-only and parses with settings.ts", () => {
    const block = example.platforms[0];
    expect(block.platform).toBe(PLATFORM_ALIAS);
    expect(block.username).toBe("you@example.com");
    expect(block.password).toBe("<enter in the Homebridge UI>");
    expect(Object.keys(block).sort()).toEqual(["name", "password", "platform", "username"]);
    expect(parseSettings(block, new Redactor())).toMatchObject({ ok: true, warnings: [] });
  });
});
