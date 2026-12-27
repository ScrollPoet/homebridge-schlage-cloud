/**
 * The helper's Python environment (plan §2, D2): finding an interpreter,
 * building a hash-pinned virtual environment in Homebridge storage, switching
 * to it through a pointer file, and keeping one previous environment for
 * rollback.
 *
 * Layout under `<storage>/schlage-cloud/` (docs/identifiers.md):
 *   venvs/<identity>/            never moved or renamed after it is built
 *   venvs/<identity>/.complete   written last, after `hello` passed
 *   current.json                 pointer, replaced atomically
 *   bootstrap.lock               held while building
 *   home/, tmp/                  HOME and TMPDIR for pip and the helper
 *
 * Every child process gets an environment built from nothing (no
 * `process.env` spread): pip reads no config file (`PIP_CONFIG_FILE=/dev/null`
 * plus `--isolated`), boto3 reads no AWS config, and HOME/TMPDIR stay inside
 * storage. Output from pip and Python is untrusted: it is sanitized and
 * logged at debug level only.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  access, link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink,
  realpath as fsRealpath, type FileHandle,
} from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicWriteFile, errnoCode } from "../fsutil.js";
import type { Logger } from "../logger.js";
import { STORAGE_SUBDIR } from "../ids.js";
import { Redactor } from "../redact.js";
import { frameResponse, validateResult, type HelloResult, PROTOCOL_VERSION } from "./protocol.js";
import { renderStderrLine } from "./stderr.js";

// ---------------------------------------------------------------- constants

/** Accepted CPython range, inclusive (decisions 2026-12-13: 3.11–3.15). */
export const PYTHON_MIN: readonly [number, number] = [3, 11];
export const PYTHON_MAX: readonly [number, number] = [3, 15];

/** Discovery order when `pythonPath` is unset (B1). */
export const INTERPRETER_NAMES = ["python3.14", "python3.15", "python3.13", "python3.12", "python3.11", "python3"] as const;
/** Searched after PATH, which is often short under launchd or systemd. */
export const EXTRA_SEARCH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"] as const;

/** Production launch flags (docs/protocol.md). */
export const HELPER_FLAGS = ["-u", "-B", "-E", "-s", "-X", "utf8"] as const;
export const HELPER_MODULE = "schlage_helper";

export const TIMEOUTS_MS = {
  probe: 10_000,
  venv: 5 * 60_000,
  pipInstall: 30 * 60_000,
  pipCheck: 2 * 60_000,
  hello: 10_000,
} as const;

export interface LockTiming {
  /** How often a waiting process checks the lock. */
  pollMs: number;
  maxWaitMs: number;
  /** Age limit for a lock without a heartbeat (written by 0.1.2 or earlier, or half-written). */
  staleMs: number;
  /** How often the builder touches the lock file. Must stay well below pollMs × silentChecks. */
  heartbeatMs: number;
  /** Checks in a row without a heartbeat before a waiting process breaks the lock. */
  silentChecks: number;
}
export const DEFAULT_LOCK_TIMING: Readonly<LockTiming> = {
  pollMs: 5_000, maxWaitMs: 30 * 60_000, staleMs: 30 * 60_000, heartbeatMs: 20_000, silentChecks: 24,
};

/** Retry schedule after a network failure during install: 1, 5, 15, then 60 minutes. */
export const INSTALL_RETRY_DELAYS_MS = [1, 5, 15, 60].map((m) => m * 60_000);
export function installRetryDelayMs(attempt: number): number {
  const i = Math.min(Math.max(attempt, 0), INSTALL_RETRY_DELAYS_MS.length - 1);
  return INSTALL_RETRY_DELAYS_MS[i] ?? 60 * 60_000;
}

const IDENTITY_RE = /^[0-9a-f]{16}$/;
const OUTPUT_CAP_BYTES = 2 * 1024 * 1024;
const DEBUG_TAIL_LINES = 40;

// ---------------------------------------------------------------- errors

export type EnvFailure =
  | "unsupported_platform"
  | "python_path_invalid"
  | "no_interpreter"
  | "intel_mac"
  | "venv_missing"
  | "network"
  | "no_wheel"
  | "hash_mismatch"
  | "disk_full"
  | "permission"
  | "install_failed"
  | "hello_failed"
  | "bootstrap_lock_timeout"
  | "storage";

const FAILURE_TEXT: Record<EnvFailure, string> = {
  unsupported_platform: "This platform is not supported (Windows and 32-bit ARM are not supported in this release).",
  python_path_invalid: "The configured pythonPath cannot be used.",
  no_interpreter:
    "No supported Python found on Homebridge's PATH, in /opt/homebrew/bin or in /usr/local/bin. " +
    "If CPython 3.11-3.15 is installed somewhere else, set pythonPath to its full path. Otherwise install it.",
  intel_mac:
    "This Python is built for Intel Macs, and a required package (cryptography) no longer supports them. " +
    "On an Apple silicon Mac, install an arm64 Python and set pythonPath to it, for example /opt/homebrew/bin/python3.14. " +
    "On an Intel Mac the plugin cannot run under macOS; run Homebridge on 64-bit Linux instead.",
  venv_missing: "Python's venv/ensurepip module is missing. On Debian or Ubuntu, install the python3-venv package.",
  network: "Could not download the Python packages from PyPI (network error). Will retry.",
  no_wheel: "No prebuilt package (wheel) exists for this platform and Python version.",
  hash_mismatch: "A downloaded package did not match its pinned hash. Nothing was installed.",
  disk_full: "Not enough disk space in Homebridge storage to build the Python environment.",
  permission: "Homebridge storage is not writable (permission denied or read-only).",
  install_failed: "Installing the Python packages failed. Enable debug logging for details.",
  hello_failed: "The Python helper did not pass its start-up check.",
  bootstrap_lock_timeout: "Another process has been building the Python environment for too long.",
  storage: "Could not prepare the plugin's directory in Homebridge storage.",
};

export class PythonEnvError extends Error {
  readonly retryable: boolean;
  constructor(readonly failure: EnvFailure, readonly detail?: string) {
    // `detail` is fixed text chosen here or a version number; never tool output or a path.
    super(detail ? `${FAILURE_TEXT[failure]} (${detail})` : FAILURE_TEXT[failure]);
    this.name = "PythonEnvError";
    this.retryable = failure === "network";
  }
}

// ---------------------------------------------------------------- processes

export interface RunOptions {
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  input?: string;
}
export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** errno code when the process could not be started at all */
  spawnError?: string;
}
export type Runner = (command: string, args: readonly string[], opts: RunOptions) => Promise<RunResult>;

export const defaultRunner: Runner = (command, args, opts) =>
  new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let spawnError: string | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      if (outBytes < OUTPUT_CAP_BYTES) out.push(b);
      outBytes += b.length;
    });
    child.stderr.on("data", (b: Buffer) => {
      if (errBytes < OUTPUT_CAP_BYTES) err.push(b);
      errBytes += b.length;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (e) => {
      spawnError = errnoCode(e) ?? "spawn_failed";
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    });
    child.stdin.end(opts.input ?? "");
  });

// ---------------------------------------------------------------- paths and environment

export interface StoragePaths {
  root: string;
  venvs: string;
  home: string;
  tmp: string;
  pointer: string;
  lock: string;
  state: string;
}

export function storagePaths(storagePath: string): StoragePaths {
  const root = join(storagePath, STORAGE_SUBDIR);
  return {
    root,
    venvs: join(root, "venvs"),
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    pointer: join(root, "current.json"),
    lock: join(root, "bootstrap.lock"),
    state: join(root, "state.json"),
  };
}

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;

/**
 * The only environment pip, the venv module and the helper ever see.
 * Built from nothing; proxies are passed through only if set.
 */
export function sandboxEnv(
  paths: StoragePaths,
  venvDir: string | null,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: venvDir ? `${join(venvDir, "bin")}:/usr/bin:/bin` : "/usr/bin:/bin",
    HOME: paths.home,
    TMPDIR: paths.tmp,
    LANG: "C.UTF-8",
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_EC2_METADATA_DISABLED: "true",
    PIP_CONFIG_FILE: "/dev/null",
  };
  for (const name of PROXY_VARS) {
    const value = parentEnv[name];
    if (typeof value === "string" && value.length > 0) env[name] = value;
  }
  return env;
}

export interface LaunchSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

export function helperLaunch(
  venvDir: string,
  pluginDir: string,
  paths: StoragePaths,
  parentEnv?: NodeJS.ProcessEnv,
): LaunchSpec {
  return {
    command: join(venvDir, "bin", "python"),
    args: [...HELPER_FLAGS, "-m", HELPER_MODULE],
    cwd: join(pluginDir, "python"),
    env: sandboxEnv(paths, venvDir, parentEnv),
  };
}

export function pipInstallArgs(lockPath: string): string[] {
  return [
    "-I", "-m", "pip", "--isolated", "--no-input", "--disable-pip-version-check", "--no-cache-dir",
    "install", "--no-deps", "--require-hashes", "--only-binary=:all:",
    "--index-url", "https://pypi.org/simple", "-r", lockPath,
  ];
}

// ---------------------------------------------------------------- interpreter discovery

export interface InterpreterInfo {
  path: string;
  /** For logs: the basename only. */
  name: string;
  version: readonly [number, number, number];
  majorMinor: string;
  machine: string;
  platform: string;
}

const PROBE_SCRIPT = [
  "import json, platform, sys, importlib.util as u",
  "print(json.dumps({'impl': sys.implementation.name, 'version': list(sys.version_info[:3]),",
  " 'machine': platform.machine(), 'platform': sys.platform,",
  " 'venv': u.find_spec('venv') is not None, 'ensurepip': u.find_spec('ensurepip') is not None}))",
].join("\n");

type Probe =
  | { ok: true; info: InterpreterInfo }
  | { ok: false; why: "no_output" | "not_cpython" | "version" | "intel_mac" | "venv_missing"; version?: string };

function inRange(major: number, minor: number): boolean {
  const v = major * 1000 + minor;
  return v >= PYTHON_MIN[0] * 1000 + PYTHON_MIN[1] && v <= PYTHON_MAX[0] * 1000 + PYTHON_MAX[1];
}

export async function probeInterpreter(path: string, paths: StoragePaths, runner: Runner): Promise<Probe> {
  const r = await runner(path, ["-I", "-c", PROBE_SCRIPT], {
    env: sandboxEnv(paths, null, {}),
    timeoutMs: TIMEOUTS_MS.probe,
  });
  if (r.code !== 0 || r.timedOut) return { ok: false, why: "no_output" };
  let obj: unknown;
  try {
    obj = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
  } catch {
    return { ok: false, why: "no_output" };
  }
  if (typeof obj !== "object" || obj === null) return { ok: false, why: "no_output" };
  const p = obj as Record<string, unknown>;
  const v = p.version;
  if (
    !Array.isArray(v) || v.length !== 3 || !v.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    typeof p.machine !== "string" || typeof p.platform !== "string" ||
    p.machine.length > 32 || p.platform.length > 32 || !/^[A-Za-z0-9_.-]*$/.test(p.machine + p.platform)
  ) {
    return { ok: false, why: "no_output" };
  }
  const [major, minor, micro] = v as [number, number, number];
  const version = `${major}.${minor}.${micro}`;
  if (p.impl !== "cpython") return { ok: false, why: "not_cpython", version };
  if (!inRange(major, minor)) return { ok: false, why: "version", version };
  // The pinned cryptography has no macOS wheel for Intel. Re-check this rule
  // whenever requirements.lock changes (docs/releasing.md).
  if (p.platform === "darwin" && p.machine === "x86_64") return { ok: false, why: "intel_mac", version };
  if (p.venv !== true || p.ensurepip !== true) return { ok: false, why: "venv_missing", version };
  return {
    ok: true,
    info: {
      path,
      name: basename(path),
      version: [major, minor, micro],
      majorMinor: `${major}.${minor}`,
      machine: p.machine,
      platform: p.platform,
    },
  };
}

async function isExecutableFile(path: string): Promise<boolean> {
  return (await executableProblem(path)) === null;
}

/** Why `path` cannot be run, as fixed text without the path, or null if it can. */
async function executableProblem(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isFile()) return "it is not a file";
    await access(path, constants.X_OK);
    return null;
  } catch (err) {
    const code = errnoCode(err);
    return code === "ENOENT" || code === "ENOTDIR" ? "there is no such file" : "the Homebridge user may not execute it";
  }
}

/** The configured interpreter or an error that says what is wrong with it. Never the path itself. */
async function configuredInterpreter(path: string, paths: StoragePaths, runner: Runner): Promise<InterpreterInfo> {
  const problem = isAbsolute(path) ? await executableProblem(path) : "it is not an absolute path";
  if (problem !== null) throw new PythonEnvError("python_path_invalid", problem);
  const probe = await probeInterpreter(path, paths, runner);
  if (probe.ok) return probe.info;
  switch (probe.why) {
    case "venv_missing":
    case "intel_mac":
      throw new PythonEnvError(probe.why);
    case "no_output":
      throw new PythonEnvError("python_path_invalid", "it did not run as a Python interpreter");
    case "not_cpython":
      throw new PythonEnvError("python_path_invalid", "it is not CPython");
    case "version":
      throw new PythonEnvError("python_path_invalid", `it is Python ${probe.version}; CPython 3.11-3.15 is needed`);
  }
}

export interface DiscoverOptions {
  pythonPath?: string | undefined;
  searchPath?: string | undefined;
  /** Directories searched after PATH; defaults to EXTRA_SEARCH_DIRS. */
  extraSearchDirs?: readonly string[] | undefined;
  paths: StoragePaths;
  runner: Runner;
  log: Logger;
}

export async function discoverInterpreter(opts: DiscoverOptions): Promise<InterpreterInfo> {
  const { paths, runner, log } = opts;
  if (opts.pythonPath !== undefined && opts.pythonPath !== "") {
    return configuredInterpreter(opts.pythonPath, paths, runner);
  }

  const dirs = [
    ...(opts.searchPath ?? "").split(delimiter).filter((d) => isAbsolute(d)),
    ...(opts.extraSearchDirs ?? EXTRA_SEARCH_DIRS),
  ];
  const seen = new Set<string>();
  const rejected: string[] = [];
  let sawVenvMissing = false;
  let sawIntelMac = false;
  for (const name of INTERPRETER_NAMES) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (!(await isExecutableFile(candidate))) continue;
      let real: string;
      try {
        real = await fsRealpath(candidate);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      const probe = await probeInterpreter(candidate, paths, runner);
      if (probe.ok) return probe.info;
      if (probe.why === "venv_missing") sawVenvMissing = true;
      if (probe.why === "intel_mac") sawIntelMac = true;
      const note = probe.why === "venv_missing" ? " without venv" : probe.why === "intel_mac" ? " for Intel" : "";
      rejected.push(`${name} ${probe.version ?? "(no answer)"}${note}`);
    }
  }
  if (rejected.length > 0) log.debug(`Python candidates rejected: ${rejected.join(", ")}`);
  if (sawVenvMissing) throw new PythonEnvError("venv_missing");
  if (sawIntelMac) throw new PythonEnvError("intel_mac");
  throw new PythonEnvError("no_interpreter", rejected.length ? `found: ${rejected.join(", ")}` : undefined);
}

// ---------------------------------------------------------------- identity

/** B4: sha256(sha256hex(lock) \n major.minor \n machine \n platform \n)[:16]. */
export function venvIdentity(lockBytes: Buffer, info: Pick<InterpreterInfo, "majorMinor" | "machine" | "platform">, testSalt?: string): string {
  const lockHash = createHash("sha256").update(lockBytes).digest("hex");
  const parts = [lockHash, info.majorMinor, info.machine, info.platform];
  if (testSalt !== undefined) parts.push(`test-salt:${testSalt}`);
  return createHash("sha256").update(parts.map((p) => p + "\n").join(""), "utf8").digest("hex").slice(0, 16);
}

export function pinnedPyschlage(lockText: string): string | null {
  const m = /^pyschlage==([A-Za-z0-9.+!-]+)/m.exec(lockText);
  return m?.[1] ?? null;
}

// ---------------------------------------------------------------- pointer and completion marker

export interface Pointer {
  identity: string;
  venvPath: string;
  python: string;
  pyschlage: string;
  createdAt: string;
}

interface Completion {
  identity: string;
  python: string;
  pyschlage: string;
  completedAt: string;
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const obj: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The pointer, only if it names a well-formed identity inside our venvs directory. */
export async function readPointer(paths: StoragePaths): Promise<Pointer | null> {
  const p = await readJson(paths.pointer);
  if (!p || typeof p.identity !== "string" || !IDENTITY_RE.test(p.identity)) return null;
  if (p.venvPath !== join(paths.venvs, p.identity)) return null;
  if (typeof p.python !== "string" || typeof p.pyschlage !== "string" || typeof p.createdAt !== "string") return null;
  return { identity: p.identity, venvPath: p.venvPath, python: p.python, pyschlage: p.pyschlage, createdAt: p.createdAt };
}

async function readCompletion(venvDir: string, identity: string): Promise<Completion | null> {
  const c = await readJson(join(venvDir, ".complete"));
  if (!c || c.identity !== identity || typeof c.completedAt !== "string") return null;
  return {
    identity,
    python: typeof c.python === "string" ? c.python : "",
    pyschlage: typeof c.pyschlage === "string" ? c.pyschlage : "",
    completedAt: c.completedAt,
  };
}

// ---------------------------------------------------------------- bootstrap lock

export interface LockDeps {
  timing: LockTiming;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  log: Logger;
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === "EPERM";
  }
}

interface LockContent {
  pid: number;
  createdAt: number;
  token: string;
  /** The holder touches the file while it lives. */
  heartbeat: boolean;
}

function parseLock(text: string): LockContent | null {
  try {
    const o: unknown = JSON.parse(text);
    if (typeof o !== "object" || o === null) return null;
    const r = o as Record<string, unknown>;
    if (!Number.isSafeInteger(r.pid) || !Number.isSafeInteger(r.createdAt) || typeof r.token !== "string") return null;
    return { pid: r.pid as number, createdAt: r.createdAt as number, token: r.token, heartbeat: r.heartbeat === true };
  } catch {
    return null;
  }
}

/**
 * Take `bootstrap.lock` (exclusive create) and touch it every `heartbeatMs`
 * until it is released. A lock is stale if
 *   - its pid is dead; or
 *   - it has a heartbeat, and `silentChecks` checks in a row saw no new one.
 *     The pid alone is not enough: after a container restart, the old number
 *     often belongs to another process. Counting checks instead of reading the
 *     clock means that a clock jump or a sleeping host breaks nothing; or
 *   - it has no heartbeat, and it is older than `staleMs`.
 * A stale lock is moved aside with an atomic rename, so only one waiter breaks
 * it; if what was moved is not the lock that was judged stale (it was replaced
 * or touched in between), it is put back with `link`, which never overwrites a
 * newer lock. Returns a release function that removes the lock only if it is
 * still ours.
 */
export async function acquireBootstrapLock(lockPath: string, deps: LockDeps): Promise<() => Promise<void>> {
  const token = randomBytes(8).toString("hex");
  const started = deps.now();
  let announced = false;
  let seen: { text: string; mtimeMs: number } | null = null;
  let silent = 0;
  for (;;) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      return await holdLock(fh, lockPath, token, deps);
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") throw new PythonEnvError(errnoCode(err) === "EACCES" ? "permission" : "storage");
    }

    let text: string;
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(lockPath)).mtimeMs;
      text = await readFile(lockPath, "utf8");
    } catch (err) {
      if (errnoCode(err) === "ENOENT") continue;
      throw new PythonEnvError("storage");
    }
    silent = seen !== null && seen.text === text && seen.mtimeMs === mtimeMs ? silent + 1 : 0;
    seen = { text, mtimeMs };

    const held = parseLock(text);
    let stale: boolean;
    if (held === null) {
      // Being written right now, or left half-written by a crash: judge by age.
      stale = deps.now() - mtimeMs > deps.timing.staleMs;
    } else if (!deps.isAlive(held.pid)) {
      stale = true;
    } else if (held.heartbeat) {
      stale = silent >= deps.timing.silentChecks;
    } else {
      stale = deps.now() - held.createdAt > deps.timing.staleMs;
    }
    if (stale) {
      await breakStaleLock(lockPath, seen, deps.log);
      seen = null;
      silent = 0;
      continue;
    }
    if (deps.now() - started >= deps.timing.maxWaitMs) throw new PythonEnvError("bootstrap_lock_timeout");
    if (!announced) {
      deps.log.info("Waiting for another process to finish building the Python environment.");
      announced = true;
    }
    await deps.sleep(deps.timing.pollMs);
  }
}

/** Write our new lock file, keep it fresh through its open handle, and return its release function. */
async function holdLock(fh: FileHandle, lockPath: string, token: string, deps: LockDeps): Promise<() => Promise<void>> {
  const touch = (): Promise<void> => {
    const at = new Date();
    return fh.utimes(at, at);
  };
  try {
    // Promise a heartbeat only where the file system allows one.
    const heartbeat = await touch().then(() => true, () => false);
    await fh.writeFile(JSON.stringify({ pid: process.pid, createdAt: deps.now(), token, heartbeat }));
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
  // Through the handle, so it can only ever touch our own file, never a newer lock at the same path.
  const timer = setInterval(() => void touch().catch(() => undefined), deps.timing.heartbeatMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await fh.close().catch(() => undefined);
    const held = parseLock(await readFile(lockPath, "utf8").catch(() => ""));
    if (held?.token === token) await unlink(lockPath).catch(() => undefined);
  };
}

async function breakStaleLock(lockPath: string, judged: { text: string; mtimeMs: number }, log: Logger): Promise<void> {
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(lockPath, aside);
  } catch {
    return; // someone else moved it first
  }
  const text = await readFile(aside, "utf8").catch(() => null);
  const mtimeMs = await stat(aside).then((s) => s.mtimeMs, () => null);
  if (text !== judged.text || mtimeMs !== judged.mtimeMs) {
    // Replaced or touched between our check and our rename: put that lock
    // back, unless an even newer one already exists.
    await link(aside, lockPath).catch(() => undefined);
  } else {
    log.warn("Removed a stale Python-environment build lock left by a process that is no longer building.");
  }
  await unlink(aside).catch(() => undefined);
}

// ---------------------------------------------------------------- hello check

function logToolOutput(log: Logger, redactor: Redactor, label: string, text: string): void {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines.slice(-DEBUG_TAIL_LINES)) {
    log.debug(`${label}: ${redactor.sanitizeUntrusted(line)}`);
  }
}

export async function helloCheck(
  launch: LaunchSpec,
  runner: Runner,
  expected: { pyschlage: string; majorMinor: string },
  log: Logger,
  redactor: Redactor,
): Promise<HelloResult> {
  const r = await runner(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    timeoutMs: TIMEOUTS_MS.hello,
    input: '{"id":1,"method":"hello"}\n{"id":2,"method":"shutdown"}\n',
  });
  for (const line of r.stderr.split("\n").filter((l) => l.length > 0).slice(-DEBUG_TAIL_LINES)) {
    log.debug(renderStderrLine(line, redactor).text);
  }
  if (r.timedOut) throw new PythonEnvError("hello_failed", "timeout");
  let hello: HelloResult | null = null;
  for (const line of r.stdout.split("\n")) {
    if (line.length === 0) continue;
    try {
      const framed = frameResponse(line);
      if (framed.id === 1 && framed.ok) hello = validateResult("hello", framed.result);
    } catch {
      throw new PythonEnvError("hello_failed", "unreadable response");
    }
  }
  if (!hello) throw new PythonEnvError("hello_failed", "no response");
  if (hello.protocol !== PROTOCOL_VERSION) throw new PythonEnvError("hello_failed", "protocol version mismatch");
  if (hello.backend !== "available") throw new PythonEnvError("hello_failed", "pyschlage not importable");
  if (hello.pyschlage !== expected.pyschlage) throw new PythonEnvError("hello_failed", "pyschlage version mismatch");
  if (!hello.python.startsWith(expected.majorMinor + ".")) throw new PythonEnvError("hello_failed", "Python version mismatch");
  return hello;
}

// ---------------------------------------------------------------- build and cleanup

function classifyToolFailure(r: RunResult, step: "venv" | "pip"): EnvFailure {
  const text = `${r.stdout}\n${r.stderr}`;
  if (r.spawnError === "ENOENT" || r.spawnError === "EACCES") return step === "venv" ? "venv_missing" : "install_failed";
  if (/DO NOT MATCH THE HASHES/i.test(text)) return "hash_mismatch";
  if (/No space left on device|ENOSPC|Errno 28\b/.test(text)) return "disk_full";
  if (/Read-only file system|Permission denied|EACCES|Errno 13\b|Errno 30\b/.test(text)) return "permission";
  if (step === "venv") {
    if (/ensurepip|No module named venv/.test(text)) return "venv_missing";
    return "install_failed";
  }
  if (
    r.timedOut ||
    /NewConnectionError|Failed to establish a new connection|Temporary failure in name resolution|Name or service not known|nodename nor servname|ConnectTimeout|Read timed out|ReadTimeoutError|ProxyError|SSLError|Connection reset|Network is unreachable|Max retries exceeded/.test(
      text,
    )
  ) {
    return "network";
  }
  if (/Could not find a version that satisfies|No matching distribution found/.test(text)) return "no_wheel";
  return "install_failed";
}

function isDirectChildVenv(paths: StoragePaths, dir: string): boolean {
  const rel = relative(paths.venvs, resolve(dir));
  return IDENTITY_RE.test(rel) && !rel.includes(sep);
}

async function removeVenv(paths: StoragePaths, dir: string): Promise<void> {
  if (!isDirectChildVenv(paths, dir)) throw new Error("refusing to remove a path outside venvs/");
  await rm(dir, { recursive: true, force: true });
}

/** Keep the current venv and the newest other complete one; remove the rest. Call while holding the lock. */
export async function cleanupVenvs(paths: StoragePaths, currentIdentity: string, log: Logger): Promise<string[]> {
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(paths.venvs);
  } catch {
    return removed;
  }
  const complete: Array<{ name: string; at: string }> = [];
  const incomplete: string[] = [];
  for (const name of names) {
    if (name === currentIdentity || !IDENTITY_RE.test(name)) continue;
    const dir = join(paths.venvs, name);
    const st = await lstat(dir).catch(() => null);
    if (!st?.isDirectory()) continue;
    const c = await readCompletion(dir, name);
    if (c) complete.push({ name, at: c.completedAt });
    else incomplete.push(name);
  }
  complete.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const doomed = [...complete.slice(1).map((c) => c.name), ...incomplete];
  for (const name of doomed) {
    await removeVenv(paths, join(paths.venvs, name));
    removed.push(name);
  }
  if (removed.length > 0) log.debug(`Removed ${removed.length} old Python environment(s).`);
  // Leftovers from interrupted pointer writes and broken locks.
  for (const name of await readdir(paths.root).catch(() => [] as string[])) {
    if (/^(current\.json\.tmp-|bootstrap\.lock\.stale-)/.test(name)) {
      await unlink(join(paths.root, name)).catch(() => undefined);
    }
  }
  return removed;
}

async function buildVenv(
  ctx: Ctx,
  venvDir: string,
  identity: string,
  expected: { pyschlage: string; majorMinor: string },
): Promise<HelloResult> {
  const { paths, runner, log, redactor, interpreter, lockPath } = ctx;
  await removeVenv(paths, venvDir);
  log.info(
    "Building the Python environment for the Schlage helper. This downloads hash-pinned packages from PyPI " +
      "into Homebridge storage and can take a few minutes.",
  );
  const env = sandboxEnv(paths, null, ctx.parentEnv);
  const venv = await runner(interpreter.path, ["-I", "-m", "venv", venvDir], { env, timeoutMs: TIMEOUTS_MS.venv });
  if (venv.code !== 0) {
    logToolOutput(log, redactor, "venv", venv.stderr);
    throw new PythonEnvError(classifyToolFailure(venv, "venv"));
  }
  const py = join(venvDir, "bin", "python");
  const pipEnv = sandboxEnv(paths, venvDir, ctx.parentEnv);
  const install = await runner(py, pipInstallArgs(lockPath), { env: pipEnv, timeoutMs: TIMEOUTS_MS.pipInstall });
  logToolOutput(log, redactor, "pip", `${install.stdout}\n${install.stderr}`);
  if (install.code !== 0 || install.timedOut) {
    throw new PythonEnvError(classifyToolFailure(install, "pip"));
  }
  const check = await runner(py, ["-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "check"], {
    env: pipEnv,
    timeoutMs: TIMEOUTS_MS.pipCheck,
  });
  if (check.code !== 0) {
    logToolOutput(log, redactor, "pip check", `${check.stdout}\n${check.stderr}`);
    throw new PythonEnvError("install_failed", "dependency check failed");
  }
  const hello = await helloCheck(helperLaunch(venvDir, ctx.pluginDir, paths, ctx.parentEnv), runner, expected, log, redactor);
  const completion: Completion = {
    identity,
    python: hello.python,
    pyschlage: hello.pyschlage ?? "",
    completedAt: new Date(ctx.now()).toISOString(),
  };
  await atomicWriteFile(join(venvDir, ".complete"), JSON.stringify(completion) + "\n");
  return hello;
}

async function switchPointer(ctx: Ctx, identity: string, hello: HelloResult): Promise<void> {
  const pointer: Pointer = {
    identity,
    venvPath: join(ctx.paths.venvs, identity),
    python: hello.python,
    pyschlage: hello.pyschlage ?? "",
    createdAt: new Date(ctx.now()).toISOString(),
  };
  await atomicWriteFile(ctx.paths.pointer, JSON.stringify(pointer) + "\n");
}

// ---------------------------------------------------------------- entry point

export interface EnsureOptions {
  storagePath: string;
  /** The installed plugin's root directory (holds python/). */
  pluginDir: string;
  pythonPath?: string | undefined;
  log: Logger;
  redactor?: Redactor;
  runner?: Runner;
  /** PATH to search; defaults to process.env.PATH. */
  searchPath?: string;
  extraSearchDirs?: readonly string[];
  parentEnv?: NodeJS.ProcessEnv;
  timing?: Partial<LockTiming>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
  /** Rebuild even if a complete environment exists (after it failed a check). */
  forceRebuild?: boolean;
  /** TEST ONLY: perturbs the identity to simulate a lock-file or Python change. */
  identitySaltForTests?: string;
}

export interface PythonEnvironment {
  identity: string;
  venvDir: string;
  interpreter: InterpreterInfo;
  hello: HelloResult;
  launch: LaunchSpec;
  /** True if this call built the environment. */
  built: boolean;
}

interface Ctx {
  paths: StoragePaths;
  runner: Runner;
  log: Logger;
  redactor: Redactor;
  interpreter: InterpreterInfo;
  lockPath: string;
  pluginDir: string;
  parentEnv: NodeJS.ProcessEnv;
  now: () => number;
}

export async function ensurePythonEnvironment(opts: EnsureOptions): Promise<PythonEnvironment> {
  if (process.platform === "win32" || process.arch === "arm") throw new PythonEnvError("unsupported_platform");
  const log = opts.log;
  const runner = opts.runner ?? defaultRunner;
  const redactor = opts.redactor ?? new Redactor();
  const now = opts.now ?? Date.now;
  const parentEnv = opts.parentEnv ?? process.env;
  const paths = storagePaths(opts.storagePath);

  try {
    for (const dir of [paths.root, paths.venvs, paths.home, paths.tmp]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
  } catch (err) {
    throw new PythonEnvError(errnoCode(err) === "ENOSPC" ? "disk_full" : errnoCode(err) === "EACCES" || errnoCode(err) === "EROFS" ? "permission" : "storage");
  }

  const interpreter = await discoverInterpreter({
    pythonPath: opts.pythonPath,
    searchPath: opts.searchPath ?? parentEnv.PATH ?? "",
    extraSearchDirs: opts.extraSearchDirs,
    paths,
    runner,
    log,
  });
  if (interpreter.platform === "win32") throw new PythonEnvError("unsupported_platform");

  const lockPath = join(opts.pluginDir, "python", "requirements.lock");
  let lockBytes: Buffer;
  try {
    lockBytes = await readFile(lockPath);
  } catch {
    throw new PythonEnvError("install_failed", "requirements.lock missing from the plugin");
  }
  const pyschlage = pinnedPyschlage(lockBytes.toString("utf8"));
  if (!pyschlage) throw new PythonEnvError("install_failed", "requirements.lock has no pyschlage pin");
  const identity = venvIdentity(lockBytes, interpreter, opts.identitySaltForTests);
  const venvDir = join(paths.venvs, identity);
  const expected = { pyschlage, majorMinor: interpreter.majorMinor };
  const ctx: Ctx = { paths, runner, log, redactor, interpreter, lockPath, pluginDir: opts.pluginDir, parentEnv, now };
  const launch = helperLaunch(venvDir, opts.pluginDir, paths, parentEnv);
  const ready = (hello: HelloResult, built: boolean): PythonEnvironment => {
    log.info(`Python environment ready: Python ${hello.python} (${interpreter.name}), pyschlage ${hello.pyschlage ?? "?"}.`);
    return { identity, venvDir, interpreter, hello, launch, built };
  };

  // Fast path, no lock: the pointer names this identity and it is complete.
  let rebuild = opts.forceRebuild === true;
  if (!rebuild) {
    const pointer = await readPointer(paths);
    if (pointer?.identity === identity && (await readCompletion(venvDir, identity))) {
      try {
        return ready(await helloCheck(launch, runner, expected, log, redactor), false);
      } catch (err) {
        if (!(err instanceof PythonEnvError)) throw err;
        log.warn(`${err.message} Rebuilding the Python environment once.`);
        rebuild = true;
      }
    }
  }

  const release = await acquireBootstrapLock(paths.lock, {
    timing: { ...DEFAULT_LOCK_TIMING, ...opts.timing },
    now,
    sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    isAlive: opts.isAlive ?? processIsAlive,
    log,
  });
  try {
    // Another process may have built it while we waited.
    if (!rebuild && (await readCompletion(venvDir, identity))) {
      try {
        const hello = await helloCheck(launch, runner, expected, log, redactor);
        await switchPointer(ctx, identity, hello);
        await cleanupVenvs(paths, identity, log);
        return ready(hello, false);
      } catch (err) {
        if (!(err instanceof PythonEnvError)) throw err;
        log.warn(`${err.message} Rebuilding the Python environment once.`);
      }
    }
    const hello = await buildVenv(ctx, venvDir, identity, expected);
    await switchPointer(ctx, identity, hello);
    await cleanupVenvs(paths, identity, log);
    return ready(hello, true);
  } finally {
    await release();
  }
}
