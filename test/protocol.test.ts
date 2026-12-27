import { describe, expect, it } from "vitest";
import {
  encodeRequest,
  frameResponse,
  FramingError,
  MAX_LINE_BYTES,
  RequestTooLargeError,
  ResponseShapeError,
  SNAPSHOT_FIELDS,
  validateError,
  validateResult,
  validateSnapshot,
  validateWriteAttempted,
} from "../src/helper/protocol.js";

// A synthetic snapshot in the exact shape the helper emits (docs/protocol.md).
function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deviceId: "00000000-0000-4000-8000-00000000a001",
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
    fetchSeq: 3,
    ...overrides,
  };
}

describe("encodeRequest", () => {
  it("writes one JSON line and omits empty params", () => {
    expect(encodeRequest(1, "hello", {})).toBe('{"id":1,"method":"hello"}\n');
    expect(encodeRequest(2, "set_locked", { deviceId: "d", locked: true, allowUnlock: false, unlockUnresolved: false, sendBy: null })).toBe(
      '{"id":2,"method":"set_locked","params":{"deviceId":"d","locked":true,"allowUnlock":false,"unlockUnresolved":false,"sendBy":null}}\n',
    );
  });

  it("escapes newlines inside values, so a value cannot split the line", () => {
    const line = encodeRequest(3, "login", { username: "a\nb", password: "c\u2028d" });
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });

  it("rejects oversized requests and bad ids", () => {
    expect(() => encodeRequest(4, "login", { username: "u", password: "x".repeat(MAX_LINE_BYTES) })).toThrow(
      RequestTooLargeError,
    );
    expect(() => encodeRequest(-1, "hello", {})).toThrow(RangeError);
    expect(() => encodeRequest(1.5, "hello", {})).toThrow(RangeError);
  });

  it("never puts request params in an error message", () => {
    try {
      encodeRequest(5, "login", { username: "u", password: "synthetic-secret".repeat(5000) });
    } catch (err) {
      expect(String(err)).not.toContain("synthetic-secret");
    }
  });
});

describe("frameResponse", () => {
  it("frames ok and error responses", () => {
    expect(frameResponse('{"id":1,"ok":true,"result":{}}')).toEqual({ id: 1, ok: true, result: {} });
    expect(frameResponse('{"id":null,"ok":false,"error":{"kind":"protocol"}}').ok).toBe(false);
  });

  it.each([
    ["not_json", "Traceback (most recent call last):"],
    ["not_object", "[1,2]"],
    ["bad_id", '{"id":-1,"ok":true,"result":{}}'],
    ["bad_id", '{"id":{},"ok":true,"result":{}}'],
    ["bad_ok", '{"id":1,"ok":"yes","result":{}}'],
    ["bad_fields", '{"id":1,"ok":true,"result":{},"extra":1}'],
    ["bad_fields", '{"id":1,"ok":false,"error":{},"result":{}}'],
  ])("raises FramingError(%s) without echoing the line", (reason, line) => {
    try {
      frameResponse(line);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(FramingError);
      expect((err as FramingError).reason).toBe(reason);
      expect((err as Error).message).not.toContain("Traceback");
    }
  });
});

describe("validateSnapshot", () => {
  it("accepts the documented shape and keeps field order", () => {
    const s = validateSnapshot(snapshot(), "s");
    expect(Object.keys(s)).toEqual([...SNAPSHOT_FIELDS]);
  });

  it.each([
    ["lockState", "open"],
    ["commandPolicy", "pending_d14"],
    ["batteryLevel", 101],
    ["batteryLevel", 50.5],
    ["lastContactAt", "2026-01-01T00:00:00Z"],
    ["lastContactAt", "2026-01-01T00:00:00.000000+00:00"],
    ["fetchSeq", 0],
    ["contactStaleAfterS", 0],
    ["deviceId", ""],
    ["connected", "true"],
  ])("rejects %s = %j, naming the field but not the value", (field, value) => {
    try {
      validateSnapshot(snapshot({ [field]: value }), "result.locks[0]");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ResponseShapeError);
      expect((err as ResponseShapeError).path).toBe(`result.locks[0].${field}`);
    }
  });

  it("rejects missing and extra fields (e.g. a raw device field leaking through)", () => {
    const missing = snapshot();
    delete missing.contactStaleAfterS;
    expect(() => validateSnapshot(missing, "s")).toThrow(ResponseShapeError);
    expect(() => validateSnapshot(snapshot({ macAddress: "02:00:00:00:00:01" }), "s")).toThrow(ResponseShapeError);
  });

  it("accepts nulls where the protocol allows them", () => {
    const s = validateSnapshot(
      snapshot({ batteryLevel: null, firmwareVersion: null, lastContactAt: null, contactSource: "none" }),
      "s",
    );
    expect(s.lastContactAt).toBeNull();
  });
});

describe("validateResult", () => {
  it("validates hello", () => {
    const hello = { protocol: 1, helperVersion: "0.0.0", python: "3.14.9", backend: "available", pyschlage: "2026.11.2", loginCount: 0, unlockEnabled: false };
    expect(validateResult("hello", hello)).toEqual(hello);
    expect(validateResult("hello", { ...hello, unlockEnabled: true }).unlockEnabled).toBe(true);
    expect(() => validateResult("hello", { ...hello, backend: "maybe" })).toThrow(ResponseShapeError);
    // F1: the helper's unlock setting must be a real boolean, and present.
    for (const bad of ["true", 1, null]) {
      expect(() => validateResult("hello", { ...hello, unlockEnabled: bad })).toThrow(ResponseShapeError);
    }
    const { unlockEnabled: _omit, ...missing } = hello;
    expect(() => validateResult("hello", missing)).toThrow(ResponseShapeError);
  });

  it("validates list_locks and requires every snapshot to carry the read's fetchSeq", () => {
    expect(validateResult("list_locks", { locks: [snapshot()], skipped: 0, fetchSeq: 3, clockSkewS: null }).locks).toHaveLength(1);
    expect(() => validateResult("list_locks", { locks: [snapshot()], skipped: 0, fetchSeq: 4, clockSkewS: null })).toThrow(ResponseShapeError);
  });

  it("validates clockSkewS: whole seconds or null, and present", () => {
    const list = { locks: [], skipped: 0, fetchSeq: 1 };
    for (const good of [0, 121, -10_800, null]) {
      expect(validateResult("list_locks", { ...list, clockSkewS: good }).clockSkewS).toBe(good);
    }
    for (const bad of [1.5, "3", true, 1e13]) {
      expect(() => validateResult("list_locks", { ...list, clockSkewS: bad })).toThrow(ResponseShapeError);
    }
    expect(() => validateResult("list_locks", list)).toThrow(ResponseShapeError);
  });

  it("validates each set_locked outcome", () => {
    expect(validateResult("set_locked", { outcome: "refused", reason: "no_contact_time", fetchSeq: 3 }).outcome).toBe("refused");
    expect(validateResult("set_locked", { outcome: "already", snapshot: snapshot(), fetchSeq: 3 }).outcome).toBe("already");
    const pre = "2026-01-01T00:00:00.000000Z";
    expect(validateResult("set_locked", { outcome: "accepted", preConnectivityUpdatedAt: pre, preSnapshot: snapshot(), fetchSeq: 3 }))
      .toMatchObject({ outcome: "accepted", preConnectivityUpdatedAt: pre });
    // The old field name, a missing or null clock, or one that differs from the pre-write snapshot are bugs.
    expect(() => validateResult("set_locked", { outcome: "accepted", preLastTalkedTime: pre, preSnapshot: snapshot(), fetchSeq: 3 })).toThrow(ResponseShapeError);
    expect(() => validateResult("set_locked", { outcome: "accepted", preConnectivityUpdatedAt: null, preSnapshot: snapshot({ connectivityUpdatedAt: null }), fetchSeq: 3 })).toThrow(ResponseShapeError);
    expect(() => validateResult("set_locked", { outcome: "accepted", preConnectivityUpdatedAt: "2026-01-01T00:00:01.000000Z", preSnapshot: snapshot(), fetchSeq: 3 })).toThrow(ResponseShapeError);
    expect(() => validateResult("set_locked", { outcome: "refused", reason: "because", fetchSeq: 3 })).toThrow(ResponseShapeError);
    expect(() => validateResult("set_locked", { outcome: "confirmed", fetchSeq: 3 })).toThrow(ResponseShapeError);
  });

  it("knows the M5a action kinds and the command clock", () => {
    for (const kind of ["auto_lock", "cloud_query"]) {
      expect(validateSnapshot(snapshot({ lastActionKind: kind }), "s").lastActionKind).toBe(kind);
    }
    expect(validateSnapshot(snapshot({ connectivityUpdatedAt: null }), "s").connectivityUpdatedAt).toBeNull();
    expect(() => validateSnapshot(snapshot({ connectivityUpdatedAt: "2026-01-01T00:00:00Z" }), "s")).toThrow(ResponseShapeError);
    const { connectivityUpdatedAt: _, ...without } = snapshot();
    expect(() => validateSnapshot(without, "s")).toThrow(ResponseShapeError);
  });

  it("requires empty results for login and shutdown", () => {
    expect(validateResult("login", {})).toEqual({});
    expect(() => validateResult("login", { token: "x" })).toThrow(ResponseShapeError);
  });
});

describe("validateError and writeAttempted", () => {
  const err = { kind: "timeout", subkind: "read", httpStatus: null, excType: "requests.exceptions.ReadTimeout", message: "fixed" };

  it("accepts documented kinds only", () => {
    expect(validateError(err).kind).toBe("timeout");
    expect(() => validateError({ ...err, kind: "local" })).toThrow(ResponseShapeError);
    expect(() => validateError({ ...err, httpStatus: 600 })).toThrow(ResponseShapeError);
  });

  it("requires writeAttempted on set_locked errors except protocol errors", () => {
    expect(validateWriteAttempted("set_locked", "timeout", true)).toBe(true);
    expect(() => validateWriteAttempted("set_locked", "timeout", undefined)).toThrow(ResponseShapeError);
    expect(validateWriteAttempted("set_locked", "protocol", undefined)).toBe(false);
    expect(validateWriteAttempted("list_locks", "timeout", undefined)).toBeUndefined();
    expect(() => validateWriteAttempted("list_locks", "timeout", false)).toThrow(ResponseShapeError);
  });
});
