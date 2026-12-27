import { describe, expect, it } from "vitest";
import { ISSUES_URL, supportNotice, typeRefusal } from "../src/commandSupport.js";
import { snap } from "./support/snapshots.js";

const BAD_TYPES: Array<[string, unknown]> = [
  ["empty", ""],
  ["a line break", "be489wifi3\nFAKE LINE"],
  ["a trailing line break", "be489wifi3\n"],
  ["an escape character", "be489\u001b[31m"],
  ["a space", "be489 wifi3"],
  ["33 characters", "x".repeat(33)],
  ["undefined", undefined],
  ["null", null],
  ["a number", 489],
  ["an object", { toString: () => { throw new Error("must not be called"); } }],
];

describe("typeRefusal", () => {
  it("names the device type", () => {
    expect(typeRefusal("be499wifi2")).toBe("device type be499wifi2 is not enabled for commands in this version. Nothing was sent.");
    expect(typeRefusal("x".repeat(32))).toContain("x".repeat(32));
  });

  it.each(BAD_TYPES)("uses generic wording for %s", (_label, type) => {
    expect(typeRefusal(type)).toBe("this device type is not enabled for commands in this version. Nothing was sent.");
  });
});

describe("supportNotice", () => {
  it("is null for an eligible type", () => {
    expect(supportNotice(snap())).toBeNull();
  });

  it.each([
    ["not_allowlisted", "be499wifi2", true, "warn",
      `device type be499wifi2 is recognized, but this version does not send lock or unlock requests to this lock type. State and battery still work. To report this lock type: ${ISSUES_URL}`],
    ["refused", "be489ble", true, "info",
      "device type be489ble is a Bluetooth type. The plugin never sends lock or unlock requests to Bluetooth types."],
    ["read_only", "be479", true, "info",
      "device type be479 is read-only in this version. No lock or unlock requests are sent to it."],
    ["read_only", "be489wifi4", false, "info",
      `device type be489wifi4 is not recognized, so the lock is read-only. To report this lock type: ${ISSUES_URL}`],
  ])("%s %s", (commandPolicy, deviceType, documentedType, level, text) => {
    expect(supportNotice(snap({ commandPolicy, deviceType, documentedType }))).toEqual({ level, text });
  });

  it.each(BAD_TYPES)("never throws or prints the type for %s", (_label, type) => {
    for (const commandPolicy of ["not_allowlisted", "refused", "read_only", "something_new"]) {
      const s = { commandPolicy, deviceType: type, documentedType: false } as unknown as Parameters<typeof supportNotice>[0];
      expect(supportNotice(s)?.text).toMatch(/^this lock's device type is /);
      expect(supportNotice(s)?.text).not.toMatch(/[\n\u001b]|FAKE/);
    }
  });
});
