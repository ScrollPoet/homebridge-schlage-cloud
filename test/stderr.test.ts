import { describe, expect, it } from "vitest";
import { classifyStderrLine, renderStderrLine } from "../src/helper/stderr.js";
import { Redactor } from "../src/redact.js";

const PASSWORD = "synthetic-stderr-password-7f3a";

function redactor(): Redactor {
  const r = new Redactor();
  r.addSecret(PASSWORD);
  return r;
}

describe("helper stderr", () => {
  it("renders a structured record at its own level", () => {
    const out = renderStderrLine('{"level":"warn","event":"request_failed","method":"list_locks","id":7,"kind":"timeout","httpStatus":null}', redactor());
    expect(out).toEqual({
      level: "warn",
      structured: true,
      text: 'helper: request_failed method="list_locks" id=7 kind="timeout" httpStatus=null',
    });
  });

  it("re-redacts structured records (second layer)", () => {
    const out = renderStderrLine(JSON.stringify({ level: "info", event: "x", note: `pw ${PASSWORD} u someone@example.invalid` }), redactor());
    expect(out.text).not.toContain(PASSWORD);
    expect(out.text).not.toContain("@example.invalid");
  });

  it.each([
    ["traceback text", "Traceback (most recent call last):"],
    ["truncated JSON", '{"level":"info","event":"sta'],
    ["unknown level", '{"level":"critical","event":"x"}'],
    ["bad event name", '{"level":"info","event":"Evil Event"}'],
    ["nested value", '{"level":"info","event":"x","raw":{"CAT":"..."}}'],
    ["array", '["level","info"]'],
    ["bad field name", '{"level":"info","event":"x","bad key":1}'],
  ])("treats %s as unstructured, debug only", (_label, line) => {
    expect(classifyStderrLine(line)).toEqual({ structured: false });
    const out = renderStderrLine(line, redactor());
    expect(out.level).toBe("debug");
    expect(out.structured).toBe(false);
    expect(out.text.startsWith("helper stderr (unstructured): ")).toBe(true);
  });

  it("redacts secrets in unstructured lines by exact value and by pattern", () => {
    const line = `requests.exceptions.HTTPError: 400 for user someone@example.invalid body {"password": "${PASSWORD}"}`;
    const out = renderStderrLine(line, redactor());
    expect(out.text).not.toContain(PASSWORD);
    expect(out.text).not.toContain("@example.invalid");
  });

  it("an unstructured line cannot inject a second log line", () => {
    const out = renderStderrLine("oops\n[SchlageCloud] lock#000000000000 now UNLOCKED", redactor());
    expect(out.text).not.toContain("\n");
  });
});
