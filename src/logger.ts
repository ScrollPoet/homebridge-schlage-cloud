/**
 * The logging surface this plugin needs. Homebridge's `Logging` satisfies it,
 * and tests use a recording logger. Messages passed here must already be
 * safe to print: redaction happens before a message reaches a logger.
 */
import type { Redactor } from "./redact.js";

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * A loggable name for something that was thrown: an Error's class name
 * (`TypeError`, `WorkerBusyError`), never its message, which could carry
 * anything. Used only by the H1 backstops for unexpected errors.
 */
export function errorName(err: unknown): string {
  if (err instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(err.name)) return err.name;
  return "unknown";
}

/**
 * The logger the platform hands to every module.
 *
 * - Every message passes through the `Redactor` once more, as a last layer:
 *   callers already build messages from fixed text, `lock#` ids and enum
 *   values, so this should never change anything.
 * - With `debugLogging` on, debug lines are printed at info level with a
 *   `[debug]` prefix (C11): Homebridge's own debug output needs `-D` for the
 *   whole bridge.
 */
export function pluginLogger(base: Logger, redactor: Redactor, debugAsInfo: boolean): Logger {
  const r = (m: string): string => redactor.redact(m);
  return {
    debug: debugAsInfo ? (m) => base.info(`[debug] ${r(m)}`) : (m) => base.debug(r(m)),
    info: (m) => base.info(r(m)),
    warn: (m) => base.warn(r(m)),
    error: (m) => base.error(r(m)),
  };
}
