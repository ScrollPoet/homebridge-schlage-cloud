/**
 * The Homebridge dynamic platform (plan §1, §3–§6): wires the Python
 * environment, the helper supervisor, sign-in, polling, discovery and the
 * accessories together. Commands go through `commandController.ts`. Unlock
 * is refused unless the user opted in (`disableUnlock: false`); then the
 * helper is started with `--unlock-enabled`, and its `hello` must agree
 * (decision F1) or unlock stays refused until the plugin restarts.
 *
 * Start-up:
 *   constructor          parse the config; missing credentials → one error, nothing starts
 *   configureAccessory   restore cached locks; each starts No Response
 *   didFinishLaunching   build/check the Python environment (retrying network
 *                        failures at 1, 5, 15, 60 min), start the helper; on
 *                        'ready' sign in; on sign-in poll
 *   'unhealthy'          rebuild the environment once and start again; a
 *                        second failure stops with one error
 *   'shutdown'           stop polling and shut the helper down
 */
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from "homebridge";
import { AuthController, type AuthBudget, type AuthHelper } from "./auth.js";
import { ClockSkew } from "./clockSkew.js";
import { CommandController } from "./commandController.js";
import { guestHint } from "./commandSupport.js";
import { Discovery, homeKitName, type LockRecord } from "./discovery.js";
import { FetchOrder } from "./helper/fetchOrder.js";
import { HelperClient, type RpcResult, type RpcMethod } from "./helper/helperClient.js";
import { LoginBudget } from "./helper/loginBudget.js";
import type { HelloResult, MethodMap } from "./helper/protocol.js";
import {
  ensurePythonEnvironment, installRetryDelayMs, PythonEnvError, storagePaths,
  type EnsureOptions, type LaunchSpec, type PythonEnvironment,
} from "./helper/pythonEnv.js";
import { accessoryUuidSeed, PACKAGE_NAME, PLATFORM_ALIAS } from "./ids.js";
import { LockAccessory } from "./lockAccessory.js";
import { pluginLogger, type Logger } from "./logger.js";
import { Poller, type PollHelper } from "./poller.js";
import { Redactor } from "./redact.js";
import { fetchStaleAfterMs, parseSettings, type Settings } from "./settings.js";
import { evaluate, nextBoundary, type Evaluation, type GlobalView } from "./stateMapping.js";
import { actionText } from "./discovery.js";

/** The helper's launch spec, with `--unlock-enabled` appended only when the user opted in (F1). */
export function helperLaunchArgs(launch: LaunchSpec, unlockEnabled: boolean): LaunchSpec {
  return unlockEnabled === true ? { ...launch, args: [...launch.args, UNLOCK_FLAG] } : launch;
}

/** The helper's only command-line argument (python/schlage_helper/__main__.py). */
export const UNLOCK_FLAG = "--unlock-enabled";

/** What the platform needs from the helper supervisor. `HelperClient` satisfies it. */
export interface PlatformHelper extends EventEmitter, AuthHelper, PollHelper {
  readonly generation: number;
  start(): void;
  shutdown(): Promise<void>;
  request<M extends RpcMethod>(method: M, params: MethodMap[M]["params"]): Promise<RpcResult<M>>;
}

/** Seams for tests. Homebridge passes only the first three constructor arguments. */
export interface PlatformDeps {
  ensureEnvironment?: (opts: EnsureOptions) => Promise<PythonEnvironment>;
  createHelper?: (launch: LaunchSpec, fetchOrder: FetchOrder, log: Logger, redactor: Redactor) => PlatformHelper;
  /** Defaults to the persisted LoginBudget in `<storage>/schlage-cloud/state.json`. */
  budget?: AuthBudget;
  storagePath?: string;
  pluginDir?: string;
  now?: () => number;
  random?: () => number;
}

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

interface LockLogState {
  unavailable: string | null;
  uncertain: string | null;
  current: string | null;
}

export class SchlagePlatform implements DynamicPlatformPlugin {
  readonly redactor = new Redactor();
  readonly log: Logger;
  readonly settings: Settings | null;
  readonly discovery: Discovery;
  private readonly clockSkew: ClockSkew;
  private readonly accessories = new Map<string, LockAccessory>();
  /** Cached accessories whose context this plugin cannot use, by UUID. Left alone. */
  private readonly foreign = new Map<string, PlatformAccessory>();
  private readonly logState = new Map<string, LockLogState>();
  private readonly auth: AuthController | null = null;
  private readonly poller: Poller | null = null;
  readonly commands: CommandController | null = null;
  private readonly now: () => number;
  private helperValue: PlatformHelper | null = null;
  private fetchOrderValue = new FetchOrder();
  private helperReady = false;
  private rebuilt = false;
  private stopped = false;
  /** F1: a helper reported an unlock setting different from ours. Latched until restart. */
  private unlockMismatch = false;
  private boundaryTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(hbLog: Logging, config: PlatformConfig, private readonly api: API, private readonly deps: PlatformDeps = {}) {
    // Parse first: it puts the credentials into the redactor before anything logs.
    const parsed = parseSettings(config, this.redactor);
    this.log = pluginLogger(hbLog, this.redactor, parsed.ok && parsed.settings.debugLogging);
    this.now = deps.now ?? Date.now;
    parsed.warnings.forEach((w) => this.log.warn(w));
    this.settings = parsed.ok ? parsed.settings : null;
    if (!parsed.ok) this.log.error(parsed.error);

    this.clockSkew = new ClockSkew(this.log);
    this.discovery = new Discovery({
      log: this.log,
      redactor: this.redactor,
      includeHomeKitModeLocks: this.settings?.includeHomeKitModeLocks ?? false,
      fetchOrder: () => this.fetchOrderValue,
      now: this.now,
    });

    if (this.settings) {
      const s = this.settings;
      const random = deps.random ?? Math.random;
      this.auth = new AuthController({
        credentials: { username: s.username, password: s.password },
        budget: deps.budget ?? new LoginBudget(storagePaths(this.storagePath).state, this.log, this.now),
        log: this.log,
        pollIntervalMs: s.pollIntervalS * 1000,
        now: this.now,
        random,
        onSignedInChange: (signedIn) => {
          if (signedIn) {
            this.poller?.kick();
            this.commands?.pump();
          }
          this.reevaluate();
        },
      });
      this.poller = new Poller({
        pollIntervalS: s.pollIntervalS,
        log: this.log,
        now: this.now,
        random,
        helper: () => (this.helperReady ? this.helperValue : null),
        canRead: () => this.helperReady && (this.auth?.signedIn ?? false) && !(this.commands?.pollingPaused ?? false),
        readTicket: () => this.commands?.readTicket() ?? 0,
        onResult: (result, generation, ticket) => {
          this.onList(result, generation);
          this.commands?.observe(result, generation, ticket);
        },
        onAuthFailure: (err) => this.auth?.readFailed(err) ?? false,
        onSettled: () => this.reevaluate(),
      });
      this.commands = new CommandController({
        log: this.log,
        now: this.now,
        unlockEnabled: s.unlockEnabled,
        helperUnlockAgrees: () => !this.unlockMismatch,
        helper: () => (this.helperReady ? this.helperValue : null),
        canCommand: () => this.helperReady && (this.auth?.signedIn ?? false),
        record: (deviceId) => this.discovery.get(deviceId),
        evaluate: (rec) => this.evaluateLock(rec),
        clockHint: () => this.clockSkew.hint(),
        applySnapshot: (snapshot, generation) => {
          if (this.discovery.applyCommandSnapshot(snapshot, generation)) this.accessories.get(snapshot.deviceId)?.applySnapshot(snapshot);
        },
        applyRefusal: (deviceId, reason, generation, fetchSeq) => this.discovery.applyCommandRefusal(deviceId, reason, generation, fetchSeq),
        applyList: (result, generation) => this.onList(result, generation),
        onReadFailure: (err) => void this.auth?.readFailed(err),
        changed: () => this.reevaluate(),
        ended: (deviceId) => {
          const rec = this.discovery.get(deviceId);
          if (rec) this.markLogged(rec);
          this.accessories.get(deviceId)?.resyncTarget();
        },
        resumePolling: (readNow) => {
          if (!this.poller?.running) return;
          if (readNow) this.poller.kick();
          else this.poller.resume();
        },
      });
    }

    api.on("didFinishLaunching", () => this.launch());
    api.on("shutdown", () => this.shutdown());
  }

  // ---------------------------------------------------------------- Homebridge hooks

  configureAccessory(accessory: PlatformAccessory): void {
    const rec = this.discovery.restore(accessory.context);
    if (rec === null) {
      this.foreign.set(accessory.UUID, accessory);
      this.log.warn("A cached accessory has no usable lock id; leaving it unchanged. Remove it in the Homebridge UI if it is stale.");
      return;
    }
    this.attach(rec, accessory);
  }

  private launch(): void {
    if (!this.settings) return;
    for (const rec of this.discovery.all()) {
      const acc = this.accessories.get(rec.deviceId);
      if (acc) this.log.info(`${rec.logId} is "${acc.accessory.displayName}" in HomeKit.`);
    }
    this.log.info(this.settings.unlockEnabled
      ? "Unlock from HomeKit is ON for supported locks (disableUnlock is off). Lock and unlock requests are each sent once and never retried."
      : "Unlock from HomeKit is off (disableUnlock is on, the default). Lock requests are sent for supported locks.");
    void this.startHelper(0);
  }

  private shutdown(): void {
    this.stopped = true;
    this.poller?.stop();
    this.commands?.stop();
    this.auth?.stop();
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    void this.helperValue?.shutdown();
  }

  /** For tests: stop everything and wait for the helper to exit. */
  async close(): Promise<void> {
    this.shutdown();
    await this.helperValue?.shutdown();
  }

  // ---------------------------------------------------------------- helper lifecycle

  private get storagePath(): string {
    return this.deps.storagePath ?? this.api.user.storagePath();
  }

  get helper(): PlatformHelper | null {
    return this.helperValue;
  }

  private async startHelper(attempt: number, forceRebuild = false): Promise<void> {
    const settings = this.settings;
    if (!settings || this.stopped) return;
    let env: PythonEnvironment;
    try {
      env = await (this.deps.ensureEnvironment ?? ensurePythonEnvironment)({
        storagePath: this.storagePath,
        pluginDir: this.deps.pluginDir ?? PLUGIN_DIR,
        pythonPath: settings.pythonPath,
        log: this.log,
        redactor: this.redactor,
        forceRebuild,
      });
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof PythonEnvError && err.retryable) {
        const delay = installRetryDelayMs(attempt);
        this.log.warn(`${err.message} Next attempt in ${Math.round(delay / 60_000)} min.`);
        this.retryTimer = setTimeout(() => void this.startHelper(attempt + 1, forceRebuild), delay);
      } else if (err instanceof PythonEnvError) {
        this.log.error(`${err.message} The locks show No Response until this is fixed and Homebridge restarts.`);
      } else {
        this.log.error("Preparing the Python environment failed unexpectedly. The locks show No Response until Homebridge restarts.");
      }
      return;
    }
    if (this.stopped) return;

    this.fetchOrderValue = new FetchOrder();
    const launch = helperLaunchArgs(env.launch, settings.unlockEnabled);
    const helper = this.deps.createHelper
      ? this.deps.createHelper(launch, this.fetchOrderValue, this.log, this.redactor)
      : new HelperClient({ launch, log: this.log, fetchOrder: this.fetchOrderValue, redactor: this.redactor });
    this.helperValue = helper;

    helper.on("settled", (e: { method?: string }) => {
      // The command worker is free only once set_locked really settled (D11 guard).
      if (helper === this.helperValue && e.method === "set_locked") this.commands?.pump();
    });
    helper.on("ready", (e?: { hello?: HelloResult }) => {
      if (helper !== this.helperValue || this.stopped) return;
      this.checkHelperUnlock(e?.hello);
      this.helperReady = true;
      this.auth?.helperReady(helper);
      this.reevaluate();
    });
    helper.on("exited", () => {
      if (helper !== this.helperValue) return;
      this.helperReady = false;
      this.auth?.helperLost();
      this.commands?.pump(); // a write the helper was still running has ended with it
      this.reevaluate();
    });
    helper.on("unhealthy", () => {
      if (helper !== this.helperValue || this.stopped) return;
      this.helperReady = false;
      this.auth?.helperLost();
      this.reevaluate();
      if (!this.rebuilt) {
        this.rebuilt = true;
        this.log.warn("Rebuilding the Python environment once, then starting the helper again.");
        void this.startHelper(0, true);
      } else {
        this.log.error("The Schlage helper failed its start-up check again after a rebuild. The locks show No Response until Homebridge restarts.");
      }
    });
    helper.start();
  }

  /** F1: the helper's own unlock setting (from its spawn flag) must match the plugin's. */
  private checkHelperUnlock(hello: HelloResult | undefined): void {
    const want = this.settings?.unlockEnabled ?? false;
    if (hello?.unlockEnabled === want) {
      this.log.info(`Helper unlock setting matches the plugin setting (${want ? "on" : "off"}).`);
      return;
    }
    this.unlockMismatch = true;
    this.log.error("Helper unlock setting does not match the plugin setting; unlock is refused until the plugin restarts.");
  }

  // ---------------------------------------------------------------- reads and accessories

  private onList(result: Parameters<Discovery["applyList"]>[0], generation: number): void {
    if (this.stopped) return;
    this.clockSkew.observe(result.clockSkewS);
    const out = this.discovery.applyList(result, generation);
    for (const s of out.added) {
      const rec = this.discovery.get(s.deviceId);
      if (rec) this.register(rec, s.name);
    }
    const persist = new Set(out.persist.map((r) => this.accessories.get(r.deviceId)?.accessory).filter((a): a is PlatformAccessory => a !== undefined));
    for (const rec of this.discovery.all()) {
      const acc = this.accessories.get(rec.deviceId);
      if (!acc || !rec.snapshot) continue;
      const hadBattery = acc.hasBattery;
      acc.applySnapshot(rec.snapshot);
      // A newly added Battery service should reach the accessory cache now.
      if (!hadBattery && acc.hasBattery && !out.added.some((s) => s.deviceId === rec.deviceId)) persist.add(acc.accessory);
    }
    if (persist.size > 0) this.api.updatePlatformAccessories([...persist]);
  }

  private register(rec: LockRecord, cloudName: string): void {
    const { hap } = this.api;
    const uuid = hap.uuid.generate(accessoryUuidSeed(rec.deviceId));
    const stale = this.foreign.get(uuid);
    if (stale) {
      // A cached accessory with this lock's UUID but an unreadable context: adopt it.
      this.foreign.delete(uuid);
      stale.context = rec.context;
      this.attach(rec, stale);
      this.api.updatePlatformAccessories([stale]);
      return;
    }
    const accessory = new this.api.platformAccessory(homeKitName(cloudName), uuid, hap.Categories.DOOR_LOCK);
    accessory.context = rec.context;
    this.attach(rec, accessory);
    this.api.registerPlatformAccessories(PACKAGE_NAME, PLATFORM_ALIAS, [accessory]);
    this.log.info(`${rec.logId} is "${accessory.displayName}" in HomeKit.`);
  }

  private attach(rec: LockRecord, accessory: PlatformAccessory): void {
    const lock = new LockAccessory({
      api: this.api,
      accessory,
      logId: rec.logId,
      deviceId: rec.deviceId,
      log: this.log,
      evaluate: () => this.evaluateLock(rec),
      onSet: (target) => this.commands?.handleSet(rec.deviceId, target) ?? Promise.reject(new Error("not configured")),
    });
    this.accessories.set(rec.deviceId, lock);
    if (rec.snapshot) lock.applySnapshot(rec.snapshot);
    lock.refresh();
  }

  private get globalView(): GlobalView {
    return {
      helperReady: this.helperReady,
      signedIn: this.auth?.signedIn ?? false,
      fetchStaleAfterMs: fetchStaleAfterMs(this.settings?.pollIntervalS ?? 30),
      lowBatteryThreshold: this.settings?.lowBatteryThreshold ?? 20,
    };
  }

  evaluateLock(rec: LockRecord): Evaluation {
    return evaluate(rec, this.globalView, this.now());
  }

  /** Re-evaluate every lock, push changes, log transitions, and arm the next time boundary. */
  private reevaluate(): void {
    if (this.boundaryTimer) {
      clearTimeout(this.boundaryTimer);
      this.boundaryTimer = null;
    }
    const now = this.now();
    const global = this.globalView;
    let next: number | null = null;
    for (const rec of this.discovery.all()) {
      const acc = this.accessories.get(rec.deviceId);
      if (!acc) continue;
      acc.refresh();
      this.logTransition(rec, evaluate(rec, global, now));
      const b = nextBoundary(rec, global, now);
      if (b !== null && (next === null || b < next)) next = b;
    }
    if (next !== null && !this.stopped) {
      this.boundaryTimer = setTimeout(() => this.reevaluate(), Math.max(next - now, 0));
    }
  }

  /**
   * The command controller logged this lock's outcome: take its current state
   * as logged, so the next evaluation does not repeat it. A No Response state
   * is left alone, so "available" is still logged when it comes back.
   */
  private markLogged(rec: LockRecord): void {
    const prev = this.logState.get(rec.deviceId);
    const ev = this.evaluateLock(rec);
    if (prev === undefined || prev.unavailable !== null || ev.unavailable !== null) return;
    this.logState.set(rec.deviceId, { unavailable: null, uncertain: ev.uncertain, current: ev.current });
  }

  private logTransition(rec: LockRecord, ev: Evaluation): void {
    const prev = this.logState.get(rec.deviceId) ?? { unavailable: "start", uncertain: null, current: null };
    const next: LockLogState = { unavailable: ev.unavailable, uncertain: ev.uncertain, current: ev.current };
    this.logState.set(rec.deviceId, next);
    // A command (or its unknown outcome) is logged by the command controller.
    if (this.commands?.owns(rec.deviceId) && next.unavailable === null) return;
    if (next.unavailable !== null) {
      // The start-up state is No Response already, and its other reasons have
      // log lines of their own: log only a real change, or a lock that becomes
      // disconnected, which nothing else reports.
      const disconnected = next.unavailable === "disconnected";
      if (prev.unavailable === null || (disconnected && prev.unavailable !== "disconnected")) {
        const hint = disconnected ? guestHint(rec.snapshot) : "";
        this.log.info(`${rec.logId}: No Response (${next.unavailable.replace(/_/g, " ")}).${hint}`);
      }
      return;
    }
    const state = (next.current ?? "unknown").toUpperCase();
    const why = next.uncertain ? ` (${next.uncertain.replace(/_/g, " ")})` : "";
    const hint = next.uncertain === "contact_stale" ? this.clockSkew.hint() : "";
    const action = rec.snapshot ? `; last action: ${actionText(rec.actionKind)}` : "";
    if (prev.unavailable !== null) {
      this.log.info(`${rec.logId}: available, ${state}${why} (reported by the Schlage cloud${action}).${hint}`);
    } else if (prev.current !== next.current || prev.uncertain !== next.uncertain) {
      this.log.info(`${rec.logId} now ${state}${why} (reported by the Schlage cloud${action}).${hint}`);
    }
  }
}
