import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FetchOrder } from "../src/helper/fetchOrder.js";
import {
  DEADLINES_MS,
  HelperClient,
  KILL_GRACE_MS,
  RESTART_BACKOFF,
  SHUTDOWN_WAIT_MS,
  WorkerBusyError,
  type ChildLike,
  type ExitedEvent,
  type SettledEvent,
} from "../src/helper/helperClient.js";
import type { LaunchSpec } from "../src/helper/pythonEnv.js";
import { RecordingLogger } from "./support/logger.js";
import { HELLO, snapshot } from "./support/fixtures.js";

type Req = { id: number; method: string; params?: Record<string, unknown> };

/** A synchronous stand-in for a child process. */
class FakeChild extends EventEmitter implements ChildLike {
  readonly stdout = new EventEmitter() as unknown as Readable;
  readonly stderr = new EventEmitter() as unknown as Readable;
  readonly stdin: Writable;
  readonly received: Req[] = [];
  readonly signals: string[] = [];
  stdinEnded = false;
  /** A hung helper reads nothing from stdin. */
  hung = false;
  closed = false;
  /** Signals that make the process exit. Empty = ignores signals. */
  diesOn: string[] = ["SIGTERM", "SIGKILL"];
  autoHello = true;
  handler: ((req: Req) => void) | null = null;
  pid = 4242;

  constructor() {
    super();
    const write = (s: string): boolean => {
      if (this.hung) return true;
      for (const line of s.split("\n").filter(Boolean)) {
        const req = JSON.parse(line) as Req;
        this.received.push(req);
        if (req.method === "hello" && this.autoHello) this.reply({ id: req.id, ok: true, result: HELLO });
        else if (req.method === "shutdown") {
          this.reply({ id: req.id, ok: true, result: {} });
          this.exit(0, null);
        } else this.handler?.(req);
      }
      return true;
    };
    const end = (): void => {
      this.stdinEnded = true;
    };
    this.stdin = Object.assign(new EventEmitter(), { write, end }) as unknown as Writable;
  }

  reply(obj: unknown): void {
    this.out(JSON.stringify(obj) + "\n");
  }
  out(text: string): void {
    if (!this.closed) this.stdout.emit("data", Buffer.from(text));
  }
  err(text: string): void {
    if (!this.closed) this.stderr.emit("data", Buffer.from(text));
  }
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (this.diesOn.includes(signal)) this.exit(null, signal);
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, signal);
  }
  last(method: string): Req {
    const r = [...this.received].reverse().find((q) => q.method === method);
    if (!r) throw new Error(`no ${method} request`);
    return r;
  }
}

const LAUNCH: LaunchSpec = { command: "/fake/python", args: ["-m", "schlage_helper"], cwd: "/fake", env: {} };
const PASSWORD = ["synthetic", "client", "pw", "91x"].join("-");

let children: FakeChild[];
let log: RecordingLogger;
let fetchOrder: FetchOrder;
let client: HelperClient;
let events: { ready: number[]; exited: ExitedEvent[]; settled: SettledEvent[]; unhealthy: string[] };

const child = (): FakeChild => {
  const c = children[children.length - 1];
  if (!c) throw new Error("no child");
  return c;
};
const flush = () => vi.advanceTimersByTimeAsync(0);

function makeClient(setup: (c: FakeChild) => void = () => undefined): HelperClient {
  const c = new HelperClient({
    launch: LAUNCH,
    log,
    fetchOrder,
    random: () => 0.5, // no jitter
    spawner: () => {
      const fc = new FakeChild();
      setup(fc);
      children.push(fc);
      return fc;
    },
  });
  c.on("ready", (e: { generation: number }) => events.ready.push(e.generation));
  c.on("exited", (e: ExitedEvent) => events.exited.push(e));
  c.on("settled", (e: SettledEvent) => events.settled.push(e));
  c.on("unhealthy", (e: { reason: string }) => events.unhealthy.push(e.reason));
  return c;
}

beforeEach(() => {
  vi.useFakeTimers();
  children = [];
  log = new RecordingLogger();
  fetchOrder = new FetchOrder();
  events = { ready: [], exited: [], settled: [], unhealthy: [] };
  client = makeClient();
});
afterEach(() => {
  vi.useRealTimers();
});

async function started(): Promise<void> {
  client.start();
  await flush();
  expect(client.state).toBe("ready");
}

describe("start-up", () => {
  it("spawns, checks hello, and resets fetch order to the new generation", async () => {
    await started();
    expect(events.ready).toEqual([1]);
    expect(client.hello).toEqual(HELLO);
    expect(fetchOrder.currentGeneration).toBe(1);
    expect(child().received.map((r) => r.method)).toEqual(["hello"]);
  });

  it("stops (no restart) when hello reports the backend unavailable", async () => {
    client = makeClient((c) => {
      c.autoHello = false;
    });
    client.start();
    child().reply({ id: 1, ok: true, result: { ...HELLO, backend: "unavailable" } });
    await flush();
    expect(events.unhealthy).toEqual(["backend_unavailable"]);
    expect(child().signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.maxMs);
    expect(children).toHaveLength(1);
    expect(client.state).toBe("stopped");
  });

  it("stops when hello never answers", async () => {
    client = makeClient((c) => {
      c.autoHello = false;
    });
    client.start();
    await vi.advanceTimersByTimeAsync(DEADLINES_MS.hello.soft);
    expect(events.unhealthy).toEqual(["hello_timeout"]);
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.maxMs);
    expect(children).toHaveLength(1);
  });

  it("reports an exit during start-up once, as unhealthy", async () => {
    client = makeClient((c) => {
      c.autoHello = false;
    });
    client.start();
    child().err("Traceback (most recent call last):\nModuleNotFoundError: No module named 'x'\n");
    child().exit(1, null);
    await flush();
    expect(events.unhealthy).toEqual(["exited_during_startup"]);
    expect(log.at("error").join()).toContain("exited during its start-up check");
    expect(log.at("warn").join()).toContain("2 unstructured stderr line(s)");
  });

  it("refuses requests until ready", async () => {
    const r = await client.request("list_locks", {});
    expect(r).toMatchObject({ ok: false, error: { kind: "local", subkind: "not_running" } });
  });
});

describe("requests", () => {
  it("validates list_locks results", async () => {
    await started();
    child().handler = (req) => child().reply({ id: req.id, ok: true, result: { locks: [snapshot()], skipped: 0, fetchSeq: 1, clockSkewS: null } });
    const r = await client.request("list_locks", {});
    expect(r.ok && r.result.locks[0]?.deviceType).toBe("be489wifi");
    expect(r.generation).toBe(1);
  });

  it("allows one request per worker, and the two workers in parallel", async () => {
    await started();
    const read = client.request("list_locks", {});
    expect(() => client.request("login", { username: "u@example.invalid", password: PASSWORD })).toThrow(WorkerBusyError);
    const cmd = client.request("set_locked", { deviceId: "d", locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null });
    expect(client.isWorkerBusy("read") && client.isWorkerBusy("command")).toBe(true);
    child().reply({ id: child().last("set_locked").id, ok: true, result: { outcome: "refused", reason: "no_contact_time", fetchSeq: 2 } });
    child().reply({ id: child().last("list_locks").id, ok: true, result: { locks: [], skipped: 0, fetchSeq: 1, clockSkewS: null } });
    expect((await cmd).ok && (await read).ok).toBe(true);
    expect(client.isWorkerBusy("read") || client.isWorkerBusy("command")).toBe(false);
  });

  it("login params never reach a log line, and later stderr redacts them", async () => {
    await started();
    child().handler = (req) => child().reply({ id: req.id, ok: true, result: {} });
    await client.request("login", { username: "synthetic.user@example.invalid", password: PASSWORD });
    child().err(`{"level":"error","event":"oops","note":"${PASSWORD}"}\nraw traceback with ${PASSWORD}\n`);
    expect(log.text()).not.toContain(PASSWORD);
    expect(log.text()).not.toContain("synthetic.user");
    expect(log.at("debug").join()).toContain("helper rpc → login #2");
    expect(log.at("error").join()).toContain("helper: oops note=\"<redacted>\"");
  });

  it("soft deadline answers timeout but keeps the worker busy until the late response", async () => {
    await started();
    const p = client.request("list_locks", {});
    await vi.advanceTimersByTimeAsync(DEADLINES_MS.list_locks.soft);
    expect(await p).toMatchObject({ ok: false, error: { kind: "local", subkind: "timeout", outcomeUnknown: false } });
    expect(client.isWorkerBusy("read")).toBe(true);
    expect(() => client.request("list_locks", {})).toThrow(WorkerBusyError);
    child().reply({ id: child().last("list_locks").id, ok: true, result: { locks: [], skipped: 0, fetchSeq: 1, clockSkewS: null } });
    expect(client.isWorkerBusy("read")).toBe(false);
    expect(events.settled.at(-1)).toMatchObject({ method: "list_locks", late: true, via: "response" });
    expect(log.at("debug").join()).toContain("late, discarded");
  });

  it("hard deadline restarts the helper; the new generation resets fetch order", async () => {
    await started();
    expect(fetchOrder.accept(1, "d", 900)).toBe(true);
    void client.request("list_locks", {});
    await vi.advanceTimersByTimeAsync(DEADLINES_MS.list_locks.hard);
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
    expect(events.exited[0]).toMatchObject({ generation: 1, reason: "hard_deadline", willRestart: true });
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.initialMs);
    expect(events.ready).toEqual([1, 2]);
    expect(fetchOrder.accept(1, "d", 901)).toBe(false);
    expect(fetchOrder.accept(2, "d", 1)).toBe(true);
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    client = makeClient((c) => {
      c.diesOn = ["SIGKILL"];
    });
    await started();
    void client.request("list_locks", {});
    await vi.advanceTimersByTimeAsync(DEADLINES_MS.list_locks.hard + KILL_GRACE_MS);
    expect(children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("set_locked outcomes", () => {
  const params = { deviceId: "d", locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null };

  it("a crash mid-command is an unknown outcome, settled via exit", async () => {
    await started();
    const p = client.request("set_locked", params);
    child().exit(null, "SIGSEGV");
    expect(await p).toMatchObject({ ok: false, error: { subkind: "helper_exited", outcomeUnknown: true } });
    expect(events.settled.at(-1)).toMatchObject({ method: "set_locked", via: "exit", late: false });
  });

  it("a soft-deadline timeout is unknown; the late reply still settles the guard", async () => {
    await started();
    const p = client.request("set_locked", params);
    await vi.advanceTimersByTimeAsync(DEADLINES_MS.set_locked.soft);
    expect(await p).toMatchObject({ ok: false, error: { subkind: "timeout", outcomeUnknown: true } });
    child().reply({ id: child().last("set_locked").id, ok: true, result: { outcome: "refused", reason: "contact_stale", fetchSeq: 4 } });
    expect(events.settled.at(-1)).toMatchObject({ method: "set_locked", late: true, via: "response" });
  });

  it("maps writeAttempted: true to unknown, and protocol errors to nothing written", async () => {
    await started();
    const err = { kind: "network", subkind: "connection", httpStatus: null, excType: "requests.exceptions.ConnectionError", message: "fixed" };
    child().handler = (req) => child().reply({ id: req.id, ok: false, error: err, writeAttempted: true });
    expect(await client.request("set_locked", params)).toMatchObject({ ok: false, error: { kind: "network", writeAttempted: true, outcomeUnknown: true } });
    child().handler = (req) =>
      child().reply({ id: req.id, ok: false, error: { kind: "protocol", subkind: "worker_busy", httpStatus: null, excType: null, message: "fixed" } });
    expect(await client.request("set_locked", params)).toMatchObject({ ok: false, error: { kind: "protocol", writeAttempted: false, outcomeUnknown: false } });
  });

  it("an invalid response fails only that request (B3) and is unknown for set_locked", async () => {
    await started();
    child().handler = (req) =>
      child().reply({
        id: req.id,
        ok: true,
        result: { outcome: "accepted", preConnectivityUpdatedAt: "2026-01-01T00:00:00.000000Z", preSnapshot: snapshot({ lockState: "open" }), fetchSeq: 1 },
      });
    expect(await client.request("set_locked", params)).toMatchObject({ ok: false, error: { subkind: "bad_response", outcomeUnknown: true } });
    expect(child().signals).toEqual([]);
    expect(client.state).toBe("ready");
    expect(log.at("error").join()).toContain("invalid set_locked response (field result.preSnapshot.lockState)");
  });
});

describe("stream corruption and stderr", () => {
  it.each([
    ["non-JSON stdout", "Traceback (most recent call last):\n"],
    ["unknown id", '{"id":999,"ok":true,"result":{}}\n'],
    ["oversized line", "x".repeat(1024 * 1024 + 10)],
  ])("restarts the helper on %s", async (_l, text) => {
    await started();
    const p = client.request("list_locks", {});
    child().out(text);
    expect(await p).toMatchObject({ ok: false, error: { subkind: "helper_exited" } });
    expect(events.exited[0]).toMatchObject({ reason: "protocol_corruption", willRestart: true });
    expect(log.at("error").join()).toContain("unreadable output");
    expect(log.text()).not.toContain("Traceback");
  });

  it("logs unstructured stderr at debug only, sanitized, and counts it at exit (B2)", async () => {
    await started();
    child().err("warning from a library\nsecond line synthetic.user@example.invalid\n");
    child().err('{"level":"info","event":"login_ok"}\n');
    expect(log.at("debug").join("\n")).toContain("helper stderr (unstructured): warning from a library");
    expect(log.text()).not.toContain("@example.invalid");
    expect(log.at("info")).toEqual([]);
    expect(log.at("debug").join()).toContain("helper: login_ok");
    child().exit(1, null);
    expect(log.at("warn").join()).toContain("2 unstructured stderr line(s)");
  });

  it("handles stderr split across chunks and caps runaway lines", async () => {
    await started();
    child().err("partial ");
    child().err("line\n");
    child().err("y".repeat(200_000));
    child().err("\nafter\n");
    const debug = log.at("debug").filter((l) => l.startsWith("helper stderr"));
    expect(debug[0]).toContain("partial line");
    expect(debug[1]?.length).toBeLessThan(700);
    expect(debug[2]).toContain("after");
  });
});

describe("restart backoff", () => {
  it("doubles from 1 s up to the 5 min cap", async () => {
    await started();
    const delays: number[] = [];
    for (let i = 0; i < 11; i++) {
      const before = children.length;
      child().exit(1, null);
      let waited = 0;
      while (children.length === before) {
        await vi.advanceTimersByTimeAsync(250);
        waited += 250;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000]);
  });

  it("resets after 10 minutes of healthy running", async () => {
    await started();
    child().exit(1, null);
    await vi.advanceTimersByTimeAsync(1000);
    child().exit(1, null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(children).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.healthyResetMs);
    child().exit(1, null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(children).toHaveLength(4);
  });

  it("applies ±20 % jitter", async () => {
    for (const [rnd, expected] of [[0, 800], [1, 1200]] as const) {
      children = [];
      client = new HelperClient({ launch: LAUNCH, log, fetchOrder: new FetchOrder(), random: () => rnd, spawner: () => { const f = new FakeChild(); children.push(f); return f; } });
      client.start();
      await flush();
      child().exit(1, null);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(children).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(children).toHaveLength(2);
    }
  });
});

describe("shutdown", () => {
  it("sends shutdown and does not restart", async () => {
    await started();
    await client.shutdown();
    expect(child().received.at(-1)?.method).toBe("shutdown");
    expect(child().stdinEnded).toBe(true);
    expect(child().signals).toEqual([]);
    expect(client.state).toBe("stopped");
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.maxMs);
    expect(children).toHaveLength(1);
    expect(log.at("warn")).toEqual([]);
  });

  it("escalates SIGTERM then SIGKILL when the helper hangs", async () => {
    client = makeClient((c) => {
      c.diesOn = ["SIGKILL"];
      c.handler = () => undefined;
    });
    await started();
    // A hung helper never answers shutdown.
    child().hung = true;
    const done = client.shutdown();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS);
    expect(child().signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    await done;
    expect(child().signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(client.state).toBe("stopped");
  });

  it("cancels a pending restart", async () => {
    await started();
    child().exit(1, null);
    expect(client.state).toBe("backoff");
    await client.shutdown();
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF.maxMs);
    expect(children).toHaveLength(1);
    expect(client.state).toBe("stopped");
  });
});

describe("H1: unexpected errors", () => {
  it("a ready listener that throws is logged by class name, never an unhandled rejection", async () => {
    client.on("ready", () => {
      throw new TypeError("synthetic detail that must not be logged");
    });
    await started();
    expect(events.ready).toEqual([1]);
    expect(log.at("error")).toEqual([
      "Unexpected error while starting the Schlage helper (TypeError); the locks may show No Response until Homebridge restarts.",
    ]);
    expect(log.text()).not.toContain("synthetic detail");
  });
});
