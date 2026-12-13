/**
 * Platform contract test (C12): the whole read path with the REAL helper
 * process (python/schlage_helper, launched with the production flags) and
 * its synthetic backend (python/tests/run_fake_helper.py), the real
 * HelperClient, the real persisted LoginBudget and real HAP-NodeJS
 * characteristics. Real timers. The fake entry script blocks the network
 * before importing anything; the password is synthetic.
 *
 * Interpreter: $SCHLAGE_TEST_PYTHON, else the repository's cloud-free .venv.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logging } from "homebridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSpawner, HelperClient } from "../src/helper/helperClient.js";
import { HELPER_FLAGS, sandboxEnv, storagePaths, type PythonEnvironment } from "../src/helper/pythonEnv.js";
import { logId } from "../src/ids.js";
import { SchlagePlatform } from "../src/platform.js";
import { SYNTHETIC_DEVICE_ID } from "./support/fixtures.js";
import { FakeApi, hap, read, write, type FakePlatformAccessory } from "./support/fakeHomebridge.js";
import { RecordingLogger } from "./support/logger.js";
import { makeScratchDir, REPO_ROOT } from "./support/scratch.js";

const C = hap.Characteristic;
const S = hap.Service;
const USERNAME = "synthetic.platform.contract@example.invalid";
const PASSWORD = ["synthetic", "platform", "contract", "pw", "9q"].join("-");

function testPython(): string {
  const fromEnv = process.env.SCHLAGE_TEST_PYTHON;
  if (fromEnv) return fromEnv;
  const venv = join(REPO_ROOT, ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  throw new Error("contract test needs a Python 3.11+: set SCHLAGE_TEST_PYTHON or create .venv");
}

/** The M2b observed lock shape, with a contact time one minute ago. */
function observedShape(): Record<string, unknown> {
  return {
    device_id: SYNTHETIC_DEVICE_ID,
    operating_mode: null,
    diagnostics: {
      attributes: { periodicDeepQueryTimeSetting: 60, macAddress: "<REDACTED>" },
      connectivityUpdated: new Date(Date.now() - 60_000).toISOString(),
    },
  };
}

let scratch: Awaited<ReturnType<typeof makeScratchDir>>;
let log: RecordingLogger;
let api: FakeApi;
let raw: string[];
let clients: HelperClient[];
let platform: SchlagePlatform | null;

function start(scenario: Record<string, unknown>): SchlagePlatform {
  const paths = storagePaths(scratch.path);
  const env = {
    launch: {
      command: testPython(),
      args: [...HELPER_FLAGS, "tests/run_fake_helper.py", JSON.stringify(scenario)],
      cwd: join(REPO_ROOT, "python"),
      env: sandboxEnv(paths, null, {}),
    },
  } as unknown as PythonEnvironment;
  const p = new SchlagePlatform(
    log as unknown as Logging,
    { platform: "SchlageCloud", username: USERNAME, password: PASSWORD },
    api.asApi(),
    {
      storagePath: scratch.path,
      ensureEnvironment: async () => env,
      createHelper: (launch, fetchOrder, l, redactor) => {
        const c = new HelperClient({
          launch, log: l, fetchOrder, redactor,
          spawner: (spec) => {
            const child = defaultSpawner(spec);
            child.stdout.on("data", (b: Buffer) => raw.push(b.toString("utf8")));
            child.stderr.on("data", (b: Buffer) => raw.push(b.toString("utf8")));
            return child;
          },
        });
        clients.push(c);
        return c;
      },
    },
  );
  platform = p;
  api.launch();
  return p;
}

beforeEach(async () => {
  scratch = await makeScratchDir("platform-contract");
  const paths = storagePaths(scratch.path);
  for (const d of [paths.root, paths.home, paths.tmp]) await mkdir(d, { recursive: true });
  log = new RecordingLogger();
  api = new FakeApi(scratch.path);
  raw = [];
  clients = [];
  platform = null;
});

afterEach(async () => {
  await platform?.close();
  await scratch.cleanup();
});

function lockOf(acc: FakePlatformAccessory) {
  const s = acc.getService(S.LockMechanism);
  if (!s) throw new Error("no LockMechanism");
  return s;
}

describe("platform contract with the real helper (synthetic backend)", () => {
  it("signs in once, reads, and shows the observed lock shape read-only", async () => {
    start({ specs: [observedShape()] });
    await vi.waitFor(() => expect(api.registered).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const acc = api.registered[0]!;
    const lock = lockOf(acc);
    await vi.waitFor(async () => expect(await read(lock.getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.SECURED }), { timeout: 5_000 });
    expect(await read(lock.getCharacteristic(C.LockTargetState))).toEqual({ value: C.LockTargetState.SECURED });
    const battery = acc.getService(S.Battery)!;
    expect(await read(battery.getCharacteristic(C.BatteryLevel))).toEqual({ value: 87 });
    expect(await read(battery.getCharacteristic(C.StatusLowBattery))).toEqual({ value: C.StatusLowBattery.BATTERY_LEVEL_NORMAL });
    const info = acc.getService(S.AccessoryInformation)!;
    expect(info.getCharacteristic(C.FirmwareRevision).value).toBe("10.00.00000000");

    // A HomeKit write is refused in Node; the helper never sees set_locked.
    expect(await write(lock.getCharacteristic(C.LockTargetState), C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });

    // Exactly one password login, recorded in the persisted budget first.
    const state = JSON.parse(await readFile(storagePaths(scratch.path).state, "utf8"));
    expect(state.loginAttempts).toHaveLength(1);
    expect(clients).toHaveLength(1);

    await platform!.close();
    const everything = raw.join("");
    expect(everything.length).toBeGreaterThan(0);
    for (const secret of [PASSWORD, USERNAME]) {
      expect(everything).not.toContain(secret);
      expect(log.text()).not.toContain(secret);
    }
    expect(log.text()).not.toContain(SYNTHETIC_DEVICE_ID);
    expect(log.at("info")).toContain(`${logId(SYNTHETIC_DEVICE_ID)}: available, SECURED (reported by the Schlage cloud; last action: unknown).`);
    expect(clients[0]!.state).toBe("stopped");
  });

  it("a rejected sign-in latches: one attempt, helper stopped, nothing registered", async () => {
    start({ accept_login: false });
    await vi.waitFor(() => expect(log.at("error").some((m) => m.startsWith("Schlage rejected the sign-in"))).toBe(true), { timeout: 10_000, interval: 50 });
    await vi.waitFor(() => expect(clients[0]!.state).toBe("stopped"), { timeout: 10_000, interval: 50 });
    expect(api.registered).toEqual([]);
    const state = JSON.parse(await readFile(storagePaths(scratch.path).state, "utf8"));
    expect(state.loginAttempts).toHaveLength(1);
    expect(raw.join("")).not.toContain(PASSWORD);
    expect(log.text()).not.toContain(PASSWORD);
  });
});
