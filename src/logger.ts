/**
 * The logging surface this plugin needs. Homebridge's `Logging` satisfies it,
 * and tests use a recording logger. Messages passed here must already be
 * safe to print: redaction happens before a message reaches a logger.
 */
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
