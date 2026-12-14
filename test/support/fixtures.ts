/** Synthetic protocol fixtures. Nothing here comes from a real account or lock. */
export const SYNTHETIC_DEVICE_ID = "00000000-0000-4000-8000-00000000a001";

export function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deviceId: SYNTHETIC_DEVICE_ID,
    name: "Synthetic Door",
    modelName: "Synthetic Model",
    deviceType: "be489wifi",
    family: "encode",
    maturity: "standard",
    transportClass: "wifi",
    commandPolicy: "eligible",
    documentedType: true,
    connected: true,
    lockState: "locked",
    batteryLevel: 80,
    batteryLow: "normal",
    operatingMode: "not_reported",
    doorState: "not_reported",
    firmwareVersion: "0.0.0-synthetic",
    lastActionKind: "thumbturn",
    lastContactAt: "2026-01-01T00:00:00.000000Z",
    contactSource: "connectivityUpdated",
    contactStaleAfterS: 7320,
    connectivityUpdatedAt: "2026-01-01T00:00:00.000000Z",
    fetchedAt: "2026-01-01T00:01:00.000000Z",
    fetchSeq: 1,
    ...overrides,
  };
}

export const HELLO = {
  protocol: 1,
  helperVersion: "0.0.0",
  python: "3.14.9",
  backend: "available",
  pyschlage: "2026.11.2",
  loginCount: 0,
  unlockEnabled: false,
};
