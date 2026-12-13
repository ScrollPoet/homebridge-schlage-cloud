import { describe, expect, it } from "vitest";
import { jsonAsciiEscaped, Redactor, UNTRUSTED_LOG_LIMIT } from "../src/redact.js";

// Every secret here is synthetic and generated for the test.
// Built at run time (not a literal) so secret scanners do not flag a synthetic
// value; it holds a quote, a backslash and a non-ASCII character on purpose.
const PASSWORD = ["synthetic", "Pa55", 'q"u\\ote', "é"].join("-");
const USERNAME = "synthetic.user@example.invalid";

function redactor(): Redactor {
  const r = new Redactor();
  r.addSecret(USERNAME);
  r.addSecret(PASSWORD);
  return r;
}

describe("Redactor", () => {
  it("replaces exact secrets in raw text", () => {
    expect(redactor().redact(`login ${PASSWORD} done`)).toBe("login <redacted> done");
  });

  it("replaces secrets in their JSON and Python ensure_ascii forms", () => {
    const r = redactor();
    const pythonForm = JSON.stringify({ p: PASSWORD }).replace("é", "\\u00e9");
    expect(pythonForm).toContain(jsonAsciiEscaped(PASSWORD));
    expect(r.redact(pythonForm)).not.toContain("Pa55");
    expect(r.redact(JSON.stringify({ p: PASSWORD }))).not.toContain("Pa55");
  });

  it("ignores values too short to replace safely", () => {
    const r = new Redactor();
    r.addSecret("ab");
    r.addSecret(42);
    expect(r.redact("abc ab")).toBe("abc ab");
  });

  it.each([
    ["email", "contact someone@example.invalid now", "<redacted:email>"],
    ["jwt", "token eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl end", "<redacted:jwt>"],
    ["uuid", "id 00000000-0000-4000-8000-00000000a001 end", "<redacted:uuid>"],
    ["mac", "mac 02:00:00:aa:bb:cc end", "<redacted:mac>"],
    ["hex", "serial 0123456789abcdef01234567 end", "<redacted:hex>"],
    ["b64", "blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3 end", "<redacted:b64>"],
  ])("pattern layer catches %s", (_label, input, marker) => {
    expect(new Redactor().redact(input)).toContain(marker);
  });

  it("lets lock# log ids through unchanged", () => {
    expect(new Redactor().redact("lock#81098e34be87 now LOCKED")).toBe("lock#81098e34be87 now LOCKED");
  });
});

describe("Redactor.sanitizeUntrusted", () => {
  it("removes newlines, ANSI escapes and bidi controls so a line cannot forge another", () => {
    const out = new Redactor().sanitizeUntrusted("a\nFAKE [SchlageCloud] ok\r\u001b[31mred\u001b[0m\u202eevil\u2028x");
    expect(out).not.toMatch(/[\n\r\u001b\u202e\u2028]/);
    expect(out).toContain("red");
  });

  it("redacts before truncating, so a cut cannot expose part of a secret", () => {
    const r = redactor();
    const line = "x".repeat(UNTRUSTED_LOG_LIMIT - 5) + PASSWORD;
    const out = r.sanitizeUntrusted(line);
    expect(out).not.toContain("synth");
    expect(out.endsWith(" [truncated]")).toBe(true);
  });

  it("bounds the work and output on a runaway line", () => {
    const out = new Redactor().sanitizeUntrusted("y".repeat(1_000_000));
    expect(out.length).toBeLessThanOrEqual(UNTRUSTED_LOG_LIMIT + 20);
  });

  it("redacts patterns in untrusted text", () => {
    const tb = 'Traceback ...\n  botocore.exceptions.ClientError: user synthetic.user@example.invalid token eyJabcd.eyJefgh.sig';
    const out = redactor().sanitizeUntrusted(tb);
    expect(out).not.toContain("@example.invalid");
    expect(out).not.toContain("eyJabcd");
  });
});
