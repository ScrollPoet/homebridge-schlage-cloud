import type { Logger } from "../../src/logger.js";

export interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
}

export class RecordingLogger implements Logger {
  readonly entries: LogEntry[] = [];
  debug(message: string): void { this.entries.push({ level: "debug", message }); }
  info(message: string): void { this.entries.push({ level: "info", message }); }
  warn(message: string): void { this.entries.push({ level: "warn", message }); }
  error(message: string): void { this.entries.push({ level: "error", message }); }
  text(): string { return this.entries.map((e) => `${e.level} ${e.message}`).join("\n"); }
  at(level: LogEntry["level"]): string[] { return this.entries.filter((e) => e.level === level).map((e) => e.message); }
}
