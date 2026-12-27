/**
 * One lock as a HomeKit accessory (plan §5): AccessoryInformation,
 * LockMechanism and, once the lock has reported a battery level, Battery.
 *
 * - `onGet` answers from the in-memory evaluation (stateMapping.ts) and never
 *   waits on the cloud. An unavailable answer throws
 *   SERVICE_COMMUNICATION_FAILURE, which HomeKit shows as No Response.
 * - Changes are pushed with `updateCharacteristic`: the value, or a
 *   `HapStatusError` when a characteristic becomes unavailable. Unchanged
 *   answers are not pushed again. HAP-NodeJS sends subscribers no event for an
 *   error, so losing a lock is announced as LockCurrentState UNKNOWN, and its
 *   return always as an event. A read in between still gets the error.
 * - Writes to `LockTargetState` go to the command controller. Its
 *   `CommandError` becomes the matching HAP status (`busy` is
 *   RESOURCE_BUSY: "try again", F11); after a refusal, and whenever a
 *   command ends, the target is pushed back in step with the evaluation so
 *   the Home app does not stay on the request.
 */
import type { API, Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from "homebridge";
import { CommandError, type CommandStatus } from "./commandController.js";
import type { LockSnapshot } from "./helper/protocol.js";
import { serialNumber } from "./ids.js";
import type { Logger } from "./logger.js";
import type { Answer, Evaluation, TargetState } from "./stateMapping.js";

export const MANUFACTURER = "Schlage";
export const FALLBACK_MODEL = "Schlage lock";
/** HAP's FirmwareRevision form: x[.y[.z]], digits only. */
const FIRMWARE_RE = /^\d+(?:\.\d+){0,2}$/;

type CharType = WithUUID<new () => Characteristic>;

export interface LockAccessoryOptions {
  api: API;
  accessory: PlatformAccessory;
  logId: string;
  deviceId: string;
  log: Logger;
  /** The current evaluation for this lock. */
  evaluate: () => Evaluation;
  /** A HomeKit write of LockTargetState (null: not a valid target). Throws `CommandError`. */
  onSet: (target: TargetState | null) => Promise<void>;
}

export class LockAccessory {
  private readonly api: API;
  readonly accessory: PlatformAccessory;
  private readonly log: Logger;
  private readonly lock: Service;
  private battery: Service | undefined;
  /** What was last pushed, per characteristic UUID: a value, or "error". */
  private readonly pushed = new Map<string, CharacteristicValue | "error">();
  private firmwareWarned = false;

  constructor(private readonly opts: LockAccessoryOptions) {
    this.api = opts.api;
    this.accessory = opts.accessory;
    this.log = opts.log;
    const { Service: S, Characteristic: C } = this.api.hap;

    const info = this.accessory.getService(S.AccessoryInformation) ?? this.accessory.addService(S.AccessoryInformation);
    info.setCharacteristic(C.Manufacturer, MANUFACTURER);
    info.setCharacteristic(C.SerialNumber, serialNumber(opts.deviceId));
    if (!info.getCharacteristic(C.Model).value) info.setCharacteristic(C.Model, FALLBACK_MODEL);

    this.lock = this.accessory.getService(S.LockMechanism) ?? this.accessory.addService(S.LockMechanism, this.accessory.displayName);
    this.lock.getCharacteristic(C.LockCurrentState).onGet(() => this.answer(C.LockCurrentState));
    this.lock.getCharacteristic(C.LockTargetState)
      .onGet(() => this.answer(C.LockTargetState))
      .onSet((value) => this.handleWrite(value));

    const cachedBattery = this.accessory.getService(S.Battery);
    if (cachedBattery) this.wireBattery(cachedBattery);
  }

  /** Model, firmware and the battery service follow the latest snapshot. */
  applySnapshot(s: LockSnapshot): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const info = this.accessory.getService(S.AccessoryInformation);
    if (info) {
      if (s.modelName.trim() !== "") info.updateCharacteristic(C.Model, s.modelName.trim());
      if (s.firmwareVersion !== null && FIRMWARE_RE.test(s.firmwareVersion)) {
        info.updateCharacteristic(C.FirmwareRevision, s.firmwareVersion);
      } else if (s.firmwareVersion !== null && !this.firmwareWarned) {
        this.firmwareWarned = true;
        this.log.debug(`${this.opts.logId}: firmware version is not in HomeKit's x.y.z form; not shown.`);
      }
    }
    if (!this.battery && s.batteryLevel !== null) {
      this.wireBattery(this.accessory.addService(S.Battery, `${this.accessory.displayName} Battery`));
    }
  }

  /** Push every characteristic whose answer changed. */
  refresh(): void {
    const { Characteristic: C } = this.api.hap;
    const ev = this.opts.evaluate();
    this.push(this.lock, C.LockCurrentState, this.currentValue(ev));
    this.push(this.lock, C.LockTargetState, this.targetValue(ev));
    if (this.battery) {
      this.push(this.battery, C.BatteryLevel, ev.batteryLevel);
      this.push(this.battery, C.StatusLowBattery, this.lowValue(ev));
      this.push(this.battery, C.ChargingState, ev.unavailable ? null : C.ChargingState.NOT_CHARGEABLE);
    }
  }

  get hasBattery(): boolean {
    return this.battery !== undefined;
  }

  // ---------------------------------------------------------------- internals

  private wireBattery(service: Service): void {
    const { Characteristic: C } = this.api.hap;
    this.battery = service;
    service.getCharacteristic(C.BatteryLevel).onGet(() => this.answer(C.BatteryLevel));
    service.getCharacteristic(C.StatusLowBattery).onGet(() => this.answer(C.StatusLowBattery));
    service.getCharacteristic(C.ChargingState).onGet(() => this.answer(C.ChargingState));
  }

  private answer(type: CharType): CharacteristicValue {
    const { Characteristic: C } = this.api.hap;
    const ev = this.opts.evaluate();
    let v: Answer<number>;
    switch (type.UUID) {
      case C.LockCurrentState.UUID: v = this.currentValue(ev); break;
      case C.LockTargetState.UUID: v = this.targetValue(ev); break;
      case C.BatteryLevel.UUID: v = ev.batteryLevel; break;
      case C.StatusLowBattery.UUID: v = this.lowValue(ev); break;
      case C.ChargingState.UUID: v = ev.unavailable ? null : C.ChargingState.NOT_CHARGEABLE; break;
      default: v = null;
    }
    if (v === null) throw this.unavailableError();
    return v;
  }

  private async handleWrite(value: CharacteristicValue): Promise<void> {
    const { Characteristic: C, HapStatusError, HAPStatus } = this.api.hap;
    const T = C.LockTargetState;
    const target: TargetState | null = value === T.SECURED ? "secured" : value === T.UNSECURED ? "unsecured" : null;
    try {
      await this.opts.onSet(target);
    } catch (err) {
      this.resyncTarget();
      const status: CommandStatus = err instanceof CommandError ? err.status : "communication";
      throw new HapStatusError(hapStatusFor(status, HAPStatus));
    }
  }

  /** Push the target again from the evaluation, after HAP-NodeJS has finished the current write. */
  resyncTarget(): void {
    const { Characteristic: C } = this.api.hap;
    setImmediate(() => {
      this.pushed.delete(C.LockTargetState.UUID);
      this.refresh();
    });
  }

  private currentValue(ev: Evaluation): Answer<number> {
    const S = this.api.hap.Characteristic.LockCurrentState;
    switch (ev.current) {
      case "secured": return S.SECURED;
      case "unsecured": return S.UNSECURED;
      case "jammed": return S.JAMMED;
      case "unknown": return S.UNKNOWN;
      default: return null;
    }
  }

  private targetValue(ev: Evaluation): Answer<number> {
    const T = this.api.hap.Characteristic.LockTargetState;
    if (ev.target === null) return null;
    return ev.target === "secured" ? T.SECURED : T.UNSECURED;
  }

  private lowValue(ev: Evaluation): Answer<number> {
    const L = this.api.hap.Characteristic.StatusLowBattery;
    if (ev.lowBattery === null) return null;
    return ev.lowBattery ? L.BATTERY_LEVEL_LOW : L.BATTERY_LEVEL_NORMAL;
  }

  private push(service: Service, type: CharType, value: Answer<number>): void {
    const key: CharacteristicValue | "error" = value === null ? "error" : value;
    const previous = this.pushed.get(type.UUID);
    if (previous === key) return;
    this.pushed.set(type.UUID, key);
    const Current = this.api.hap.Characteristic.LockCurrentState;
    if (type.UUID === Current.UUID && (value === null || previous === "error")) {
      service.getCharacteristic(type).sendEventNotification(value ?? Current.UNKNOWN);
    }
    if (value === null) service.updateCharacteristic(type, this.unavailableError());
    else service.updateCharacteristic(type, value);
  }

  private unavailableError(): Error {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
}

/** The HAP status for a refused write. */
export function hapStatusFor(
  status: CommandStatus,
  HAPStatus: Pick<API["hap"]["HAPStatus"], "NOT_ALLOWED_IN_CURRENT_STATE" | "INVALID_VALUE_IN_REQUEST" | "RESOURCE_BUSY" | "SERVICE_COMMUNICATION_FAILURE">,
): number {
  switch (status) {
    case "not_allowed": return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;
    case "invalid": return HAPStatus.INVALID_VALUE_IN_REQUEST;
    case "busy": return HAPStatus.RESOURCE_BUSY;
    default: return HAPStatus.SERVICE_COMMUNICATION_FAILURE;
  }
}
