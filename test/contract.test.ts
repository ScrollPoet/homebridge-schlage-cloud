/**
 * Contract test: the Node client drives the REAL Python helper runtime
 * (python/schlage_helper) with the synthetic backend from
 * python/tests/run_fake_helper.py, launched with the production flags.
 * The fake entry script blocks the network before importing anything, and
 * no credentials exist: the login password is a synthetic value.
 *
 * Interpreter: $SCHLAGE_TEST_PYTHON, else the repository's cloud-free .venv.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FetchOrder } from "../src/helper/fetchOrder.js";
import { defaultSpawner, HelperClient, type ChildLike } from "../src/helper/helperClient.js";
import { HELPER_FLAGS, sandboxEnv, storagePaths, type LaunchSpec } from "../src/helper/pythonEnv.js";
import { RecordingLogger } from "./support/logger.js";
import { makeScratchDir, REPO_ROOT } from "./support/scratch.js";
import { SYNTHETIC_DEVICE_ID } from "./support/fixtures.js";

function testPython(): string {
  const fromEnv = process.env.SCHLAGE_TEST_PYTHON;
  if (fromEnv) return fromEnv;
  const venv = join(REPO_ROOT, ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  throw new Error("contract test needs a Python 3.11+: set SCHLAGE_TEST_PYTHON or create .venv");
}

const PASSWORD = ["synthetic", "contract", "pw", "5k2"].join("-");
const USERNAME = "synthetic.contract@example.invalid";

// The lock shape observed at M2b: be489wifi, connected, no opMode, only
// connectivityUpdated, deep-query setting 60 minutes.
// The M2b observed lock shape: no opMode, contact from connectivityUpdated
// only (the fake's default), check-in setting 60. Starts unlocked.
const OBSERVED_SHAPE = {
  device_id: SYNTHETIC_DEVICE_ID,
  operating_mode: null,
  deep_query_minutes: 60,
  raw_lock_state: 0,
};

let scratch: { path: string; cleanup: () => Promise<void> };
let log: RecordingLogger;
let raw: string[];
let children: ChildLike[];
let client: HelperClient | null;

function makeClient(scenario: Record<string, unknown>, fetchOrder = new FetchOrder(), extraArgs: string[] = []): HelperClient {
  const paths = storagePaths(scratch.path);
  const launch: LaunchSpec = {
    command: testPython(),
    args: [...HELPER_FLAGS, "tests/run_fake_helper.py", JSON.stringify(scenario), ...extraArgs],
    cwd: join(REPO_ROOT, "python"),
    env: sandboxEnv(paths, null, {}),
  };
  const c = new HelperClient({
    launch,
    log,
    fetchOrder,
    spawner: (spec) => {
      const child = defaultSpawner(spec);
      child.stdout.on("data", (b: Buffer) => raw.push(b.toString("utf8")));
      child.stderr.on("data", (b: Buffer) => raw.push(b.toString("utf8")));
      children.push(child);
      return child;
    },
  });
  client = c;
  return c;
}

function nextEvent<T>(c: HelperClient, name: string): Promise<T> {
  return new Promise((resolve) => c.once(name, resolve));
}

async function ready(c: HelperClient): Promise<void> {
  const r = nextEvent(c, "ready");
  c.start();
  await r;
}

beforeEach(async () => {
  scratch = await makeScratchDir("contract");
  // HOME and TMPDIR for the helper live inside scratch storage.
  const paths = storagePaths(scratch.path);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(paths.home, { recursive: true });
  await mkdir(paths.tmp, { recursive: true });
  log = new RecordingLogger();
  raw = [];
  children = [];
  client = null;
});

afterEach(async () => {
  await client?.shutdown();
  await scratch.cleanup();
});

describe("contract with the real helper (synthetic backend)", () => {
  it("hello, login, list_locks and set_locked all validate against protocol.ts", async () => {
    const c = makeClient({ specs: [OBSERVED_SHAPE] });
    await ready(c);
    expect(c.hello).toMatchObject({ protocol: 1, backend: "available", pyschlage: "0.0.0+fake", loginCount: 0, unlockEnabled: false });

    expect(await c.request("login", { username: USERNAME, password: PASSWORD })).toMatchObject({ ok: true });

    const list = await c.request("list_locks", {});
    if (!list.ok) throw new Error(`list_locks failed: ${list.error.kind}`);
    expect(list.result.skipped).toBe(0);
    const snap = list.result.locks[0];
    expect(snap).toMatchObject({
      deviceId: SYNTHETIC_DEVICE_ID,
      deviceType: "be489wifi",
      commandPolicy: "eligible",
      operatingMode: "not_reported",
      lockState: "unlocked",
      contactSource: "connectivityUpdated",
      contactStaleAfterS: 7320,
      fetchSeq: list.result.fetchSeq,
    });
    expect(snap?.connectivityUpdatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(snap?.lastContactAt).toBe(snap?.connectivityUpdatedAt);

    // Started without --unlock-enabled: the helper refuses unlock whatever allowUnlock says (layer 3).
    const unlock = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: Date.now() + 4_000 });
    expect(unlock).toMatchObject({ ok: true, result: { outcome: "refused", reason: "unlock_not_allowed" } });

    // Lock: accepted, with the pre-write command clock and a pre-write snapshot.
    const lock = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null });
    if (!lock.ok || lock.result.outcome !== "accepted") throw new Error("lock was not accepted");
    expect(lock.result.preSnapshot.lockState).toBe("unlocked");
    expect(lock.result.preConnectivityUpdatedAt).toBe(snap?.connectivityUpdatedAt);

    // A later read shows the target with an advanced stamp: O1 holds.
    const after = await c.request("list_locks", {});
    if (!after.ok) throw new Error("list_locks failed");
    const s2 = after.result.locks[0]!;
    expect(s2.lockState).toBe("locked");
    expect(Date.parse(s2.connectivityUpdatedAt!)).toBeGreaterThan(Date.parse(lock.result.preConnectivityUpdatedAt));
    expect(s2.lastActionKind).toBe("remote");

    // Locking a locked lock sends nothing.
    const again = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null });
    expect(again).toMatchObject({ ok: true, result: { outcome: "already", snapshot: { lockState: "locked" } } });

    const missing = await c.request("set_locked", { deviceId: "not-a-real-id", locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null });
    expect(missing).toMatchObject({ ok: true, result: { outcome: "refused", reason: "missing_from_list" } });
  });

  it("started with --unlock-enabled: hello says so, an unlock is accepted once, and O1 holds on the next read", async () => {
    const c = makeClient({ specs: [{ ...OBSERVED_SHAPE, raw_lock_state: 1 }] }, new FetchOrder(), ["--unlock-enabled"]);
    await ready(c);
    expect(c.hello).toMatchObject({ unlockEnabled: true });
    expect(await c.request("login", { username: USERNAME, password: PASSWORD })).toMatchObject({ ok: true });
    // The request bit is still required (layer 3 needs both).
    const noBit = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: false, allowUnlock: false, unlockUnresolved: false, sendBy: Date.now() + 4_000 });
    expect(noBit).toMatchObject({ ok: true, result: { outcome: "refused", reason: "unlock_not_allowed" } });
    const unlock = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: Date.now() + 4_000 });
    if (!unlock.ok || unlock.result.outcome !== "accepted") throw new Error("unlock was not accepted");
    expect(unlock.result.preSnapshot.lockState).toBe("locked");
    const after = await c.request("list_locks", {});
    if (!after.ok) throw new Error("list_locks failed");
    const s2 = after.result.locks[0]!;
    expect(s2.lockState).toBe("unlocked");
    expect(Date.parse(s2.connectivityUpdatedAt!)).toBeGreaterThan(Date.parse(unlock.result.preConnectivityUpdatedAt));
    const again = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: Date.now() + 4_000 });
    expect(again).toMatchObject({ ok: true, result: { outcome: "already", snapshot: { lockState: "unlocked" } } });
    await c.shutdown();
    expect(raw.join("").match(/"event":"command_accepted"[^\n]*"locked":false/g) ?? []).toHaveLength(1);
  });

  it("started with --unlock-enabled but a backend built without it: the backend still refuses (layer 4)", async () => {
    const c = makeClient({ specs: [{ ...OBSERVED_SHAPE, raw_lock_state: 1 }], backend_unlock_enabled: false }, new FetchOrder(), ["--unlock-enabled"]);
    await ready(c);
    expect(await c.request("login", { username: USERNAME, password: PASSWORD })).toMatchObject({ ok: true });
    const unlock = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: Date.now() + 4_000 });
    expect(unlock).toMatchObject({ ok: true, result: { outcome: "refused", reason: "unlock_not_allowed" } });
    await c.shutdown();
    expect(raw.join("")).toContain('"event":"command_refused_by_backend_guard"');
    expect(raw.join("")).not.toContain('"event":"command_accepted"');
  });

  it("an unknown helper argument: the helper exits 2 before answering hello", async () => {
    const c = makeClient({ specs: [OBSERVED_SHAPE] }, new FetchOrder(), ["--unlock"]);
    const unhealthy = new Promise<{ reason: string }>((resolve) => c.once("unhealthy", resolve));
    const exited = new Promise<{ code: number | null }>((resolve) => c.once("exited", resolve));
    c.start();
    expect((await exited).code).toBe(2);
    expect(raw.join("")).toContain('"event":"bad_arguments"');
    void unhealthy;
    expect(c.hello ?? null).toBeNull();
  });

  it("a write that fails after it may have landed reports writeAttempted and an unknown outcome", async () => {
    const c = makeClient({ specs: [OBSERVED_SHAPE], write_error: "cloud_503" });
    await ready(c);
    expect(await c.request("login", { username: USERNAME, password: PASSWORD })).toMatchObject({ ok: true });
    const r = await c.request("set_locked", { deviceId: SYNTHETIC_DEVICE_ID, locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null });
    expect(r).toMatchObject({ ok: false, error: { kind: "cloud", httpStatus: 503, writeAttempted: true, outcomeUnknown: true } });
  });

  it("a rejected login reports auth_rejected, and the password never appears anywhere", async () => {
    const c = makeClient({ accept_login: false });
    await ready(c);
    const r = await c.request("login", { username: USERNAME, password: PASSWORD });
    expect(r).toMatchObject({ ok: false, error: { kind: "auth_rejected" } });
    await c.shutdown();
    // Raw helper stdout and stderr, and every plugin log line.
    expect(raw.join("")).not.toContain(PASSWORD);
    expect(log.text()).not.toContain(PASSWORD);
    expect(log.text()).not.toContain(USERNAME);
    expect(raw.join("").length).toBeGreaterThan(0);
  });

  it("after a helper crash, the new process's fetchSeq 1 is applied (generation reset)", async () => {
    const order = new FetchOrder();
    const c = makeClient({ specs: [OBSERVED_SHAPE] }, order);
    await ready(c);
    for (let i = 0; i < 3; i++) {
      const r = await c.request("list_locks", {});
      if (!r.ok) throw new Error("list_locks failed");
      for (const s of r.result.locks) expect(order.accept(r.generation, s.deviceId, s.fetchSeq)).toBe(true);
    }
    const restarted = nextEvent<{ generation: number }>(c, "ready");
    children[0]?.kill("SIGKILL");
    expect((await restarted).generation).toBe(2);
    const r = await c.request("list_locks", {});
    if (!r.ok) throw new Error("list_locks failed");
    expect(r.result.fetchSeq).toBe(1);
    expect(order.accept(r.generation, SYNTHETIC_DEVICE_ID, r.result.fetchSeq)).toBe(true);
    // A straggler from generation 1 can never be applied.
    expect(order.accept(1, SYNTHETIC_DEVICE_ID, 99)).toBe(false);
    expect(log.at("warn").join()).toContain("Schlage helper exited (signal SIGKILL");
  });

  it("shuts down cleanly with exit code 0 and no warnings", async () => {
    const c = makeClient({});
    await ready(c);
    const exited = nextEvent<{ code: number | null; willRestart: boolean }>(c, "exited");
    await c.shutdown();
    expect(await exited).toMatchObject({ code: 0, willRestart: false });
    expect(c.state).toBe("stopped");
    expect(log.at("warn")).toEqual([]);
    expect(log.at("error")).toEqual([]);
  });

  it("every stdout line the helper wrote was a protocol line", async () => {
    const c = makeClient({ specs: [OBSERVED_SHAPE], print_on_fetch: true });
    await ready(c);
    const r = await c.request("list_locks", {});
    expect(r.ok).toBe(true);
    // The backend's print() and fd-1 write went to stderr, not the protocol.
    // stderr is a separate pipe, so the line can arrive after the response.
    await vi.waitFor(() => expect(log.at("debug").join("\n")).toContain("helper stderr (unstructured): BACKEND-PRINT-MARKER"), { timeout: 3_000, interval: 20 });
    expect(c.state).toBe("ready");
  });
});
