/**
 * Sign-in state machine (plan §3, D4, decisions C2 and C3).
 *
 * - **Latch.** Any auth-class answer to a login (`auth_rejected`,
 *   `auth_action_required`, `auth_unsupported`) latches: no further login in
 *   this process, the helper is shut down (C3), and the locks show No
 *   Response. Only a restart clears it (saving new credentials in the
 *   Homebridge UI restarts the child bridge). Every login is either the first
 *   since start or the single re-login owed after a previous success, so this
 *   is exactly plan §3's rule.
 * - **One re-login after success.** A read answered `auth_rejected` (or
 *   `internal/not_authenticated`) after a successful sign-in, and every helper
 *   restart after one, owes exactly one password login.
 * - **C2.** A transient failure of that login (network, DNS, timeout, cloud
 *   error, helper exit) does not use it up: the login is retried with
 *   backoff, and every attempt still costs login budget.
 * - **HTTP 401** (`session_expired`) is the poller's business: temporary,
 *   backoff, no login.
 * - **Budget.** At most 3 password logins per rolling hour, persisted
 *   (`LoginBudget`); an attempt is recorded before the login is sent.
 * - **Commands.** A login waits while the command worker is busy (plan §1).
 *   Always free in M4.
 *
 * Messages carry no account detail: the username and password are already in
 * the `Redactor`, and none of them is ever interpolated here.
 */
import type { RpcFailure, RpcResult } from "./helper/helperClient.js";
import type { MethodMap } from "./helper/protocol.js";
import type { BudgetDecision } from "./helper/loginBudget.js";
import { Backoff, minutes } from "./backoff.js";
import { errorName, type Logger } from "./logger.js";

export type AuthState = "idle" | "logging_in" | "session_ok" | "waiting_budget" | "backoff" | "halted" | "stopped";

export interface AuthHelper {
  readonly generation: number;
  request(method: "login", params: MethodMap["login"]["params"]): Promise<RpcResult<"login">>;
  isWorkerBusy(worker: "read" | "command"): boolean;
  shutdown(): Promise<void>;
}

export interface AuthBudget {
  tryAcquire(): Promise<BudgetDecision>;
}

export interface AuthOptions {
  credentials: { username: string; password: string };
  budget: AuthBudget;
  log: Logger;
  pollIntervalMs: number;
  /** Called whenever "signed in" changes; the platform re-evaluates and the poller starts or idles. */
  onSignedInChange: (signedIn: boolean) => void;
  now?: () => number;
  random?: () => number;
}

const AUTH_KINDS = new Set(["auth_rejected", "auth_action_required", "auth_unsupported"]);
/** Retry interval while a command or read is in flight, or the budget file is unwritable. */
export const WORKER_WAIT_MS = 1_000;
export const UNWRITABLE_RETRY_MS = 15 * 60_000;

const LATCH_TEXT: Record<string, string> = {
  auth_rejected:
    "Schlage rejected the sign-in: wrong email or password, or the account is temporarily locked after too many attempts.",
  auth_action_required:
    "Schlage refused the sign-in until the account is fixed in the Schlage Home app (for example a required password reset).",
  auth_unsupported:
    "The Schlage account uses a sign-in step this plugin does not support (such as multi-factor authentication).",
};

export class AuthController {
  private stateValue: AuthState = "idle";
  private helper: AuthHelper | null = null;
  private everSucceeded = false;
  private reloginOwed = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly backoff: Backoff;
  private readonly now: () => number;
  /** Bumped whenever the helper changes or the machine stops; stale async steps check it. */
  private epoch = 0;
  private budgetWaitLogged = false;

  constructor(private readonly opts: AuthOptions) {
    this.now = opts.now ?? Date.now;
    this.backoff = new Backoff(opts.pollIntervalMs, opts.random ?? Math.random);
  }

  get state(): AuthState {
    return this.stateValue;
  }

  get signedIn(): boolean {
    return this.stateValue === "session_ok";
  }

  get halted(): boolean {
    return this.stateValue === "halted";
  }

  /** The helper passed its start-up check: sign in (again). */
  helperReady(helper: AuthHelper): void {
    if (this.stateValue === "halted" || this.stateValue === "stopped") return;
    this.clearTimer();
    this.epoch += 1;
    this.helper = helper;
    if (this.everSucceeded) this.reloginOwed = true;
    this.setState("idle");
    this.run(this.epoch);
  }

  /** The helper exited or stopped. Its session is gone with it. */
  helperLost(): void {
    if (this.stateValue === "halted" || this.stateValue === "stopped") return;
    this.clearTimer();
    this.epoch += 1;
    this.helper = null;
    if (this.everSucceeded) this.reloginOwed = true;
    this.setState("idle");
  }

  /**
   * A read failed. Returns true if auth took it over (the poller then idles
   * until it is signed in again).
   */
  readFailed(err: Pick<RpcFailure, "kind" | "subkind">): boolean {
    const noSession = err.kind === "auth_rejected" || (err.kind === "internal" && err.subkind === "not_authenticated");
    if (!noSession) return false;
    if (this.stateValue !== "session_ok") return true;
    this.opts.log.warn("The Schlage cloud no longer accepts this session; signing in again once.");
    this.reloginOwed = true;
    this.epoch += 1;
    this.setState("idle");
    this.run(this.epoch);
    return true;
  }

  stop(): void {
    this.clearTimer();
    this.epoch += 1;
    this.stateValue = "stopped";
  }

  // ---------------------------------------------------------------- internals

  /**
   * H1 backstop. Every sign-in attempt starts here. `attempt` is not expected
   * to throw (the worker-busy check and the `signedIn` gating keep the read
   * worker free), but if it ever does, the error is logged and the attempt is
   * retried with backoff instead of becoming an unhandled rejection, which
   * would stop the whole bridge. The log names the error class only.
   */
  private run(epoch: number): void {
    this.attempt(epoch).catch((err: unknown) => this.unexpected(err, epoch));
  }

  private unexpected(err: unknown, epoch: number): void {
    if (this.stateValue === "stopped") return;
    if (epoch !== this.epoch || this.stateValue === "halted") {
      // A newer helper or the latch already decides what happens next.
      this.opts.log.error(`Signing in stopped on an unexpected error (${errorName(err)}).`);
      return;
    }
    const delay = this.backoff.next({ kind: "internal", subkind: "unexpected" });
    this.opts.log.error(`Signing in stopped on an unexpected error (${errorName(err)}); next attempt in ${minutes(delay)}.`);
    this.setState("backoff");
    this.schedule(delay, epoch);
  }

  private async attempt(epoch: number): Promise<void> {
    if (epoch !== this.epoch || this.helper === null) return;
    const helper = this.helper;
    if (helper.isWorkerBusy("command") || helper.isWorkerBusy("read")) {
      this.schedule(WORKER_WAIT_MS, epoch);
      return;
    }
    const decision = await this.opts.budget.tryAcquire();
    if (epoch !== this.epoch) return; // helper changed while waiting; the attempt stays counted
    if (!decision.allowed) {
      if (decision.reason === "exhausted") {
        const at = decision.nextAllowedAt ?? this.now() + UNWRITABLE_RETRY_MS;
        const wait = Math.max(at - this.now(), 0) + 1_000;
        if (!this.budgetWaitLogged) {
          this.opts.log.warn(`Sign-in limit reached (3 per hour); next attempt in ${minutes(wait)}.`);
          this.budgetWaitLogged = true;
        }
        this.setState("waiting_budget");
        this.schedule(wait, epoch);
      } else {
        // LoginBudget already logged the cause.
        this.setState("waiting_budget");
        this.schedule(UNWRITABLE_RETRY_MS, epoch);
      }
      return;
    }
    this.budgetWaitLogged = false;
    this.setState("logging_in");
    const relogin = this.reloginOwed;
    this.opts.log.debug(relogin ? "Signing in to the Schlage cloud again." : "Signing in to the Schlage cloud.");
    const r = await helper.request("login", this.opts.credentials);
    if (epoch !== this.epoch) return;
    if (r.ok) {
      this.everSucceeded = true;
      this.reloginOwed = false;
      this.backoff.reset();
      this.opts.log.info(relogin ? "Signed in to the Schlage cloud again." : "Signed in to the Schlage cloud.");
      this.setState("session_ok");
      return;
    }
    this.loginFailed(r.error, epoch);
  }

  private loginFailed(err: RpcFailure, epoch: number): void {
    if (AUTH_KINDS.has(err.kind)) {
      this.latch(err.kind);
      return;
    }
    if (err.kind === "local" && (err.subkind === "not_running" || err.subkind === "helper_exited")) {
      // helperLost/helperReady drive the next attempt.
      this.setState("idle");
      return;
    }
    const delay = this.backoff.next(err);
    // The sign-in library rejects a new token when this clock is about an hour fast.
    const hint = err.subkind === "token_verification" ? " This computer's date or time may be wrong." : "";
    this.opts.log.warn(`Signing in to the Schlage cloud failed (${describe(err)}); retrying in ${minutes(delay)}.${hint}`);
    this.setState("backoff");
    this.schedule(delay, epoch);
  }

  private latch(kind: string): void {
    this.clearTimer();
    this.epoch += 1;
    this.setState("halted");
    this.opts.log.error(
      `${LATCH_TEXT[kind] ?? LATCH_TEXT.auth_rejected} Check the account in the plugin settings in the Homebridge UI. ` +
        "The plugin will not sign in again until Homebridge restarts; the locks show No Response until then.",
    );
    const helper = this.helper;
    this.helper = null;
    void helper?.shutdown();
  }

  private schedule(ms: number, epoch: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run(epoch);
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private setState(next: AuthState): void {
    const was = this.signedIn;
    this.stateValue = next;
    if (was !== this.signedIn) this.opts.onSignedInChange(this.signedIn);
  }
}

export function describe(err: Pick<RpcFailure, "kind" | "subkind">): string {
  return err.subkind ? `${err.kind}/${err.subkind}` : err.kind;
}
