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
      if (p !== props.name && p !== props.disableUnlock) expect(p).not.toHaveProperty("default");
    }
  });

  it("disableUnlock defaults to true (E8, F2), sits in its own Unlock fieldset, and warns about who can unlock", () => {
    expect(props.disableUnlock).toMatchObject({ type: "boolean", default: true });
    expect(props.disableUnlock!.description).toMatch(/^On by default: HomeKit unlock requests are refused and never sent\./);
    expect(props.disableUnlock!.description).toMatch(/household members, shared users, Siri, scenes and automations/);
    expect(props.disableUnlock!.description).toMatch(/Restart the plugin's bridge/);
    const unlock = (schema.layout as Array<{ title?: string; items?: unknown[] }>).find((i) => i.title === "Unlock");
    expect(unlock?.items).toEqual(["disableUnlock"]);
    // What the schema default means, parsed by the plugin: refused.
    const r = parseSettings({ username: "u@example.invalid", password: "x", disableUnlock: props.disableUnlock!.default }, new Redactor());
    expect(r).toMatchObject({ ok: true, settings: { unlockEnabled: false } });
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

  it("says the plugin is unofficial, can lock, has unlock off by default, and downloads from PyPI", () => {
    expect(schema.headerDisplay).toMatch(/Unofficial/);
    expect(schema.headerDisplay).not.toMatch(/read-only/); // stale since M5a (M5b finding 2)
    expect(schema.headerDisplay).toMatch(/can lock supported locks\. Unlock is off by default; see Disable unlock\./);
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
    // No disableUnlock: unlock is refused.
    expect(parseSettings(block, new Redactor())).toMatchObject({ ok: true, warnings: [], settings: { unlockEnabled: false } });
  });
});
