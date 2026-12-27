import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthController, UNWRITABLE_RETRY_MS, WORKER_WAIT_MS, type AuthBudget, type AuthHelper } from "../src/auth.js";
import type { RpcFailure, RpcResult } from "../src/helper/helperClient.js";
import type { BudgetDecision } from "../src/helper/loginBudget.js";
import { RecordingLogger } from "./support/logger.js";

const CREDS = { username: "synthetic.auth@example.invalid", password: ["synthetic", "auth", "pw"].join("-") };
const POLL_MS = 30_000;

function fail(kind: RpcFailure["kind"], subkind: string | null = null): RpcResult<"login"> {
  return { ok: false, error: { kind, subkind, httpStatus: null, excType: null, outcomeUnknown: false }, generation: 1 };
}
const OK: RpcResult<"login"> = { ok: true, result: {}, generation: 1 };

class FakeHelper implements AuthHelper {
  generation = 1;
  logins: Array<{ username: string; password: string }> = [];
  replies: Array<RpcResult<"login"> | Promise<RpcResult<"login">>> = [];
  busy = { read: false, command: false };
  shutdowns = 0;
  request(_m: "login", params: { username: string; password: string }): Promise<RpcResult<"login">> {
    this.logins.push(params);
    return Promise.resolve(this.replies.shift() ?? OK);
  }
  isWorkerBusy(w: "read" | "command"): boolean {
    return this.busy[w];
  }
  async shutdown(): Promise<void> {
    this.shutdowns += 1;
  }
}

class FakeBudget implements AuthBudget {
  decisions: BudgetDecision[] = [];
  calls = 0;
  async tryAcquire(): Promise<BudgetDecision> {
    this.calls += 1;
    return this.decisions.shift() ?? { allowed: true, attemptsInWindow: 1 };
  }
}

let log: RecordingLogger;
let budget: FakeBudget;
let helper: FakeHelper;
let changes: boolean[];
let auth: AuthController;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  log = new RecordingLogger();
  budget = new FakeBudget();
  helper = new FakeHelper();
  changes = [];
  auth = new AuthController({
    credentials: CREDS, budget, log, pollIntervalMs: POLL_MS, random: () => 0.5,
    onSignedInChange: (s) => changes.push(s),
  });
});

afterEach(() => {
  auth.stop();
  vi.useRealTimers();
  expect(log.text()).not.toContain(CREDS.password);
  expect(log.text()).not.toContain(CREDS.username);
});

const settle = () => vi.advanceTimersByTimeAsync(0);

async function signIn(): Promise<void> {
  auth.helperReady(helper);
  await settle();
  expect(auth.state).toBe("session_ok");
}

describe("first sign-in", () => {
  it("signs in once and reports the change", async () => {
    await signIn();
    expect(helper.logins).toEqual([CREDS]);
    expect(changes).toEqual([true]);
    expect(log.at("info")).toEqual(["Signed in to the Schlage cloud."]);
  });

  for (const kind of ["auth_rejected", "auth_action_required", "auth_unsupported"] as const) {
    it(`${kind} latches, shuts the helper down and never signs in again`, async () => {
      helper.replies.push(fail(kind));
      auth.helperReady(helper);
      await settle();
      expect(auth.state).toBe("halted");
      expect(helper.shutdowns).toBe(1);
      expect(log.at("error")).toHaveLength(1);
      expect(log.at("error")[0]).toMatch(/will not sign in again until Homebridge restarts/);
      auth.helperReady(new FakeHelper());
      auth.helperLost();
      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(helper.logins).toHaveLength(1);
      expect(budget.calls).toBe(1);
      expect(changes).toEqual([]);
    });
  }

  it("a rejected new token hints at a wrong clock; other failures do not", async () => {
    helper.replies.push(fail("internal", "token_verification"), fail("network"));
    auth.helperReady(helper);
    await settle();
    expect(log.at("warn")[0]).toMatch(/failed \(internal\/token_verification\); retrying in .*\. This computer's date or time may be wrong\.$/);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(log.at("warn")[1]).toMatch(/failed \(network\); retrying in [^.]*\.$/);
  });

  it("a transient failure retries after backoff, under the budget", async () => {
    helper.replies.push(fail("network"), fail("dns"), OK);
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("backoff");
    expect(log.at("warn")[0]).toBe("Signing in to the Schlage cloud failed (network); retrying in 30 s.");
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(helper.logins).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.logins).toHaveLength(2);
    // Same backoff class: doubles.
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(helper.logins).toHaveLength(3);
    expect(auth.state).toBe("session_ok");
    expect(budget.calls).toBe(3);
  });

  it("an auth rate limit waits 15 minutes", async () => {
    helper.replies.push(fail("rate_limited", "auth"));
    auth.helperReady(helper);
    await settle();
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(helper.logins).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.logins).toHaveLength(2);
  });

  it("a helper exit during sign-in waits for the next ready", async () => {
    helper.replies.push(fail("local", "helper_exited"));
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("idle");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(helper.logins).toHaveLength(1);
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("session_ok");
  });
});

describe("after a successful sign-in", () => {
  it("a read auth_rejected gets exactly one re-login", async () => {
    await signIn();
    expect(auth.readFailed({ kind: "auth_rejected", subkind: null })).toBe(true);
    await settle();
    expect(helper.logins).toHaveLength(2);
    expect(auth.state).toBe("session_ok");
    expect(changes).toEqual([true, false, true]);
    expect(log.at("info")).toContain("Signed in to the Schlage cloud again.");
  });

  it("if that re-login is rejected, it latches", async () => {
    await signIn();
    helper.replies.push(fail("auth_rejected"));
    auth.readFailed({ kind: "auth_rejected", subkind: null });
    await settle();
    expect(auth.state).toBe("halted");
    expect(helper.shutdowns).toBe(1);
  });

  it("C2: a transient failure of the re-login does not use it up", async () => {
    await signIn();
    helper.replies.push(fail("timeout", "read"), fail("cloud"), OK);
    auth.readFailed({ kind: "auth_rejected", subkind: null });
    await settle();
    expect(auth.state).toBe("backoff");
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(auth.state).toBe("session_ok");
    expect(helper.logins).toHaveLength(4);
  });

  it("a helper restart owes one sign-in; rejected, it latches", async () => {
    await signIn();
    auth.helperLost();
    expect(changes).toEqual([true, false]);
    helper.replies.push(fail("auth_rejected"));
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("halted");
  });

  it("not_authenticated from a read also signs in again", async () => {
    await signIn();
    expect(auth.readFailed({ kind: "internal", subkind: "not_authenticated" })).toBe(true);
    await settle();
    expect(helper.logins).toHaveLength(2);
  });

  it("a 401 and other read failures are not auth's business", async () => {
    await signIn();
    for (const kind of ["session_expired", "network", "cloud", "forbidden", "rate_limited"] as const) {
      expect(auth.readFailed({ kind, subkind: null })).toBe(false);
    }
    expect(auth.readFailed({ kind: "internal", subkind: "unexpected" })).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(helper.logins).toHaveLength(1);
  });

  it("a login result from a helper that was replaced meanwhile is ignored", async () => {
    let release!: (r: RpcResult<"login">) => void;
    helper.replies.push(new Promise((r) => (release = r)));
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("logging_in");
    auth.helperLost();
    release(OK);
    await settle();
    expect(auth.state).toBe("idle");
    expect(changes).toEqual([]);
  });
});

describe("budget and worker gating", () => {
  it("waits for the budget, logging once", async () => {
    budget.decisions.push(
      { allowed: false, reason: "exhausted", nextAllowedAt: 10 * 60_000 },
      { allowed: false, reason: "exhausted", nextAllowedAt: 20 * 60_000 },
    );
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("waiting_budget");
    expect(log.at("warn")).toEqual(["Sign-in limit reached (3 per hour); next attempt in 10 min."]);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    expect(budget.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    expect(helper.logins).toHaveLength(1);
    expect(auth.state).toBe("session_ok");
    expect(log.at("warn")).toHaveLength(1);
  });

  it("an unwritable budget file blocks sign-in and retries in 15 minutes", async () => {
    budget.decisions.push({ allowed: false, reason: "state_unwritable", nextAllowedAt: null });
    auth.helperReady(helper);
    await settle();
    expect(helper.logins).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(UNWRITABLE_RETRY_MS);
    expect(helper.logins).toHaveLength(1);
  });

  it("waits while the command or read worker is busy, without spending budget", async () => {
    helper.busy.command = true;
    auth.helperReady(helper);
    await vi.advanceTimersByTimeAsync(5 * WORKER_WAIT_MS);
    expect(budget.calls).toBe(0);
    helper.busy.command = false;
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_MS);
    expect(helper.logins).toHaveLength(1);
  });
});

describe("H1: unexpected errors", () => {
  it("a throw inside a sign-in attempt is logged by class name and retried with backoff, never unhandled", async () => {
    let throws = 1;
    const original = helper.request.bind(helper);
    helper.request = (m, p) => {
      if (throws-- > 0) throw new TypeError("synthetic detail that must not be logged");
      return original(m, p);
    };
    auth.helperReady(helper);
    await settle();
    expect(auth.state).toBe("backoff");
    expect(log.at("error")).toEqual(["Signing in stopped on an unexpected error (TypeError); next attempt in 30 s."]);
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(helper.logins).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(auth.state).toBe("session_ok");
    expect(helper.logins).toEqual([CREDS]);
    expect(budget.calls).toBe(2);
    expect(log.text()).not.toContain("synthetic detail");
  });
});
