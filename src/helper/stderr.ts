/**
 * Turning helper stderr lines into plugin log lines.
 *
 * The helper writes one JSON record per line (`{"level", "event", ...}`),
 * already redacted on its side. Node still redacts every line again.
 *
 * Anything else on stderr is UNTRUSTED: Python tracebacks, warnings from
 * libraries, output from C code, a partly written line from a dying process.
 * It may contain server text or secrets the helper never saw. Such a line is
 *   - stripped of control and escape characters, bounded in length,
 *     redacted by exact secret and by pattern (`Redactor.sanitizeUntrusted`);
 *   - logged at debug level only, with a fixed prefix, so it can never pass
 *     as a structured record or as a plugin message.
 * A record that parses as JSON but breaks the record rules below is treated
 * the same way.
 */
import type { Redactor } from "../redact.js";

export type HelperLogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);
const EVENT = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_FIELDS = 32;

export type StderrRecord =
  | {
      structured: true;
      level: HelperLogLevel;
      event: string;
      fields: ReadonlyArray<readonly [string, string | number | boolean | null]>;
    }
  | { structured: false };

export function classifyStderrLine(line: string): StderrRecord {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return { structured: false };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { structured: false };
  const rec = obj as Record<string, unknown>;
  const { level, event } = rec;
  if (typeof level !== "string" || !LEVELS.has(level)) return { structured: false };
  if (typeof event !== "string" || !EVENT.test(event)) return { structured: false };
  const fields: Array<readonly [string, string | number | boolean | null]> = [];
  for (const [key, value] of Object.entries(rec)) {
    if (key === "level" || key === "event") continue;
    if (!FIELD.test(key)) return { structured: false };
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) return { structured: false };
    fields.push([key, value as string | number | boolean | null]);
  }
  if (fields.length > MAX_FIELDS) return { structured: false };
  return { structured: true, level: level as HelperLogLevel, event, fields };
}

export interface RenderedLine {
  level: HelperLogLevel;
  text: string;
  structured: boolean;
}

export function renderStderrLine(line: string, redactor: Redactor): RenderedLine {
  const rec = classifyStderrLine(line);
  if (!rec.structured) {
    return { level: "debug", text: `helper stderr (unstructured): ${redactor.sanitizeUntrusted(line)}`, structured: false };
  }
  const parts = rec.fields.map(([k, v]) => {
    const shown = typeof v === "string" ? JSON.stringify(redactor.sanitizeUntrusted(v)) : String(v);
    return `${k}=${shown}`;
  });
  const text = redactor.redact(["helper:", rec.event, ...parts].join(" "));
  return { level: rec.level, text, structured: true };
}
