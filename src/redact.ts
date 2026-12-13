/**
 * Redaction for everything the plugin logs that it did not write itself.
 *
 * Two layers, mirroring python/schlage_helper/redact.py:
 *   1. exact values known to be secret (the configured username and password,
 *      device ids seen in snapshots), in raw and JSON-escaped forms;
 *   2. patterns for secrets nobody told us about: email, JWT, UUID, MAC, long
 *      hex runs, long base64 runs that contain a digit.
 *
 * `lock#<12 hex>` ids are short enough to pass through unchanged.
 *
 * Text that did not come from the plugin is untrusted (helper stderr that is
 * not a structured JSON record, pip output, Python tracebacks). It also goes
 * through `sanitizeUntrusted`, which bounds its length and strips control
 * and escape characters before redaction, so it cannot forge log lines or
 * hide content from the pattern layer.
 */

/** Values shorter than this are left to the pattern layer: replacing them would shred ordinary words. */
export const MIN_EXACT_SECRET = 3;

/** Longest untrusted text examined at all. Bounds regex work on a runaway line. */
export const UNTRUSTED_SCAN_LIMIT = 4096;
/** Longest untrusted text that reaches a log line, after redaction. */
export const UNTRUSTED_LOG_LIMIT = 500;

const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["jwt", /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g],
  ["uuid", /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b/g],
  ["mac", /\b[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}\b/g],
  ["hex", /\b[0-9A-Fa-f]{24,}\b/g],
  ["b64", /(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_-]{32,}={0,2}/g],
];

/** The form a string takes inside a JSON line written with Python's `ensure_ascii=True`. */
export function jsonAsciiEscaped(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export class Redactor {
  private readonly secrets = new Set<string>();
  private ordered: string[] = [];

  /** Remember a value to replace exactly, wherever it appears. */
  addSecret(value: unknown): void {
    if (typeof value !== "string" || value.length < MIN_EXACT_SECRET) {
      return;
    }
    const before = this.secrets.size;
    this.secrets.add(value);
    // A secret that contains a quote, backslash or non-ASCII character looks
    // different inside a JSON log line; match that form too.
    this.secrets.add(jsonAsciiEscaped(value));
    this.secrets.add(JSON.stringify(value).slice(1, -1));
    if (this.secrets.size !== before) {
      this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    }
  }

  redact(text: string): string {
    let out = text;
    for (const secret of this.ordered) {
      out = out.split(secret).join("<redacted>");
    }
    for (const [label, pattern] of PATTERNS) {
      out = out.replace(pattern, `<redacted:${label}>`);
    }
    return out;
  }

  /**
   * Prepare untrusted text for a log line: cap what is scanned, turn control
   * and escape characters into spaces, redact, then cap what is printed.
   * Redaction runs before the final cut, so the cut cannot leave half of a
   * secret that the exact layer would no longer recognise.
   */
  sanitizeUntrusted(text: string): string {
    const scanned = text.length > UNTRUSTED_SCAN_LIMIT ? text.slice(0, UNTRUSTED_SCAN_LIMIT) : text;
    const flat = scanned
      // ANSI CSI/OSC sequences first, so their parameters do not survive as text.
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, " ")
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, " ")
      // Remaining C0/C1 controls, DEL, and Unicode line/paragraph separators
      // and bidi overrides that could fake a new log line or reorder text.
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
    const redacted = this.redact(flat);
    const truncated = text.length > UNTRUSTED_SCAN_LIMIT || redacted.length > UNTRUSTED_LOG_LIMIT;
    return truncated ? redacted.slice(0, UNTRUSTED_LOG_LIMIT) + " [truncated]" : redacted;
  }
}
