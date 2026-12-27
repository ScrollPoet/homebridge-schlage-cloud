/**
 * The platform end to end with a fake helper: real HAP-NodeJS services and
 * characteristics, fake timers, synthetic data. No network, no cloud, no
 * Homebridge server.
 */
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import type { Logging } from "homebridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchOrder } from "../src/helper/fetchOrder.js";
import type { RpcFailure, RpcMethod, RpcResult } from "../src/helper/helperClient.js";
import type { MethodMap } from "../src/helper/protocol.js";
import { PythonEnvError, storagePaths, type EnsureOptions, type PythonEnvironment } from "../src/helper/pythonEnv.js";
import { accessoryUuidSeed, logId, serialNumber } from "../src/ids.js";
import { helperLaunchArgs, SchlagePlatform, UNLOCK_FLAG, type PlatformHelper } from "../src/platform.js";
import { HELLO, SYNTHETIC_DEVICE_ID } from "./support/fixtures.js";
import { asPlatformAccessory, events, FakeApi, FakePlatformAccessory, hap, NO_RESPONSE, read, write } from "./support/fakeHomebridge.js";
import { RecordingLogger } from "./support/logger.js";
import { makeScratchDir } from "./support/scratch.js";
import { isoAt, snap } from "./support/snapshots.js";

const C = hap.Characteristic;
const S = hap.Service;
const USER = "synthetic.platform@example.invalid";
const PASS = ["synthetic", "platform", "pw"].join("-");
const ID = SYNTHETIC_DEVICE_ID;
const ID2 = "00000000-0000-4000-8000-00000000b002";

type Reply<M extends RpcMethod> = MethodMap[M]["result"] | { fail: Pick<RpcFailure, "kind" | "subkind"> };

/** A scripted helper. `list` builds each list_locks reply from the current time. */
class FakeHelper extends EventEmitter implements PlatformHelper {
  generation = 0;
  calls: RpcMethod[] = [];
  /** The params of every set_locked request, in order. */
  setLockedParams: Array<MethodMap["set_locked"]["params"]> = [];
  loginReplies: Array<Reply<"login">> = [];
  list: () => Reply<"list_locks"> = () => ({ locks: [], skipped: 0, fetchSeq: 1, clockSkewS: null });
  setLocked: () => Reply<"set_locked"> = () => ({ fail: { kind: "protocol", subkind: "unexpected" } });
  shutdowns = 0;
  fetchOrder: FetchOrder | null = null;
  /** The launch args the platform built (F1: `--unlock-enabled` only when opted in). */
  launchArgs: readonly string[] = [];
  /** Override what `hello` reports as the helper's unlock setting (null: follow the launch args, like the real helper). */
  helloUnlock: boolean | null = null;
  private seq = 0;

  start(): void {
    this.generation += 1;
    this.seq = 0;
    // As HelperClient.spawnChild does for every new process.
    this.fetchOrder?.reset(this.generation);
    const unlockEnabled = this.helloUnlock ?? this.launchArgs.includes(UNLOCK_FLAG);
    queueMicrotask(() => this.emit("ready", { generation: this.generation, hello: { ...HELLO, unlockEnabled } }));
  }
  crash(): void {
    this.emit("exited", { generation: this.generation, willRestart: true });
  }
  async shutdown(): Promise<void> {
    this.shutdowns += 1;
    this.emit("exited", { generation: this.generation, willRestart: false });
  }
  isWorkerBusy(): boolean {
    return false;
  }
  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }
  request<M extends RpcMethod>(method: M, params: MethodMap[M]["params"]): Promise<RpcResult<M>> {
    this.calls.push(method);
    let reply: unknown;
    if (method === "login") reply = this.loginReplies.shift() ?? {};
    else if (method === "list_locks") reply = this.list();
    else if (method === "set_locked") {
      this.setLockedParams.push(params as MethodMap["set_locked"]["params"]);
      reply = this.setLocked();
    } else throw new Error(`unexpected ${method}`);
    const r = reply as Record<string, unknown>;
    const out = "fail" in r
      ? { ok: false, error: { ...(r.fail as object), httpStatus: null, excType: null, outcomeUnknown: false }, generation: this.generation }
      : { ok: true, result: r, generation: this.generation };
    return Promise.resolve(out as RpcResult<M>);
  }
}

let scratch: Awaited<ReturnType<typeof makeScratchDir>>;
let api: FakeApi;
let log: RecordingLogger;
let helper: FakeHelper;
let helpersCreated: number;
let ensureCalls: EnsureOptions[];
let ensureImpl: (o: EnsureOptions) => Promise<PythonEnvironment>;
let platform: SchlagePlatform;
/** Whether the current platform was configured with `disableUnlock: false`. */
let unlockConfigured: boolean;
let budget: { logins: number; tryAcquire: () => Promise<{ allowed: true; attemptsInWindow: number }> };

const ENV = { launch: { command: "/nonexistent", args: [], cwd: "/nonexistent", env: {} } } as unknown as PythonEnvironment;

function hbLog(): Logging {
  return log as unknown as Logging;
}

function makePlatform(config: Record<string, unknown> = { platform: "SchlageCloud", username: USER, password: PASS }): SchlagePlatform {
  unlockConfigured = config.disableUnlock === false;
  platform = new SchlagePlatform(hbLog(), { platform: "SchlageCloud", ...config }, api.asApi(), {
    storagePath: scratch.path,
    ensureEnvironment: (o) => {
      ensureCalls.push(o);
      return ensureImpl(o);
    },
    createHelper: (launch, fetchOrder) => {
      helpersCreated += 1;
      // A rebuild creates a new supervisor; carry the script over.
      if (helpersCreated > 1) {
        const next = new FakeHelper();
        next.list = helper.list;
        helper = next;
      }
      helper.fetchOrder = fetchOrder;
      helper.launchArgs = launch.args;
      return helper;
    },
    random: () => 0.5,
    budget,
  });
  return platform;
}

function lockList(over: Parameters<typeof snap>[0] = {}, ids: string[] = [ID]): () => Reply<"list_locks"> {
  return () => {
    const fetchSeq = helper.nextSeq();
    // Both clocks follow the read time, so every read shows a newer contact.
    const contact = isoAt(Date.now() - 60_000);
    const locks = ids.map((deviceId) => snap({ deviceId, lastContactAt: contact, connectivityUpdatedAt: contact, fetchSeq, ...over }));
    return { locks, skipped: 0, fetchSeq, clockSkewS: null };
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

function lockService(a: FakePlatformAccessory) {
  const s = a.getService(S.LockMechanism);
  if (!s) throw new Error("no LockMechanism");
  return s;
}

async function startedWithOneLock(over: Parameters<typeof snap>[0] = {}, config: Record<string, unknown> = {}): Promise<FakePlatformAccessory> {
  helper.list = lockList(over);
  makePlatform({ platform: "SchlageCloud", username: USER, password: PASS, ...config });
  api.launch();
  await settle();
  const acc = api.registered[0];
  if (!acc) throw new Error("no accessory registered: " + JSON.stringify({ calls: helper.calls, created: helpersCreated }));
  return acc;
}

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-06-01T12:00:00.000Z") });
  scratch = await makeScratchDir("platform");
  // ensurePythonEnvironment creates this in production; the fake does not.
  await mkdir(storagePaths(scratch.path).root, { recursive: true });
  api = new FakeApi(scratch.path);
  log = new RecordingLogger();
  helper = new FakeHelper();
  helpersCreated = 0;
  ensureCalls = [];
  ensureImpl = async () => ENV;
  // The persisted LoginBudget does real file I/O, which fake timers cannot
  // settle; the contract test uses the real one.
  budget = { logins: 0, tryAcquire: async () => ({ allowed: true, attemptsInWindow: ++budget.logins }) };
});

afterEach(async () => {
  await platform?.close();
  vi.useRealTimers();
  await scratch.cleanup();
  const text = log.text();
  for (const secret of [USER, PASS, ID, ID2]) expect(text).not.toContain(secret);
  expect(api.unregistered).toEqual([]);
  // §8.6: a lock request never allows unlock; an unlock request is sent only when configured, and then allows it.
  for (const p of helper.setLockedParams) {
    if (p.locked) expect(p).toEqual({ deviceId: expect.any(String), locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null });
    else {
      expect(unlockConfigured).toBe(true);
      expect(p).toEqual({ deviceId: expect.any(String), locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: expect.any(Number) });
    }
  }
});

describe("configuration", () => {
  it("without credentials: one error, no environment, no helper; cached locks stay No Response", async () => {
    const cached = new FakePlatformAccessory("Front", hap.uuid.generate(accessoryUuidSeed(ID)));
    cached.context = { deviceId: ID, family: "encode", transportClass: "wifi", lastSeenAt: null };
    makePlatform({ username: "", password: "" });
    platform.configureAccessory(asPlatformAccessory(cached));
    api.launch();
    await settle();
    expect(log.at("error")).toEqual([expect.stringMatching(/username or password is not set/)]);
    expect(ensureCalls).toEqual([]);
    expect(helpersCreated).toBe(0);
    expect(await read(lockService(cached).getCharacteristic(C.LockCurrentState))).toEqual(NO_RESPONSE);
  });

  it("passes storage, plugin directory, pythonPath and the redactor to the environment", async () => {
    makePlatform({ username: USER, password: PASS, pythonPath: "/opt/py/bin/python3.14" });
    api.launch();
    await settle();
    expect(ensureCalls[0]).toMatchObject({ storagePath: scratch.path, pythonPath: "/opt/py/bin/python3.14", forceRebuild: false });
    expect(ensureCalls[0]?.pluginDir).toMatch(/homebridge-schlage-cloud\/?$/);
  });
});

describe("start-up and the read path", () => {
  it("cached accessories start No Response, before and right after launch", async () => {
    const cached = new FakePlatformAccessory("Front", hap.uuid.generate(accessoryUuidSeed(ID)));
    cached.context = { deviceId: ID, family: "encode", transportClass: "wifi", lastSeenAt: Date.now() };
    cached.addService(S.LockMechanism, "Front");
    lockService(cached).getCharacteristic(C.LockCurrentState).updateValue(C.LockCurrentState.SECURED);
    makePlatform();
    platform.configureAccessory(asPlatformAccessory(cached));
    const current = lockService(cached).getCharacteristic(C.LockCurrentState);
    expect(await read(current)).toEqual(NO_RESPONSE);
    expect(current.statusCode).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(await read(lockService(cached).getCharacteristic(C.LockTargetState))).toEqual(NO_RESPONSE);
  });

  it("signs in, reads, registers the lock and shows state and battery", async () => {
    const acc = await startedWithOneLock({ name: "Front Door", modelName: "BE000XX0 000", firmwareVersion: "10.00.00000001", batteryLevel: 77 });
    expect(helper.calls).toEqual(["login", "list_locks"]);
    expect(acc.UUID).toBe(hap.uuid.generate(accessoryUuidSeed(ID)));
    expect(acc.displayName).toBe("Front Door");
    expect(acc.category).toBe(hap.Categories.DOOR_LOCK);
    expect(acc.context).toEqual({ deviceId: ID, family: "encode", transportClass: "wifi", lastSeenAt: Date.now() });
    const info = acc.getService(S.AccessoryInformation);
    expect(info?.getCharacteristic(C.Manufacturer).value).toBe("Schlage");
    expect(info?.getCharacteristic(C.Model).value).toBe("BE000XX0 000");
    expect(info?.getCharacteristic(C.SerialNumber).value).toBe(serialNumber(ID));
    expect(info?.getCharacteristic(C.FirmwareRevision).value).toBe("10.00.00000001");
    const lock = lockService(acc);
    expect(await read(lock.getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.SECURED });
    expect(await read(lock.getCharacteristic(C.LockTargetState))).toEqual({ value: C.LockTargetState.SECURED });
    const battery = acc.getService(S.Battery);
    expect(await read(battery!.getCharacteristic(C.BatteryLevel))).toEqual({ value: 77 });
    expect(await read(battery!.getCharacteristic(C.StatusLowBattery))).toEqual({ value: C.StatusLowBattery.BATTERY_LEVEL_NORMAL });
    expect(await read(battery!.getCharacteristic(C.ChargingState))).toEqual({ value: C.ChargingState.NOT_CHARGEABLE });
    expect(log.at("info")).toEqual(expect.arrayContaining([
      "Signed in to the Schlage cloud.",
      `${logId(ID)} is "Front Door" in HomeKit.`,
      `${logId(ID)}: available, SECURED (reported by the Schlage cloud; last action: thumbturn).`,
    ]));
  });

  it("adds no battery service until a battery level is reported", async () => {
    const acc = await startedWithOneLock({ batteryLevel: null, batteryLow: "unknown" });
    expect(acc.getService(S.Battery)).toBeUndefined();
  });

  it("keeps the firmware unset when it is not in HomeKit's numeric form", async () => {
    const acc = await startedWithOneLock({ firmwareVersion: "0.0.0-synthetic" });
    expect(acc.getService(S.AccessoryInformation)?.getCharacteristic(C.FirmwareRevision).value).not.toBe("0.0.0-synthetic");
  });

  it("follows a state change on the next poll and logs it", async () => {
    const acc = await startedWithOneLock();
    helper.list = lockList({ lockState: "unlocked", lastActionKind: "keypad" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await read(lockService(acc).getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.UNSECURED });
    expect(lockService(acc).getCharacteristic(C.LockCurrentState).value).toBe(C.LockCurrentState.UNSECURED); // pushed
    expect(log.at("info")).toContain(`${logId(ID)} now UNSECURED (reported by the Schlage cloud; last action: keypad).`);
  });
});

describe("HomeKit lock requests (unlock off by default)", () => {
  it("says at launch that unlock is off, starts the helper without the flag, and the helper agrees", async () => {
    await startedWithOneLock();
    expect(log.at("info")).toContain("Unlock from HomeKit is off (disableUnlock is on, the default). Lock requests are sent for supported locks.");
    expect(log.at("info")).toContain("Helper unlock setting matches the plugin setting (off).");
    expect(helper.launchArgs).not.toContain(UNLOCK_FLAG);
    expect(log.at("error")).toEqual([]);
    expect(log.text()).not.toContain("Read-only version");
  });

  it("refuses unlock before anything reaches the helper, logs at most every 10 minutes, and puts the target back", async () => {
    const acc = await startedWithOneLock();
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    await settle();
    expect(target.value).toBe(C.LockTargetState.SECURED);
    const unlockLine = `${logId(ID)}: HomeKit asked to unlock. Unlock is off in the plugin settings (Disable unlock); nothing was sent.`;
    expect(log.at("info").filter((m) => m.includes("asked to unlock"))).toEqual([unlockLine]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await write(target, C.LockTargetState.UNSECURED);
    expect(log.at("info").filter((m) => m.includes("asked to unlock"))).toHaveLength(2);
    expect(helper.calls).not.toContain("set_locked");
  });

  it("locks: one set_locked, OK to HomeKit, polling paused, confirmed by the controller's own read", async () => {
    const acc = await startedWithOneLock({ lockState: "unlocked" });
    const lock = lockService(acc);
    const current = lock.getCharacteristic(C.LockCurrentState);
    const target = lock.getCharacteristic(C.LockTargetState);
    expect(current.value).toBe(C.LockCurrentState.UNSECURED);
    helper.setLocked = () => {
      const r = helper.list() as MethodMap["list_locks"]["result"];
      const pre = r.locks[0]!;
      return { outcome: "accepted", preConnectivityUpdatedAt: pre.connectivityUpdatedAt!, preSnapshot: pre, fetchSeq: r.fetchSeq };
    };
    const before = helper.calls.length;
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ ok: true });
    await settle();
    expect(helper.setLockedParams).toEqual([{ deviceId: ID, locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null }]);
    expect(target.value).toBe(C.LockTargetState.SECURED);
    expect(current.value).toBe(C.LockCurrentState.UNSECURED); // a request never sets current
    expect(platform.commands?.pollingPaused).toBe(true);
    // The lock moves; the next read (the +3 s confirmation read) sees it.
    helper.list = lockList({ lockState: "locked", lastActionKind: "remote" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(current.value).toBe(C.LockCurrentState.SECURED);
    expect(target.value).toBe(C.LockTargetState.SECURED);
    expect(platform.commands?.pollingPaused).toBe(false);
    expect(helper.calls.slice(before)).toEqual(["set_locked", "list_locks"]); // no poll during the command, none right after
    expect(log.at("info")).toContain(`${logId(ID)} now LOCKED (reported after HomeKit lock request; last action: remote; 3.0 s).`);
    // The platform's own transition line is not logged twice.
    expect(log.at("info").filter((m) => m.includes("now SECURED"))).toEqual([]);
    // Polling resumes; there is never a second write.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(helper.calls.filter((m) => m === "set_locked")).toHaveLength(1);
    expect(helper.calls.filter((m) => m === "list_locks").length).toBeGreaterThan(2);
  });

  it("an unconfirmed lock times out after 30 s and the target goes back", async () => {
    const acc = await startedWithOneLock({ lockState: "unlocked" });
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    helper.setLocked = () => {
      const r = helper.list() as MethodMap["list_locks"]["result"];
      const pre = r.locks[0]!;
      return { outcome: "accepted", preConnectivityUpdatedAt: pre.connectivityUpdatedAt!, preSnapshot: pre, fetchSeq: r.fetchSeq };
    };
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(target.value).toBe(C.LockTargetState.UNSECURED);
    expect(log.at("warn").some((m) => m.startsWith(`${logId(ID)} did not confirm LOCKED within 30 s`))).toBe(true);
    expect(helper.calls.filter((m) => m === "set_locked")).toHaveLength(1);
  });

  it("a lock that is not eligible is refused without a helper request", async () => {
    const acc = await startedWithOneLock({ commandPolicy: "not_allowlisted" });
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    await settle();
    expect(target.value).toBe(C.LockTargetState.SECURED);
    expect(helper.calls).not.toContain("set_locked");
  });

  it("a write that may have landed shows Unknown until the next read", async () => {
    const acc = await startedWithOneLock({ lockState: "unlocked" });
    const current = lockService(acc).getCharacteristic(C.LockCurrentState);
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    helper.setLocked = () => ({ fail: { kind: "cloud", subkind: null } });
    // FakeHelper reports outcomeUnknown false; script the real HelperClient's answer instead.
    const orig = helper.request.bind(helper);
    helper.request = (async (method: RpcMethod, params: never) => {
      if (method !== "set_locked") return orig(method, params);
      helper.calls.push(method);
      helper.setLockedParams.push(params);
      return { ok: false, error: { kind: "cloud", subkind: null, httpStatus: 503, excType: null, outcomeUnknown: true, writeAttempted: true }, generation: helper.generation };
    }) as typeof helper.request;
    const pushed: unknown[] = [];
    current.on("change", (e: { newValue: unknown }) => void pushed.push(e.newValue));
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ status: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE });
    await settle();
    expect(pushed).toEqual([C.LockCurrentState.UNKNOWN, C.LockCurrentState.UNSECURED]);
    expect(log.at("warn")).toContain(`${logId(ID)}: lock request outcome unknown (cloud) after 0.0 s. Not retried; showing Unknown until the next fresh read.`);
    expect(helper.calls.at(-1)).toBe("list_locks"); // a read is kicked at once
    expect(current.value).toBe(C.LockCurrentState.UNSECURED);
    expect(log.at("info")).toContain(`${logId(ID)} now UNSECURED (reported by the Schlage cloud after a lock request with unknown outcome; last action: thumbturn).`);
    expect(log.at("info").filter((m) => m.includes(" now "))).toHaveLength(1); // logged once, by the controller
    expect(helper.calls.filter((m) => m === "set_locked")).toHaveLength(1);
  });
});

describe("availability", () => {
  it("goes No Response when the helper exits, and recovers with one more sign-in", async () => {
    const acc = await startedWithOneLock();
    const current = lockService(acc).getCharacteristic(C.LockCurrentState);
    helper.crash();
    await settle();
    expect(await read(current)).toEqual(NO_RESPONSE);
    expect(current.statusCode).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE); // pushed
    helper.start();
    await settle();
    expect(helper.calls.filter((m) => m === "login")).toHaveLength(2);
    expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED });
  });

  it("subscribers get an event for the loss and for the return to the same state; reads in between fail (GHSA-7gfh finding 6)", async () => {
    const acc = await startedWithOneLock();
    const current = lockService(acc).getCharacteristic(C.LockCurrentState);
    const sent = events(current);
    helper.crash();
    await settle();
    expect(sent).toEqual([C.LockCurrentState.UNKNOWN]);
    expect(await read(current)).toEqual(NO_RESPONSE);
    helper.start();
    await settle();
    expect(sent).toEqual([C.LockCurrentState.UNKNOWN, C.LockCurrentState.SECURED]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(2); // unchanged reads send nothing
  });

  it.each(["disconnected", "missing_from_list"] as const)("a request refused as %s shows No Response at once, before the next poll (GHSA-7gfh finding 5)", async (reason) => {
    const acc = await startedWithOneLock({ lockState: "unlocked" });
    const current = lockService(acc).getCharacteristic(C.LockCurrentState);
    const sent = events(current);
    helper.setLocked = () => ({ outcome: "refused", reason, fetchSeq: helper.nextSeq() });
    const reads = helper.calls.filter((m) => m === "list_locks").length;
    expect(await write(lockService(acc).getCharacteristic(C.LockTargetState), C.LockTargetState.SECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    await settle();
    expect(helper.calls.filter((m) => m === "list_locks")).toHaveLength(reads);
    expect(await read(current)).toEqual(NO_RESPONSE);
    expect(sent).toEqual([C.LockCurrentState.UNKNOWN]);
  });

  it("goes No Response when reads fail for longer than the fetch-stale window", async () => {
    const acc = await startedWithOneLock();
    const current = lockService(acc).getCharacteristic(C.LockCurrentState);
    helper.list = () => ({ fail: { kind: "network", subkind: null } });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(await read(current)).toEqual({ value: C.LockCurrentState.SECURED });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await read(current)).toEqual(NO_RESPONSE);
    expect(current.statusCode).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(log.at("info")).toContain(`${logId(ID)}: No Response (fetch stale).`);
  });

  it("shows UNKNOWN once contact is stale, keeping the last known target", async () => {
    const acc = await startedWithOneLock({ contactStaleAfterS: 300 });
    const lock = lockService(acc);
    // Every read now reports the same, ageing contact time.
    const contact = isoAt(Date.now() - 60_000);
    helper.list = () => {
      const fetchSeq = helper.nextSeq();
      return { locks: [snap({ deviceId: ID, lastContactAt: contact, contactStaleAfterS: 300, fetchSeq })], skipped: 0, fetchSeq, clockSkewS: null };
    };
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await read(lock.getCharacteristic(C.LockCurrentState))).toEqual({ value: C.LockCurrentState.UNKNOWN });
    expect(await read(lock.getCharacteristic(C.LockTargetState))).toEqual({ value: C.LockTargetState.SECURED });
    expect(log.at("info")).toContain(`${logId(ID)} now UNKNOWN (contact stale) (reported by the Schlage cloud; last action: thumbturn).`);
  });

  it("a lock missing from the list is No Response at once, and is never unregistered", async () => {
    helper.list = lockList({}, [ID, ID2]);
    makePlatform();
    api.launch();
    await settle();
    expect(api.registered).toHaveLength(2);
    helper.list = lockList({}, [ID2]);
    await vi.advanceTimersByTimeAsync(30_000);
    const a = api.registered.find((x) => x.UUID === hap.uuid.generate(accessoryUuidSeed(ID)))!;
    expect(await read(lockService(a).getCharacteristic(C.LockCurrentState))).toEqual(NO_RESPONSE);
    await vi.advanceTimersByTimeAsync(25 * 3_600_000);
    expect(log.at("warn").some((m) => m.startsWith(`${logId(ID)} has not been listed`))).toBe(true);
    expect(api.unregistered).toEqual([]);
  });

  it("an empty list keeps the accessory and lets it go No Response (C5)", async () => {
    const acc = await startedWithOneLock();
    helper.list = () => ({ locks: [], skipped: 0, fetchSeq: helper.nextSeq(), clockSkewS: null });
    await vi.advanceTimersByTimeAsync(121_000);
    expect(await read(lockService(acc).getCharacteristic(C.LockCurrentState))).toEqual(NO_RESPONSE);
  });
});

describe("a wrong clock on this computer", () => {
  const clockLines = (level: "warn" | "info") => log.at(level).filter((m) => m.startsWith("This computer's clock"));
  /** Each read reports the next skew; the last one repeats. `at` is the contact time. */
  function skewed(skews: Array<number | null>, at = () => Date.now() - 60_000): void {
    helper.list = () => {
      const fetchSeq = helper.nextSeq();
      const contact = isoAt(at());
      const clockSkewS = skews.length > 1 ? skews.shift()! : skews[0]!;
      return { locks: [snap({ deviceId: ID, lastContactAt: contact, connectivityUpdatedAt: contact, fetchSeq })], skipped: 0, fetchSeq, clockSkewS };
    };
  }
  async function start(minutes: number): Promise<void> {
    makePlatform();
    api.launch();
    await settle();
    await vi.advanceTimersByTimeAsync(minutes * 60_000);
  }

  it("warns once, with the size and the direction", async () => {
    skewed([120, null, 121, 200, null, 10_800]);
    await start(10);
    expect(clockLines("warn")).toEqual([expect.stringMatching(/^This computer's clock is about 2 min fast compared with the Schlage cloud\./)]);
    expect(clockLines("info")).toEqual([]);
  });

  it("says when it is corrected, and warns again if it goes wrong again", async () => {
    skewed([-10_800, 119, 1, 0, -10_800]);
    await start(10);
    expect(clockLines("info")).toEqual(["This computer's clock agrees with the Schlage cloud again."]);
    expect(clockLines("warn")).toHaveLength(2);
    expect(clockLines("warn")[0]).toContain("about 3.0 h slow");
  });

  it("is named as the likely cause of stale contact and of the refusal, which still stands", async () => {
    // This clock is 3 h slow, so a contact a minute ago lies in the future.
    skewed([-10_800], () => Date.now() + 10_740_000);
    await start(0);
    const cause = " The likely cause: this computer's clock is about 3.0 h slow.";
    expect(log.at("info")).toContain(
      `${logId(ID)}: available, UNKNOWN (contact stale) (reported by the Schlage cloud; last action: thumbturn).${cause}`,
    );
    const target = lockService(api.registered[0]!).getCharacteristic(C.LockTargetState);
    await write(target, C.LockTargetState.SECURED);
    expect(log.at("info")).toContain(
      `${logId(ID)}: HomeKit lock request refused: the lock has not been in contact with the Schlage cloud recently ` +
        `(last contact 3.0 h in the future; limit 2.0 h).${cause}`,
    );
    expect(helper.setLockedParams).toEqual([]);
  });
});

describe("a lock that is disconnected from the first read", () => {
  const GUEST = { connected: false, batteryLevel: null, batteryLow: "unknown", lastContactAt: null, contactSource: "none", connectivityUpdatedAt: null };
  const lines = () => log.at("info").filter((m) => m.includes("No Response"));

  it("says so once across an hour of reads", async () => {
    await startedWithOneLock({ connected: false });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(helper.calls.filter((c) => c === "list_locks").length).toBeGreaterThan(10);
    expect(lines()).toEqual([`${logId(ID)}: No Response (disconnected).`]);
  });

  it("adds the guest hint only when battery and contact time are both missing", async () => {
    helper.list = () => {
      const fetchSeq = helper.nextSeq();
      return { locks: [snap({ ...GUEST, fetchSeq }), snap({ ...GUEST, deviceId: ID2, batteryLevel: 50, fetchSeq })], skipped: 0, fetchSeq, clockSkewS: null };
    };
    makePlatform();
    api.launch();
    await settle();
    expect(lines()).toEqual([
      `${logId(ID)}: No Response (disconnected). The Schlage cloud does not report this lock as connected. ` +
        "Shared (guest) accounts never see this; use the account that owns the lock.",
      `${logId(ID2)}: No Response (disconnected).`,
    ]);
  });

  it("an ordinary start logs no No Response line", async () => {
    await startedWithOneLock();
    expect(lines()).toEqual([]);
  });
});

describe("unlock opt-in (M5b, F1/F2)", () => {
  /** A set_locked script: the helper's fresh pre-read from the current list, then accepted. */
  function acceptFromList(): () => Reply<"set_locked"> {
    return () => {
      const r = helper.list() as MethodMap["list_locks"]["result"];
      const pre = r.locks[0]!;
      return { outcome: "accepted", preConnectivityUpdatedAt: pre.connectivityUpdatedAt!, preSnapshot: pre, fetchSeq: r.fetchSeq };
    };
  }

  it.each([
    ["missing", {}],
    ["true", { disableUnlock: true }],
    ['"false" (text)', { disableUnlock: "false" }],
    ["0", { disableUnlock: 0 }],
  ])("disableUnlock %s: no flag, unlock refused, nothing reaches the helper", async (_label, config) => {
    const acc = await startedWithOneLock({ lockState: "locked" }, config);
    expect(helper.launchArgs).not.toContain(UNLOCK_FLAG);
    expect(log.at("info")).toContain("Unlock from HomeKit is off (disableUnlock is on, the default). Lock requests are sent for supported locks.");
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(helper.calls).not.toContain("set_locked");
  });

  it("disableUnlock false: the ON line, the flag at spawn, a matching helper, and one unlock with allowUnlock true", async () => {
    const acc = await startedWithOneLock({ lockState: "locked" }, { disableUnlock: false });
    expect(log.at("info")).toContain("Unlock from HomeKit is ON for supported locks (disableUnlock is off). Lock and unlock requests are each sent once and never retried.");
    expect(log.at("info")).toContain("Helper unlock setting matches the plugin setting (on).");
    expect(helper.launchArgs.at(-1)).toBe(UNLOCK_FLAG);
    const lock = lockService(acc);
    const current = lock.getCharacteristic(C.LockCurrentState);
    const target = lock.getCharacteristic(C.LockTargetState);
    helper.setLocked = acceptFromList();
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ ok: true });
    await settle();
    expect(helper.setLockedParams).toEqual([{ deviceId: ID, locked: false, allowUnlock: true, unlockUnresolved: false, sendBy: expect.any(Number) }]);
    expect(current.value).toBe(C.LockCurrentState.SECURED); // a request never sets current
    helper.list = lockList({ lockState: "unlocked", lastActionKind: "remote" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(current.value).toBe(C.LockCurrentState.UNSECURED);
    expect(log.at("info")).toContain(`${logId(ID)} now UNLOCKED (reported after HomeKit unlock request; last action: remote; 3.0 s).`);
    expect(log.at("info").filter((m) => m.includes("now UNSECURED"))).toEqual([]); // not logged twice
  });

  it("a helper that reports a different unlock setting: an error, and unlock refused until restart", async () => {
    helper.helloUnlock = false; // the spawn flag did not arrive
    const acc = await startedWithOneLock({ lockState: "locked" }, { disableUnlock: false });
    expect(log.at("error")).toEqual(["Helper unlock setting does not match the plugin setting; unlock is refused until the plugin restarts."]);
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(helper.calls).not.toContain("set_locked");
    expect(log.at("info").some((m) => m.includes("did not match the plugin's; nothing was sent."))).toBe(true);
    // A helper restart that agrees does not lift it: the mismatch is latched until the plugin restarts.
    helper.helloUnlock = null;
    helper.crash();
    helper.start();
    await settle();
    expect(log.at("info")).toContain("Helper unlock setting matches the plugin setting (on).");
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(helper.calls).not.toContain("set_locked");
  });

  it("a helper that claims unlock is on while the plugin is off: an error; unlock stays refused", async () => {
    helper.helloUnlock = true;
    const acc = await startedWithOneLock({ lockState: "locked" });
    expect(log.at("error")).toEqual(["Helper unlock setting does not match the plugin setting; unlock is refused until the plugin restarts."]);
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE });
    expect(helper.calls).not.toContain("set_locked");
  });

  it("RESOURCE_BUSY reaches HAP: an unlock while a lock is in progress, and the target is pushed back", async () => {
    const acc = await startedWithOneLock({ lockState: "unlocked" }, { disableUnlock: false });
    const target = lockService(acc).getCharacteristic(C.LockTargetState);
    helper.setLocked = acceptFromList();
    expect(await write(target, C.LockTargetState.SECURED)).toEqual({ ok: true });
    await settle();
    expect(await write(target, C.LockTargetState.UNSECURED)).toEqual({ status: hap.HAPStatus.RESOURCE_BUSY });
    await settle();
    expect(target.value).toBe(C.LockTargetState.SECURED); // pushed back to the lock request in progress
    expect(helper.setLockedParams).toEqual([{ deviceId: ID, locked: true, allowUnlock: false, unlockUnresolved: expect.any(Boolean), sendBy: null }]);
  });

  it("helperLaunchArgs appends the flag only for the boolean true, and never mutates the spec", () => {
    const spec = { command: "/py", args: ["-u", "-m", "schlage_helper"], cwd: "/x", env: {} };
    expect(helperLaunchArgs(spec, false)).toBe(spec);
    expect(helperLaunchArgs(spec, "true" as unknown as boolean)).toBe(spec);
    expect(helperLaunchArgs(spec, true).args).toEqual(["-u", "-m", "schlage_helper", UNLOCK_FLAG]);
    expect(spec.args).toEqual(["-u", "-m", "schlage_helper"]);
  });
});

describe("sign-in failures", () => {
  it("a rejected first sign-in latches, shuts the helper down, and shows No Response", async () => {
    helper.loginReplies.push({ fail: { kind: "auth_rejected", subkind: null } });
    makePlatform();
    api.launch();
    await settle();
    expect(helper.shutdowns).toBe(1);
    expect(log.at("error")).toEqual([expect.stringMatching(/Schlage rejected the sign-in/)]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(helper.calls).toEqual(["login"]);
  });

  it("a read rejected after success gets one re-login", async () => {
    await startedWithOneLock();
    const list = helper.list;
    let once = true;
    helper.list = () => {
      if (once) {
        once = false;
        return { fail: { kind: "auth_rejected", subkind: null } };
      }
      return list();
    };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(helper.calls).toEqual(["login", "list_locks", "list_locks", "login", "list_locks"]);
  });
});

describe("Python environment failures", () => {
  it("retries a network failure at 1 minute, then starts", async () => {
    let n = 0;
    ensureImpl = async () => {
      n += 1;
      if (n === 1) throw new PythonEnvError("network");
      return ENV;
    };
    helper.list = lockList();
    makePlatform();
    api.launch();
    await settle();
    expect(helpersCreated).toBe(0);
    expect(log.at("warn")).toContain("Could not download the Python packages from PyPI (network error). Will retry. Next attempt in 1 min.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helpersCreated).toBe(1);
  });

  it("stops with one error on a failure that cannot be retried", async () => {
    ensureImpl = async () => {
      throw new PythonEnvError("no_interpreter");
    };
    makePlatform();
    api.launch();
    await settle();
    expect(log.at("error")).toEqual([expect.stringMatching(/^No supported Python found/)]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(ensureCalls).toHaveLength(1);
  });

  it("an unhealthy helper triggers one rebuild; a second failure stops", async () => {
    makePlatform();
    api.launch();
    await settle();
    const first = helper;
    helper.emit("unhealthy", { generation: helper.generation, reason: "hello_failed" });
    await settle();
    expect(ensureCalls.map((o) => o.forceRebuild)).toEqual([false, true]);
    expect(helper).not.toBe(first);
    first.emit("unhealthy", { generation: 1, reason: "late" }); // the replaced supervisor is ignored
    await settle();
    expect(ensureCalls).toHaveLength(2);
    helper.emit("unhealthy", { generation: helper.generation, reason: "hello_failed" });
    await settle();
    expect(ensureCalls).toHaveLength(2);
    expect(log.at("error")).toEqual([expect.stringMatching(/failed its start-up check again after a rebuild/)]);
  });
});

describe("cached accessories this plugin cannot use", () => {
  it("are left alone with one warning", async () => {
    const odd = new FakePlatformAccessory("Odd", hap.uuid.generate("something-else"));
    odd.context = { unexpected: true };
    makePlatform();
    platform.configureAccessory(asPlatformAccessory(odd));
    expect(log.at("warn")).toEqual([expect.stringMatching(/no usable lock id/)]);
    expect(odd.getService(S.LockMechanism)).toBeUndefined();
  });
});

describe("shutdown", () => {
  it("stops polling and shuts the helper down", async () => {
    await startedWithOneLock();
    api.emit("shutdown");
    await settle();
    expect(helper.shutdowns).toBeGreaterThanOrEqual(1);
    const before = helper.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(helper.calls.length).toBe(before);
  });
});

describe("plugin entry point", () => {
  it("registers the SchlageCloud dynamic platform", async () => {
    const { default: init } = await import("../src/index.js");
    const calls: unknown[][] = [];
    init({ registerPlatform: (...a: unknown[]) => calls.push(a) } as never);
    expect(calls).toEqual([["SchlageCloud", SchlagePlatform]]);
    platform = undefined as unknown as SchlagePlatform;
  });
});

describe("battery service added later", () => {
  it("is written to the accessory cache when it first appears", async () => {
    const acc = await startedWithOneLock({ batteryLevel: null, batteryLow: "unknown" });
    expect(acc.getService(S.Battery)).toBeUndefined();
    helper.list = lockList({ batteryLevel: 64 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(acc.getService(S.Battery)).toBeDefined();
    expect(api.updated.some((batch) => batch.includes(acc))).toBe(true);
    expect(await read(acc.getService(S.Battery)!.getCharacteristic(C.BatteryLevel))).toEqual({ value: 64 });
  });
});
