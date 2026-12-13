// Homebridge passes this module to plugins as `api.hap` (homebridge/dist/api.js).
import hap from "@homebridge/hap-nodejs";
import { describe, expect, it } from "vitest";
import { accessoryUuidSeed, logId, serialNumber } from "../src/ids.js";

// Synthetic device ids only. The first vector is the one docs/protocol.md
// publishes for the Python helper; the expected values were computed with
// Python's hashlib, independently of this implementation.
const SYNTHETIC = "00000000-0000-4000-8000-00000000a001";

describe("identifier schemes (frozen in docs/identifiers.md)", () => {
  it("log id matches the helper's published test vector", () => {
    expect(logId(SYNTHETIC)).toBe("lock#81098e34be87");
  });

  it("log id hashes the UTF-8 bytes of non-ASCII ids the same way Python does", () => {
    expect(logId("éñ-unicode-id")).toBe("lock#394edaa0512d");
  });

  it("serial number is 16 lowercase hex", () => {
    expect(serialNumber(SYNTHETIC)).toBe("359603dbff79b179");
    expect(serialNumber(SYNTHETIC)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("serial and log id use different prefixes, so neither predicts the other", () => {
    expect(serialNumber(SYNTHETIC).startsWith(logId(SYNTHETIC).slice(5))).toBe(false);
  });

  it("accessory UUID seed is the documented string", () => {
    expect(accessoryUuidSeed(SYNTHETIC)).toBe("homebridge-schlage-cloud:lock:" + SYNTHETIC);
  });

  it("accessory UUID from HAP-NodeJS matches the frozen vector", () => {
    const id = hap.uuid.generate(accessoryUuidSeed(SYNTHETIC));
    expect(id).toBe("22eb8eab-26a2-4c82-908b-3f553cf622ca");
    expect(hap.uuid.isValid(id)).toBe(true);
  });

  it("no identifier contains the device id", () => {
    for (const v of [logId(SYNTHETIC), serialNumber(SYNTHETIC)]) {
      expect(v).not.toContain("00000000");
      expect(v).not.toContain("a001");
    }
  });
});
