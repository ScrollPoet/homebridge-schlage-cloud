/**
 * Supervisor and RPC client for the Python helper (plan §1, D11).
 *
 * - One helper process at a time. Each spawn gets a new generation number,
 *   and the shared `FetchOrder` is reset to it, because the helper's
 *   `fetchSeq` counter restarts at 1 in every process.
 * - At most one outstanding request per worker (`read`, `command`). Asking
 *   for a second is a programming error and throws `WorkerBusyError`; a
 *   worker stays busy until its response actually arrives or the process
 *   exits, even after the caller stopped waiting.
 * - Per-method deadlines: at the soft deadline the caller gets
 *   `local/timeout`; at the hard deadline the helper is restarted. A
 *   `set_locked` that ends in a timeout, a crash or an unreadable response
 *   has an UNKNOWN outcome and is never retried here.
 * - stdout that cannot be framed (not JSON, unknown id, too long) means the
 *   stream is out of step: the helper is restarted. A framed response whose
 *   content fails validation fails only that request (B3).
 * - stderr is rendered by `stderr.ts`: structured records at debug (or
 *   error), untrusted lines sanitized at debug, and a warn-level count of
 *   untrusted lines when the process exits (B2).
 * - Restarts back off from 1 s to 5 min with ±20 % jitter; the count resets
 *   after 10 min of healthy running. The supervisor never logs in by itself:
 *   every `ready` event means a fresh process that needs a login, and the
 *   auth layer decides, under the login budget.
 * - A helper that fails its start-up `hello` is not restarted: the client
 *   emits `unhealthy` and stops, and the owner rebuilds the environment once.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import { errorName, type Logger } from "../logger.js";
import { Redactor } from "../redact.js";
import type { FetchOrder } from "./fetchOrder.js";
import {
  encodeRequest,
  frameResponse,
  FramingError,
  MAX_RESPONSE_LINE_BYTES,
  METHOD_WORKER,
  PROTOCOL_VERSION,
  ResponseShapeError,
  validateError,
  validateResult,
  validateWriteAttempted,
  type HelloResult,
  type HelperErrorKind,
  type Method,
  type MethodMap,
  type Worker,
} from "./protocol.js";
import type { LaunchSpec } from "./pythonEnv.js";
import { renderStderrLine } from "./stderr.js";

// ---------------------------------------------------------------- tunables

export type RpcMethod = Exclude<Method, "shutdown">;

/** Plan §1 per-method deadlines. */
export const DEADLINES_MS: Readonly<Record<RpcMethod, { soft: number; hard: number }>> = {
  hello: { soft: 10_000, hard: 10_000 },
  login: { soft: 90_000, hard: 150_000 },
  list_locks: { soft: 75_000, hard: 150_000 },
  set_locked: { soft: 75_000, hard: 150_000 },
};
export const SHUTDOWN_WAIT_MS = 2_000;
export const KILL_GRACE_MS = 2_000;
export const RESTART_BACKOFF = { initialMs: 1_000, maxMs: 5 * 60_000, jitter: 0.2, healthyResetMs: 10 * 60_000 } as const;
const MAX_STDERR_LINE = 64 * 1024;

// ---------------------------------------------------------------- types

export interface ChildLike extends EventEmitter {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
}
export type Spawner = (launch: LaunchSpec) => ChildLike;

export const defaultSpawner: Spawner = (launch) =>
  nodeSpawn(launch.command, [...launch.args], {
    cwd: launch.cwd,
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

export type LocalSubkind = "timeout" | "helper_exited" | "protocol_corruption" | "bad_response" | "not_running";

export interface RpcFailure {
  kind: HelperErrorKind | "local";
  subkind: string | null;
  httpStatus: number | null;
  excType: string | null;
  /** set_locked only: whether the helper reported attempting the write. */
  writeAttempted?: boolean;
  /** set_locked only: the write may or may not have reached the lock. Never retry. */
  outcomeUnknown: boolean;
}

export type RpcResult<M extends RpcMethod> =
  | { ok: true; result: MethodMap[M]["result"]; generation: number }
  | { ok: false; error: RpcFailure; generation: number };

export class WorkerBusyError extends Error {
  constructor(readonly worker: Worker) {
    super(`helper ${worker} worker already has a request outstanding`);
    this.name = "WorkerBusyError";
  }
}

export type ClientState = "idle" | "starting" | "ready" | "backoff" | "stopped" | "shutting_down";

export interface SettledEvent {
  id: number;
  method: RpcMethod;
  generation: number;
  /** True if the caller had already been answered (soft deadline) when this settled. */
  late: boolean;
  via: "response" | "exit";
}

export interface ExitedEvent {
  generation: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
  willRestart: boolean;
}

export interface HelperClientOptions {
  launch: LaunchSpec;
  log: Logger;
  fetchOrder: FetchOrder;
  redactor?: Redactor;
  spawner?: Spawner;
  random?: () => number;
  now?: () => number;
}

interface Pending {
  id: number;
  method: RpcMethod;
  worker: Worker;
  generation: number;
  startedAt: number;
  answered: boolean;
  resolve: (r: RpcResult<RpcMethod>) => void;
  timers: NodeJS.Timeout[];
}

// ---------------------------------------------------------------- line splitter

class LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buf = "";
  private overflowing = false;

  constructor(
    private readonly maxLine: number,
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: (partial: string) => void,
  ) {}

  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, "");
      this.buf = this.buf.slice(idx + 1);
      if (this.overflowing) {
        this.overflowing = false;
        continue;
      }
      this.onLine(line);
    }
    if (this.buf.length > this.maxLine) {
      if (!this.overflowing) this.onOverflow(this.buf.slice(0, this.maxLine));
      this.overflowing = true;
      this.buf = "";
    }
  }

  /** Text left without a final newline when the stream ended. */
  rest(): string {
    const r = this.buf + this.decoder.end();
    this.buf = "";
    return this.overflowing ? "" : r;
  }
}

// ---------------------------------------------------------------- client

export class HelperClient extends EventEmitter {
  private readonly launch: LaunchSpec;
  private readonly log: Logger;
  private readonly fetchOrder: FetchOrder;
  readonly redactor: Redactor;
  private readonly spawner: Spawner;
  private readonly random: () => number;
  private readonly now: () => number;

  private child: ChildLike | null = null;
  private childClosed = true;
  private stateValue: ClientState = "idle";
  private gen = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly busy: Record<"read" | "command", Pending | null> = { read: null, command: null };
  private restartAttempt = 0;
  private readyAt: number | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private exitReason: string | null = null;
  private unstructured = 0;
  private corrupt = false;
  private stopAfterExit = false;
  private shutdownId: number | null = null;
  private closeWaiters: Array<() => void> = [];
  private lastHello: HelloResult | null = null;

  constructor(opts: HelperClientOptions) {
    super();
    this.launch = opts.launch;
    this.log = opts.log;
    this.fetchOrder = opts.fetchOrder;
    this.redactor = opts.redactor ?? new Redactor();
    this.spawner = opts.spawner ?? defaultSpawner;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  get state(): ClientState {
    return this.stateValue;
  }

  get generation(): number {
    return this.gen;
  }

  get hello(): HelloResult | null {
    return this.lastHello;
  }

  isWorkerBusy(worker: "read" | "command"): boolean {
    return this.busy[worker] !== null;
  }

  /** Spawn the helper (if not already running) and run its `hello` check. */
  start(): void {
    if (this.stateValue === "starting" || this.stateValue === "ready" || this.stateValue === "shutting_down") return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopAfterExit = false;
    this.spawnChild();
  }

  // ---------------------------------------------------------- requests

  request<M extends RpcMethod>(method: M, params: MethodMap[M]["params"]): Promise<RpcResult<M>> {
    if (this.stateValue !== "ready" && !(method === "hello" && this.stateValue === "starting")) {
      return Promise.resolve({ ok: false, error: localFailure("not_running", false), generation: this.gen });
    }
    const worker: Worker = METHOD_WORKER[method];
    if (worker !== "main" && this.busy[worker]) throw new WorkerBusyError(worker);
    const id = this.nextId++;
    const line = encodeRequest(id, method, params);
    if (method === "login") {
      const p = params as MethodMap["login"]["params"];
      this.redactor.addSecret(p.username);
      this.redactor.addSecret(p.password);
    }
    return new Promise<RpcResult<M>>((resolve) => {
      const entry: Pending = {
        id,
        method,
        worker,
        generation: this.gen,
        startedAt: this.now(),
        answered: false,
        resolve: resolve as (r: RpcResult<RpcMethod>) => void,
        timers: [],
      };
      const deadline = DEADLINES_MS[method];
      entry.timers.push(
        setTimeout(() => this.answer(entry, { ok: false, error: localFailure("timeout", method === "set_locked"), generation: entry.generation }), deadline.soft),
      );
      // hello's soft and hard deadlines are equal: its failure path stops the helper itself.
      if (deadline.hard > deadline.soft) {
        entry.timers.push(
          setTimeout(() => {
            this.log.warn(`Schlage helper did not answer ${method} within ${deadline.hard / 1000} s; restarting it.`);
            this.terminate("hard_deadline");
          }, deadline.hard),
        );
      }
      this.pending.set(id, entry);
      if (worker !== "main") this.busy[worker] = entry;
      this.log.debug(`helper rpc → ${method} #${id}`);
      this.child?.stdin.write(line);
    });
  }

  // ---------------------------------------------------------- shutdown

  /** Send `shutdown`, then SIGTERM after 2 s, then SIGKILL after 2 s more. */
  async shutdown(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.child || this.childClosed) {
      this.stateValue = "stopped";
      return;
    }
    this.stateValue = "shutting_down";
    const child = this.child;
    const closed = new Promise<void>((r) => this.closeWaiters.push(r));
    this.shutdownId = this.nextId++;
    this.exitReason = "shutdown";
    child.stdin.write(encodeRequest(this.shutdownId, "shutdown", {}));
    child.stdin.end();
    if (await waitOrTimeout(closed, SHUTDOWN_WAIT_MS)) return;
    child.kill("SIGTERM");
    if (await waitOrTimeout(closed, KILL_GRACE_MS)) return;
    child.kill("SIGKILL");
    await waitOrTimeout(closed, KILL_GRACE_MS);
  }

  // ---------------------------------------------------------- process lifecycle

  private spawnChild(): void {
    this.gen += 1;
    const generation = this.gen;
    this.fetchOrder.reset(generation);
    this.stateValue = "starting";
    this.unstructured = 0;
    this.corrupt = false;
    this.exitReason = null;
    this.readyAt = null;
    this.lastHello = null;
    this.shutdownId = null;

    let child: ChildLike;
    try {
      child = this.spawner(this.launch);
    } catch {
      this.child = null;
      this.childClosed = true;
      this.onClose(generation, null, null, "spawn_failed");
      return;
    }
    this.child = child;
    this.childClosed = false;

    const out = new LineSplitter(
      MAX_RESPONSE_LINE_BYTES,
      (line) => this.onStdoutLine(generation, line),
      () => this.corruption(generation, "too_long"),
    );
    const err = new LineSplitter(
      MAX_STDERR_LINE,
      (line) => this.onStderrLine(line),
      (partial) => this.onStderrLine(partial),
    );
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.stdin.on("error", () => undefined);
    child.on("error", () => {
      // A spawn failure (e.g. missing interpreter) is followed by 'close'.
      if (!this.exitReason) this.exitReason = "spawn_failed";
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      const tail = out.rest();
      if (tail.trim().length > 0) this.corruption(generation, "not_json");
      const errTail = err.rest();
      if (errTail.length > 0) this.onStderrLine(errTail);
      this.onClose(generation, code, signal, this.exitReason ?? "crashed");
    });

    // H1 backstop: the "ready" and "unhealthy" listeners run inside this
    // promise callback. If one ever throws, log it instead of letting it
    // become an unhandled rejection, which would stop the whole bridge.
    void this.request("hello", {}).then((r) => {
      try {
        this.onHello(generation, r);
      } catch (err) {
        this.log.error(`Unexpected error while starting the Schlage helper (${errorName(err)}); the locks may show No Response until Homebridge restarts.`);
      }
    });
  }

  private onHello(generation: number, r: RpcResult<"hello">): void {
    // Exit, shutdown or a newer process already decided what happens next.
    if (generation !== this.gen || this.stateValue !== "starting") return;
    if (r.ok && r.result.protocol === PROTOCOL_VERSION && r.result.backend === "available") {
      this.lastHello = r.result;
      this.stateValue = "ready";
      this.readyAt = this.now();
      this.emit("ready", { generation, hello: r.result });
      return;
    }
    const why = r.ok ? (r.result.protocol !== PROTOCOL_VERSION ? "protocol_mismatch" : "backend_unavailable") : `hello_${r.error.subkind ?? r.error.kind}`;
    this.log.error("The Schlage helper failed its start-up check; it will not be restarted automatically.");
    this.stopAfterExit = true;
    try {
      this.emit("unhealthy", { generation, reason: why });
    } finally {
      // The failed helper is stopped even if a listener threw.
      this.terminate(why);
    }
  }

  private terminate(reason: string): void {
    const child = this.child;
    if (!child || this.childClosed) return;
    if (!this.exitReason) this.exitReason = reason;
    child.kill("SIGTERM");
    if (!this.killTimer) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (this.child === child && !this.childClosed) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
    }
  }

  private onClose(generation: number, code: number | null, signal: NodeJS.Signals | null, reason: string): void {
    if (generation !== this.gen || this.childClosed && this.child !== null) return;
    this.childClosed = true;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    for (const entry of [...this.pending.values()]) {
      entry.timers.forEach(clearTimeout);
      this.pending.delete(entry.id);
      const late = entry.answered;
      this.answer(entry, { ok: false, error: localFailure("helper_exited", entry.method === "set_locked"), generation });
      this.emit("settled", { id: entry.id, method: entry.method, generation, late, via: "exit" } satisfies SettledEvent);
    }
    this.busy.read = null;
    this.busy.command = null;

    const wasStarting = this.stateValue === "starting";
    const shuttingDown = this.stateValue === "shutting_down";
    const willRestart = !shuttingDown && !wasStarting && !this.stopAfterExit;
    const how = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
    if (shuttingDown) {
      this.log.debug(`Schlage helper stopped (${how}).`);
    } else if (wasStarting && !this.stopAfterExit) {
      this.log.error(`Schlage helper exited during its start-up check (${how}, ${reason}); it will not be restarted automatically.`);
    } else {
      this.log.warn(`Schlage helper exited (${how}, ${reason}).${willRestart ? " Restarting it." : ""}`);
    }
    if (this.unstructured > 0) {
      this.log.warn(`The helper wrote ${this.unstructured} unstructured stderr line(s) this run; enable debug logging to see them (redacted).`);
    }
    this.emit("exited", { generation, code, signal, reason, willRestart } satisfies ExitedEvent);

    if (willRestart) {
      this.scheduleRestart();
    } else {
      if (wasStarting && !this.stopAfterExit) {
        this.emit("unhealthy", { generation, reason: reason === "crashed" ? "exited_during_startup" : reason });
      }
      this.stateValue = "stopped";
    }
    const waiters = this.closeWaiters;
    this.closeWaiters = [];
    waiters.forEach((w) => w());
  }

  private scheduleRestart(): void {
    if (this.readyAt !== null && this.now() - this.readyAt >= RESTART_BACKOFF.healthyResetMs) this.restartAttempt = 0;
    const base = Math.min(RESTART_BACKOFF.initialMs * 2 ** this.restartAttempt, RESTART_BACKOFF.maxMs);
    const delay = Math.round(base * (1 + RESTART_BACKOFF.jitter * (2 * this.random() - 1)));
    this.restartAttempt += 1;
    this.stateValue = "backoff";
    this.log.debug(`Restarting the Schlage helper in ${delay} ms.`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stateValue === "backoff") this.spawnChild();
    }, delay);
  }

  // ---------------------------------------------------------- stream handling

  private corruption(generation: number, reason: string): void {
    if (generation !== this.gen || this.corrupt) return;
    this.corrupt = true;
    if (this.stateValue === "shutting_down") return;
    this.log.error(`Schlage helper sent unreadable output (${reason}); restarting it.`);
    this.terminate("protocol_corruption");
  }

  private onStdoutLine(generation: number, line: string): void {
    if (generation !== this.gen || this.corrupt) return;
    let framed;
    try {
      framed = frameResponse(line);
    } catch (err) {
      this.corruption(generation, err instanceof FramingError ? err.reason : "not_json");
      return;
    }
    if (framed.id !== null && framed.id === this.shutdownId) return;
    const entry = typeof framed.id === "number" ? this.pending.get(framed.id) : undefined;
    if (!entry) {
      this.corruption(generation, "unknown_id");
      return;
    }
    this.pending.delete(entry.id);
    entry.timers.forEach(clearTimeout);
    if (entry.worker !== "main" && this.busy[entry.worker] === entry) this.busy[entry.worker] = null;

    let outcome: RpcResult<RpcMethod>;
    if (framed.ok) {
      try {
        outcome = { ok: true, result: validateResult(entry.method, framed.result), generation };
      } catch (err) {
        outcome = this.badResponse(entry, err, generation);
      }
    } else {
      try {
        const e = validateError(framed.error);
        const writeAttempted = validateWriteAttempted(entry.method, e.kind, framed.writeAttempted);
        outcome = {
          ok: false,
          error: {
            kind: e.kind,
            subkind: e.subkind,
            httpStatus: e.httpStatus,
            excType: e.excType,
            ...(writeAttempted === undefined ? {} : { writeAttempted }),
            outcomeUnknown: writeAttempted === true,
          },
          generation,
        };
      } catch (err) {
        outcome = this.badResponse(entry, err, generation);
      }
    }
    const ms = this.now() - entry.startedAt;
    const late = entry.answered;
    this.log.debug(
      `helper rpc ← ${entry.method} #${entry.id} ${outcome.ok ? "ok" : outcome.error.kind}${late ? " (late, discarded)" : ""} ${ms} ms`,
    );
    this.answer(entry, outcome);
    this.emit("settled", { id: entry.id, method: entry.method, generation, late, via: "response" } satisfies SettledEvent);
  }

  private badResponse(entry: Pending, err: unknown, generation: number): RpcResult<RpcMethod> {
    const where = err instanceof ResponseShapeError ? err.path : "unknown";
    this.log.error(`Schlage helper sent an invalid ${entry.method} response (field ${where}).`);
    return { ok: false, error: localFailure("bad_response", entry.method === "set_locked"), generation };
  }

  private onStderrLine(line: string): void {
    if (line.length === 0) return;
    const rendered = renderStderrLine(line, this.redactor);
    if (!rendered.structured) {
      this.unstructured += 1;
      this.log.debug(rendered.text);
      return;
    }
    // The helper's own info/warn records duplicate what callers are told;
    // the plugin logs policy-level messages itself (plan §6 cadence).
    if (rendered.level === "error") this.log.error(rendered.text);
    else this.log.debug(rendered.text);
  }

  private answer(entry: Pending, outcome: RpcResult<RpcMethod>): void {
    if (entry.answered) return;
    entry.answered = true;
    entry.resolve(outcome);
  }
}

function localFailure(subkind: LocalSubkind, outcomeUnknown: boolean): RpcFailure {
  return { kind: "local", subkind, httpStatus: null, excType: null, outcomeUnknown };
}

function waitOrTimeout(p: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    void p.then(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
}
