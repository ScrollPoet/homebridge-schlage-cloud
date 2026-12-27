/**
 * Platform contract test (C12): the whole read and command path with the REAL helper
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

/** The observed shape, with a stamp the fake backend advances on each write (unlike observedShape's fixed one). */
const ADVANCING = { device_id: SYNTHETIC_DEVICE_ID, contact_age_s: 60, deep_query_minutes: 60, operating_mode: null };

let scratch: Awaited<ReturnType<typeof makeScratchDir>>;
let log: RecordingLogger;
let api: FakeApi;
let raw: string[];
let clients: HelperClient[];
let platform: SchlagePlatform | null;

function start(scenario: Record<string, unknown>, config: Record<string, unknown> = {}): SchlagePlatform {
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
    { platform: "SchlageCloud", username: USERNAME, password: PASSWORD, ...config },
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
  it("signs in once, reads, shows the observed lock shape, and refuses unlock", async () => {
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

    // Unlock is off by default: refused in Node; the helper was started without the flag and never sees set_locked.
    expect(await write(lock.getCharacteristic(C.LockTargetState), C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(log.at("info")).toContain("Helper unlock setting matches the plugin setting (off).");
    expect(raw.join("")).toMatch(/"event":"started"[^\n]*"unlockEnabled":false/);
    expect(raw.join("")).not.toContain("set_locked");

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

  it("locks through HomeKit: late confirmation, jammed, and never confirmed, one write each and no retry", { timeout: 60_000 }, async () => {
    const LATE = SYNTHETIC_DEVICE_ID;
    const JAM = "00000000-0000-4000-8000-00000000c002";
    const NEVER = "00000000-0000-4000-8000-00000000c003";
    // Unlocked, last contact a minute ago; the stamp advances only when the lock does something.
    const base = { raw_lock_state: 0, contact_age_s: 60, deep_query_minutes: 60, operating_mode: null };
    start({
      specs: [
        { ...base, device_id: LATE, name: "Late Door", on_write: "apply", confirm_delay_s: 4 },
        { ...base, device_id: JAM, name: "Jam Door", on_write: "jam" },
        { ...base, device_id: NEVER, name: "Never Door", on_write: "never" },
      ],
    });
    await vi.waitFor(() => expect(api.registered).toHaveLength(3), { timeout: 10_000, interval: 50 });
    const byName = (n: string) => lockOf(api.registered.find((a) => a.displayName === n)!);
    const late = byName("Late Door");
    const jam = byName("Jam Door");
    const never = byName("Never Door");
    for (const l of [late, jam, never]) {
      await vi.waitFor(async () => expect(await read(l.getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.UNSECURED }), { timeout: 5_000 });
    }

    // Unlock: refused in Node before the helper.
    expect(await write(late.getCharacteristic(C.LockTargetState), C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });

    // Three lock requests at once: one command worker, sent one after another.
    const t0 = Date.now();
    const answers = await Promise.all([late, jam, never].map((l) => write(l.getCharacteristic(C.LockTargetState), C.LockTargetState.SECURED)));
    expect(answers).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(Date.now() - t0).toBeLessThan(5_500); // the HomeKit hold

    // Jammed: the +3 s read shows it with an advanced stamp.
    await vi.waitFor(() => expect(jam.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.JAMMED), { timeout: 8_000, interval: 100 });
    // Late: visible from +4 s, so the +6 s read confirms it (the +3 s read did not).
    await vi.waitFor(() => expect(late.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.SECURED), { timeout: 12_000, interval: 100 });
    expect(late.getCharacteristic(C.LockTargetState).value).toBe(C.LockTargetState.SECURED);
    expect(never.getCharacteristic(C.LockTargetState).value).toBe(C.LockTargetState.SECURED); // still confirming
    // Never: times out after the +30 s read; the target goes back.
    await vi.waitFor(() => expect(never.getCharacteristic(C.LockTargetState).value).toBe(C.LockTargetState.UNSECURED), { timeout: 40_000, interval: 200 });
    expect(never.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.UNSECURED);
    expect(jam.getCharacteristic(C.LockTargetState).value).toBe(C.LockTargetState.UNSECURED);

    const info = log.at("info");
    const warn = log.at("warn");
    expect(info.some((m) => m.startsWith(`${logId(LATE)} now LOCKED (reported after HomeKit lock request; last action: remote; `))).toBe(true);
    expect(warn.some((m) => m.startsWith(`${logId(JAM)} reported JAMMED after a lock request (`))).toBe(true);
    expect(warn).toContain(`${logId(NEVER)} did not confirm LOCKED within 30 s (last read: UNSECURED, contact not advanced; last action: unknown). No retry; the lock may still lock later.`);
    expect(info.filter((m) => m.includes("asked to unlock"))).toHaveLength(1);

    // Each lock was written exactly once, and only to lock: the helper's own log of each write.
    await platform!.close();
    const helperLog = raw.join("");
    expect(helperLog.match(/command_accepted/g) ?? []).toHaveLength(3);
    expect(helperLog).not.toContain("command_refused"); // the unlock never reached the helper
    for (const secret of [PASSWORD, USERNAME]) expect(helperLog + log.text()).not.toContain(secret);
    for (const id of [LATE, JAM, NEVER]) expect(log.text()).not.toContain(id);
  });

  it("unlock on: an unlock then a lock 1 s later are two writes in order; the lock is sent after the unlock confirmed and ends SECURED", { timeout: 30_000 }, async () => {
    // Contact a minute ago; the stamp advances only when the lock does something.
    start({ specs: [{ ...ADVANCING, raw_lock_state: 1 }] }, { disableUnlock: false });
    await vi.waitFor(() => expect(api.registered).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const lock = lockOf(api.registered[0]!);
    const current = lock.getCharacteristic(C.LockCurrentState);
    const target = lock.getCharacteristic(C.LockTargetState);
    await vi.waitFor(async () => expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED }), { timeout: 5_000 });
    expect(log.at("info")).toContain("Helper unlock setting matches the plugin setting (on).");

    const unlocked = write(target, C.LockTargetState.UNSECURED);
    await new Promise((r) => setTimeout(r, 1_000));
    const locked = write(target, C.LockTargetState.SECURED);
    expect(await unlocked).toEqual({ ok: true });
    expect(await locked).toEqual({ ok: true });
    await vi.waitFor(() => expect(log.at("info").some((m) => m.includes("now LOCKED (reported after HomeKit lock request"))).toBe(true), { timeout: 20_000, interval: 100 });
    expect(current.value).toBe(C.LockCurrentState.SECURED);
    expect(target.value).toBe(C.LockTargetState.SECURED);

    const lines = log.entries.map((e) => e.message);
    const idx = (s: string) => lines.findIndex((m) => m.includes(s));
    expect(idx("now UNLOCKED (reported after HomeKit unlock request")).toBeGreaterThan(-1);
    expect(idx("sending the queued lock request")).toBeGreaterThan(idx("now UNLOCKED (reported after HomeKit unlock request"));
    expect(idx(": lock request accepted by the Schlage cloud")).toBeGreaterThan(idx("sending the queued lock request"));

    await platform!.close();
    const accepted = (raw.join("").match(/"event":"command_accepted"[^\n]*/g) ?? []).map((l) => (l.includes('"locked":false') ? "unlock" : "lock"));
    expect(accepted).toEqual(["unlock", "lock"]);
    expect(log.text()).not.toContain(SYNTHETIC_DEVICE_ID);
  });

  it("unlock on: the unlock's reply is lost and it lands 3 s later; a Lock tapped before that is sent and the door ends SECURED (GHSA-7gfh finding 1)", { timeout: 40_000 }, async () => {
    start({ specs: [{ ...ADVANCING, raw_lock_state: 1, confirm_delay_s: 3 }], lost_replies: 1 }, { disableUnlock: false });
    await vi.waitFor(() => expect(api.registered).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const lock = lockOf(api.registered[0]!);
    const current = lock.getCharacteristic(C.LockCurrentState);
    const target = lock.getCharacteristic(C.LockTargetState);
    await vi.waitFor(async () => expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED }), { timeout: 5_000 });

    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE });
    await new Promise((r) => setTimeout(r, 1_000)); // the unlock has not landed: the cloud still reads locked
    expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED });
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 12_000)); // both have landed by now, in the order they were sent
    expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED });
    expect(log.at("info").filter((m) => m.includes("now LOCKED (reported after HomeKit lock request"))).toHaveLength(1);

    await platform!.close();
    expect((raw.join("").match(/"event":"command_accepted"[^\n]*/g) ?? []).map((l) => l.includes('"locked":true'))).toEqual([true]);
    expect(log.text()).not.toContain(SYNTHETIC_DEVICE_ID);
  });

  it("unlock on: the helper's fresh read takes longer than 5 s: the unlock is not sent, and that is logged (GHSA-7gfh, G2)", { timeout: 40_000 }, async () => {
    start({ specs: [{ ...ADVANCING, raw_lock_state: 1 }], command_read_delay_s: 5.5 }, { disableUnlock: false });
    await vi.waitFor(() => expect(api.registered).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const lock = lockOf(api.registered[0]!);
    const current = lock.getCharacteristic(C.LockCurrentState);
    await vi.waitFor(async () => expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED }), { timeout: 5_000 });
    await write(lock.getCharacteristic(C.LockTargetState), C.LockTargetState.UNSECURED);
    await vi.waitFor(() => expect(log.text()).toMatch(/: unlock request (not sent|accepted)/), { timeout: 10_000, interval: 50 });
    expect(log.text()).not.toContain("unlock request accepted");
    expect(log.at("warn").some((m) => m.includes("unlock request not sent: the fresh check took longer than the 5 s"))).toBe(true);
    expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED });
    await platform!.close();
    const helperLog = raw.join("");
    expect(helperLog).not.toContain("command_accepted");
    expect(helperLog).toMatch(/"event":"command_refused"[^\n]*unlock_expired/);
  });

  it("unlock on: a lock then an unlock 1 s later: one write, and the unlock gets RESOURCE_BUSY", { timeout: 30_000 }, async () => {
    start({ specs: [{ ...ADVANCING, raw_lock_state: 0 }] }, { disableUnlock: false });
    await vi.waitFor(() => expect(api.registered).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const lock = lockOf(api.registered[0]!);
    const target = lock.getCharacteristic(C.LockTargetState);
    await vi.waitFor(async () => expect(await read(lock.getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.UNSECURED }), { timeout: 5_000 });
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.RESOURCE_BUSY });
    await vi.waitFor(() => expect(lock.getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.SECURED), { timeout: 15_000, interval: 100 });
    await platform!.close();
    const helperLog = raw.join("");
    expect(helperLog.match(/"event":"command_accepted"/g) ?? []).toHaveLength(1);
    expect(helperLog).not.toMatch(/"locked":false/);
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
