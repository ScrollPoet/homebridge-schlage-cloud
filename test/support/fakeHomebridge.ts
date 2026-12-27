/**
 * A minimal stand-in for Homebridge's API object, built around the REAL
 * HAP-NodeJS (`@homebridge/hap-nodejs`, as shipped with Homebridge 2.5.1).
 * Services, characteristics, onGet/onSet, updateCharacteristic and
 * HapStatusError all behave as they do under Homebridge. No server is
 * started and nothing is published on the network.
 */
import { EventEmitter } from "node:events";
import hap from "@homebridge/hap-nodejs";
import type { API, Characteristic, CharacteristicValue, PlatformAccessory } from "homebridge";

export { hap };

/** Mirrors homebridge's PlatformAccessory surface used by the plugin. */
export class FakePlatformAccessory {
  readonly hapAccessory: InstanceType<typeof hap.Accessory>;
  context: Record<string, unknown> = {};
  constructor(public displayName: string, public UUID: string, public category?: number) {
    this.hapAccessory = new hap.Accessory(displayName, UUID);
  }
  get services() {
    return this.hapAccessory.services;
  }
  getService(s: Parameters<InstanceType<typeof hap.Accessory>["getService"]>[0]) {
    return this.hapAccessory.getService(s);
  }
  addService(...args: unknown[]) {
    return (this.hapAccessory.addService as (...a: unknown[]) => unknown)(...args);
  }
}

export class FakeApi extends EventEmitter {
  readonly hap = hap;
  readonly platformAccessory = FakePlatformAccessory;
  readonly registered: FakePlatformAccessory[] = [];
  readonly updated: FakePlatformAccessory[][] = [];
  readonly unregistered: FakePlatformAccessory[][] = [];
  readonly user: { storagePath: () => string };

  constructor(storagePath: string) {
    super();
    this.user = { storagePath: () => storagePath };
  }
  registerPlatformAccessories(plugin: string, platform: string, accessories: FakePlatformAccessory[]): void {
    if (plugin !== "homebridge-schlage-cloud" || platform !== "SchlageCloud") throw new Error("wrong identifiers");
    this.registered.push(...accessories);
  }
  updatePlatformAccessories(accessories: FakePlatformAccessory[]): void {
    this.updated.push(accessories);
  }
  unregisterPlatformAccessories(_p: string, _n: string, accessories: FakePlatformAccessory[]): void {
    this.unregistered.push(accessories);
  }
  asApi(): API {
    return this as unknown as API;
  }
  launch(): void {
    this.emit("didFinishLaunching");
  }
}

export function asPlatformAccessory(a: FakePlatformAccessory): PlatformAccessory {
  return a as unknown as PlatformAccessory;
}

export type Read = { value: CharacteristicValue | null } | { status: number };

/** Read a characteristic the way a HomeKit controller does. */
export async function read(c: Characteristic): Promise<Read> {
  try {
    return { value: await c.handleGetRequest() };
  } catch (e) {
    return { status: typeof e === "number" ? e : (e as { hapStatus: number }).hapStatus };
  }
}

/** Write a characteristic the way a HomeKit controller does. */
export async function write(c: Characteristic, value: CharacteristicValue): Promise<{ ok: true } | { status: number }> {
  try {
    await c.handleSetRequest(value);
    return { ok: true };
  } catch (e) {
    return { status: typeof e === "number" ? e : (e as { hapStatus: number }).hapStatus };
  }
}

/** The values HAP-NodeJS would send to subscribed controllers: changed values and explicit events (`Accessory` drops the rest). */
export function events(c: Characteristic): unknown[] {
  const sent: unknown[] = [];
  c.on("change", (e) => {
    if (e.reason === "event" || e.oldValue !== e.newValue) sent.push(e.newValue);
  });
  return sent;
}

export const NO_RESPONSE = { status: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE };
