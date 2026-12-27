import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireBootstrapLock,
  DEFAULT_LOCK_TIMING,
  discoverInterpreter,
  ensurePythonEnvironment,
  helperLaunch,
  installRetryDelayMs,
  pinnedPyschlage,
  pipInstallArgs,
  PythonEnvError,
  readPointer,
  sandboxEnv,
  storagePaths,
  venvIdentity,
  type EnsureOptions,
  type RunOptions,
  type RunResult,
  type Runner,
} from "../src/helper/pythonEnv.js";
import { RecordingLogger } from "./support/logger.js";
import { makeScratchDir } from "./support/scratch.js";

const PINNED = "2026.11.2";
const LOCK_TEXT = `# synthetic test lock\npyschlage==${PINNED} \\\n    --hash=sha256:${"0".repeat(64)}\n`;

interface Call {
  command: string;
  args: readonly string[];
  opts: RunOptions;
}

class FakeWorld {
  interpreters = new Map<string, Record<string, unknown>>();
  calls: Call[] = [];
  helloPython = "3.14.9";
  helloPyschlage: string | null = PINNED;
  helloBackend = "available";
  helloFailuresLeft = 0;
  pipResult: Partial<RunResult> = {};
  venvDelayMs = 0;

  ok(stdout = ""): RunResult {
    return { code: 0, signal: null, stdout, stderr: "", timedOut: false };
  }

  runner: Runner = async (command, args, opts) => {
    this.calls.push({ command, args, opts });
    if (args[0] === "-I" && args[1] === "-c") {
      const info = this.interpreters.get(command);
      return info ? this.ok(JSON.stringify(info) + "\n") : { ...this.ok(), code: 1 };
    }
    if (args.includes("venv")) {
      if (this.venvDelayMs) await new Promise((r) => setTimeout(r, this.venvDelayMs));
      const dir = args[args.length - 1] as string;
      await mkdir(join(dir, "bin"), { recursive: true });
      await writeFile(join(dir, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
      return this.ok();
    }
    if (args.includes("pip") && args.includes("install")) return { ...this.ok("Successfully installed"), ...this.pipResult };
    if (args.includes("pip") && args.includes("check")) return this.ok("No broken requirements found.");
    if (args.includes("schlage_helper")) {
      if (this.helloFailuresLeft > 0) {
        this.helloFailuresLeft--;
        return { ...this.ok(""), stderr: "Traceback (most recent call last):\nImportError: boom" };
      }
      const hello = {
        protocol: 1, helperVersion: "0.0.0", python: this.helloPython, backend: this.helloBackend,
        pyschlage: this.helloPyschlage, loginCount: 0, unlockEnabled: false,
      };
      return {
        ...this.ok(`{"id":1,"ok":true,"result":${JSON.stringify(hello)}}\n{"id":2,"ok":true,"result":{}}\n`),
        stderr: '{"level":"info","event":"started"}\n',
      };
    }
    return { ...this.ok(), code: 99 };
  };

  count(pred: (c: Call) => boolean): number {
    return this.calls.filter(pred).length;
  }
}

const isVenvCall = (c: Call) => c.args.includes("venv");
const isHelloCall = (c: Call) => c.args.includes("schlage_helper");

function cpython(version: [number, number, number], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { impl: "cpython", version, machine: "arm64", platform: "darwin", venv: true, ensurepip: true, ...extra };
}

let scratch: { path: string; cleanup: () => Promise<void> };
let world: FakeWorld;
let log: RecordingLogger;
let binDir: string;
let pluginDir: string;
let storage: string;

async function fakeExecutable(name: string, info?: Record<string, unknown>): Promise<string> {
  const path = join(binDir, name);
  await writeFile(path, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (info) world.interpreters.set(path, info);
  return path;
}

function options(extra: Partial<EnsureOptions> = {}): EnsureOptions {
  return {
    storagePath: storage,
    pluginDir,
    log,
    runner: world.runner,
    searchPath: binDir,
    extraSearchDirs: [],
    parentEnv: { PATH: "/should/not/leak", PIP_INDEX_URL: "https://evil.invalid", HTTPS_PROXY: "http://proxy.invalid:3128" },
    timing: { pollMs: 5, maxWaitMs: 5_000, staleMs: 60_000, heartbeatMs: 10 },
    ...extra,
  };
}

beforeEach(async () => {
  scratch = await makeScratchDir("pyenv");
  world = new FakeWorld();
  log = new RecordingLogger();
  binDir = join(scratch.path, "bin");
  pluginDir = join(scratch.path, "plugin");
  storage = join(scratch.path, "storage");
  await mkdir(binDir, { recursive: true });
  await mkdir(join(pluginDir, "python"), { recursive: true });
  await mkdir(storage, { recursive: true });
  await writeFile(join(pluginDir, "python", "requirements.lock"), LOCK_TEXT);
});
afterEach(async () => scratch.cleanup());

describe("environment and commands", () => {
  it("builds the sandbox environment from nothing, with PIP_CONFIG_FILE=/dev/null", () => {
    const paths = storagePaths("/x/storage");
    const env = sandboxEnv(paths, "/x/storage/schlage-cloud/venvs/0123456789abcdef", {
      PATH: "/usr/local/bin", PIP_INDEX_URL: "https://evil.invalid", PYTHONPATH: "/evil", HOME: "/home/someone",
      AWS_PROFILE: "p", http_proxy: "http://proxy.invalid:3128", NO_PROXY: "",
    });
    expect(env).toEqual({
      PATH: "/x/storage/schlage-cloud/venvs/0123456789abcdef/bin:/usr/bin:/bin",
      HOME: "/x/storage/schlage-cloud/home",
      TMPDIR: "/x/storage/schlage-cloud/tmp",
      LANG: "C.UTF-8",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      AWS_EC2_METADATA_DISABLED: "true",
      PIP_CONFIG_FILE: "/dev/null",
      http_proxy: "http://proxy.invalid:3128",
    });
  });

  it("uses the exact production pip and helper commands", () => {
    expect(pipInstallArgs("/p/python/requirements.lock")).toEqual([
      "-I", "-m", "pip", "--isolated", "--no-input", "--disable-pip-version-check", "--no-cache-dir",
      "install", "--no-deps", "--require-hashes", "--only-binary=:all:",
      "--index-url", "https://pypi.org/simple", "-r", "/p/python/requirements.lock",
    ]);
    const launch = helperLaunch("/s/schlage-cloud/venvs/0123456789abcdef", "/plugin", storagePaths("/s"), {});
    expect(launch.command).toBe("/s/schlage-cloud/venvs/0123456789abcdef/bin/python");
    expect(launch.args).toEqual(["-u", "-B", "-E", "-s", "-X", "utf8", "-m", "schlage_helper"]);
    expect(launch.cwd).toBe("/plugin/python");
  });

  it("reads the pyschlage pin from the lock", () => {
    expect(pinnedPyschlage(LOCK_TEXT)).toBe(PINNED);
    expect(pinnedPyschlage("requests==1.0\n")).toBeNull();
  });

  it("retries network failures at 1, 5, 15, then 60 minutes", () => {
    expect([0, 1, 2, 3, 4, 9].map(installRetryDelayMs)).toEqual([1, 5, 15, 60, 60, 60].map((m) => m * 60_000));
  });
});

describe("venv identity (B4)", () => {
  const info = { majorMinor: "3.14", machine: "arm64", platform: "darwin" };
  const lock = Buffer.from(LOCK_TEXT);

  it("matches the frozen vector in docs/identifiers.md (computed independently in Python)", () => {
    expect(venvIdentity(Buffer.from("pyschlage==2026.11.2\n"), { majorMinor: "3.14", machine: "arm64", platform: "darwin" })).toBe("1d3989c7113f431c");
  });

  it("is 16 hex and stable", () => {
    expect(venvIdentity(lock, info)).toMatch(/^[0-9a-f]{16}$/);
    expect(venvIdentity(lock, info)).toBe(venvIdentity(Buffer.from(LOCK_TEXT), { ...info }));
  });

  it("changes with the lock, Python minor, machine or platform", () => {
    const base = venvIdentity(lock, info);
    expect(venvIdentity(Buffer.from(LOCK_TEXT + " "), info)).not.toBe(base);
    expect(venvIdentity(lock, { ...info, majorMinor: "3.15" })).not.toBe(base);
    expect(venvIdentity(lock, { ...info, machine: "x86_64" })).not.toBe(base);
    expect(venvIdentity(lock, { ...info, platform: "linux" })).not.toBe(base);
  });

  it("separates parts, so moving characters between them changes the identity", () => {
    expect(venvIdentity(lock, { majorMinor: "3.1", machine: "4arm64", platform: "darwin" })).not.toBe(venvIdentity(lock, info));
  });
});

describe("interpreter discovery (B1)", () => {
  async function discover(pythonPath?: string) {
    return discoverInterpreter({
      pythonPath, searchPath: binDir, extraSearchDirs: [], paths: storagePaths(storage), runner: world.runner, log,
    });
  }

  it("prefers 3.14, then 3.15, then older, then python3", async () => {
    await fakeExecutable("python3", cpython([3, 13, 1]));
    await fakeExecutable("python3.11", cpython([3, 11, 9]));
    await fakeExecutable("python3.15", cpython([3, 15, 2]));
    expect((await discover()).majorMinor).toBe("3.15");
    await fakeExecutable("python3.14", cpython([3, 14, 9]));
    expect((await discover()).majorMinor).toBe("3.14");
  });

  it("accepts 3.11 through 3.15 and rejects anything else", async () => {
    await fakeExecutable("python3", cpython([3, 10, 4]));
    await expect(discover()).rejects.toMatchObject({ failure: "no_interpreter" });
    await fakeExecutable("python3.15", cpython([3, 16, 0]));
    await expect(discover()).rejects.toMatchObject({ failure: "no_interpreter" });
    await fakeExecutable("python3.11", cpython([3, 11, 0]));
    expect((await discover()).version).toEqual([3, 11, 0]);
  });

  it("rejects non-CPython and reports a missing venv module with the Debian hint", async () => {
    await fakeExecutable("python3", cpython([3, 12, 0], { impl: "pypy" }));
    await expect(discover()).rejects.toMatchObject({ failure: "no_interpreter" });
    await fakeExecutable("python3.12", cpython([3, 12, 0], { ensurepip: false }));
    const err = await discover().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PythonEnvError);
    expect((err as PythonEnvError).failure).toBe("venv_missing");
    expect((err as Error).message).toContain("python3-venv");
  });

  it("ignores files that are not executable and unparseable probe output", async () => {
    await writeFile(join(binDir, "python3.14"), "", { mode: 0o644 });
    world.interpreters.set(join(binDir, "python3.14"), cpython([3, 14, 0]));
    await fakeExecutable("python3.13", { impl: "cpython", version: "3.13" });
    await expect(discover()).rejects.toMatchObject({ failure: "no_interpreter" });
  });

  it("validates pythonPath and never puts the path in an error or log", async () => {
    const good = await fakeExecutable("custom-python-secretdir", cpython([3, 14, 2]));
    expect((await discover(good)).name).toBe("custom-python-secretdir");
    for (const bad of ["relative/python", join(binDir, "missing"), binDir]) {
      const err = (await discover(bad).catch((e: unknown) => e)) as PythonEnvError;
      expect(err.failure).toBe("python_path_invalid");
      expect(err.message).not.toContain(binDir);
    }
    const old = await fakeExecutable("old-python", cpython([3, 9, 1]));
    const err = (await discover(old).catch((e: unknown) => e)) as PythonEnvError;
    expect(err.message).toContain("3.9.1");
    expect(err.message).not.toContain(binDir);
    expect(log.text()).not.toContain(binDir);
  });
});

describe("Intel Macs, and what a discovery error says", () => {
  const INTEL = { machine: "x86_64" };
  const LINUX = { machine: "x86_64", platform: "linux" };
  const failure = async (extra: Partial<EnsureOptions> = {}) =>
    (await ensurePythonEnvironment(options(extra)).catch((e: unknown) => e)) as PythonEnvError;
  const built = () => world.count((c) => c.args.includes("venv") || c.args.includes("pip"));

  it("skips an Intel macOS Python for a later arm64 one; x86_64 Linux is fine", async () => {
    await fakeExecutable("python3.14", cpython([3, 14, 9], INTEL));
    const arm = await fakeExecutable("python3.13", cpython([3, 13, 2]));
    world.helloPython = "3.13.2";
    expect((await ensurePythonEnvironment(options())).interpreter.path).toBe(arm);
    const linux = await fakeExecutable("python3.14", cpython([3, 14, 9], LINUX));
    world.helloPython = "3.14.9";
    expect((await ensurePythonEnvironment(options())).interpreter.path).toBe(linux);
  });

  it("with only an Intel macOS Python, stops before any venv or pip call", async () => {
    await fakeExecutable("python3.14", cpython([3, 14, 9], INTEL));
    const err = await failure();
    expect(err).toMatchObject({ failure: "intel_mac", retryable: false });
    expect(err.message).toMatch(/^This Python is built for Intel Macs, .* run Homebridge on 64-bit Linux instead\.$/);
    expect(built()).toBe(0);
  });

  it("fails the same way when pythonPath points at one", async () => {
    const pythonPath = await fakeExecutable("custom", cpython([3, 14, 9], INTEL));
    await fakeExecutable("python3.14", cpython([3, 14, 9]));
    expect(await failure({ pythonPath })).toMatchObject({ failure: "intel_mac" });
    expect(built()).toBe(0);
  });

  it("names the places searched, but no PATH entry", async () => {
    const { message } = await failure();
    expect(message).toContain("on Homebridge's PATH, in /opt/homebrew/bin or in /usr/local/bin.");
    expect(message).toContain("set pythonPath to its full path");
    expect(message).not.toContain(binDir);
  });

  it("says what is wrong with pythonPath, without printing it", async () => {
    const plain = join(binDir, "plain");
    await writeFile(plain, "", { mode: 0o644 });
    const cases: Array<[string, string]> = [
      ["relative/python", "it is not an absolute path"],
      [join(binDir, "missing"), "there is no such file"],
      [binDir, "it is not a file"],
      [plain, "the Homebridge user may not execute it"],
      [await fakeExecutable("not-python"), "it did not run as a Python interpreter"],
      [await fakeExecutable("pypy", cpython([3, 12, 0], { impl: "pypy" })), "it is not CPython"],
      [await fakeExecutable("old", cpython([3, 9, 1])), "it is Python 3.9.1; CPython 3.11-3.15 is needed"],
    ];
    for (const [pythonPath, why] of cases) {
      const err = await failure({ pythonPath });
      expect(err.failure).toBe("python_path_invalid");
      expect(err.message).toBe(`The configured pythonPath cannot be used. (${why})`);
    }
  });

  it("names a Python that is too old", async () => {
    await fakeExecutable("python3", cpython([3, 8, 12]));
    expect((await failure()).message).toMatch(/ Otherwise install it\. \(found: python3 3\.8\.12\)$/);
  });
});

describe("ensurePythonEnvironment", () => {
  beforeEach(async () => {
    await fakeExecutable("python3.14", cpython([3, 14, 9]));
  });

  it("builds a venv, writes .complete, switches the pointer, and passes only the sandbox env", async () => {
    const envr = await ensurePythonEnvironment(options());
    expect(envr.built).toBe(true);
    const paths = storagePaths(storage);
    expect(envr.venvDir).toBe(join(paths.venvs, envr.identity));
    const pointer = await readPointer(paths);
    expect(pointer).toMatchObject({ identity: envr.identity, venvPath: envr.venvDir, python: "3.14.9", pyschlage: PINNED });
    expect(JSON.parse(await readFile(join(envr.venvDir, ".complete"), "utf8")).identity).toBe(envr.identity);

    const install = world.calls.find((c) => c.args.includes("install"));
    expect(install?.args).toEqual(pipInstallArgs(join(pluginDir, "python", "requirements.lock")));
    expect(install?.opts.env.PIP_CONFIG_FILE).toBe("/dev/null");
    expect(install?.opts.env.PIP_INDEX_URL).toBeUndefined();
    expect(install?.opts.env.PATH).toBe(`${join(envr.venvDir, "bin")}:/usr/bin:/bin`);
    expect(install?.opts.env.HTTPS_PROXY).toBe("http://proxy.invalid:3128");
    for (const c of world.calls) {
      expect(c.opts.env.PATH).not.toContain("/should/not/leak");
      expect(c.opts.env.HOME).toBe(paths.home);
    }
    // The lock is released.
    await expect(stat(paths.lock)).rejects.toThrow();
    // Storage directories are private.
    expect((await stat(paths.root)).mode & 0o077).toBe(0);
  });

  it("reuses a complete environment without rebuilding (fast path)", async () => {
    const first = await ensurePythonEnvironment(options());
    world.calls = [];
    const second = await ensurePythonEnvironment(options());
    expect(second).toMatchObject({ identity: first.identity, built: false });
    expect(world.count(isVenvCall)).toBe(0);
    expect(world.count(isHelloCall)).toBe(1);
  });

  it("forced identity change: builds a new venv, switches the pointer, keeps one previous", async () => {
    const a = await ensurePythonEnvironment(options({ identitySaltForTests: "a" }));
    const b = await ensurePythonEnvironment(options({ identitySaltForTests: "b" }));
    const paths = storagePaths(storage);
    expect(b.identity).not.toBe(a.identity);
    expect((await readPointer(paths))?.identity).toBe(b.identity);
    expect((await readdir(paths.venvs)).sort()).toEqual([a.identity, b.identity].sort());
    const c = await ensurePythonEnvironment(options({ identitySaltForTests: "c" }));
    expect((await readdir(paths.venvs)).sort()).toEqual([b.identity, c.identity].sort());
  });

  it("removes incomplete builds and ignores names that are not identities", async () => {
    const paths = storagePaths(storage);
    await mkdir(join(paths.venvs, "fedcba9876543210"), { recursive: true });
    await mkdir(join(paths.venvs, "not-a-venv"), { recursive: true });
    await writeFile(join(paths.root, "current.json.tmp-1-abcd"), "{");
    await ensurePythonEnvironment(options());
    const left = await readdir(paths.venvs);
    expect(left).not.toContain("fedcba9876543210");
    expect(left).toContain("not-a-venv");
    expect(await readdir(paths.root)).not.toContain("current.json.tmp-1-abcd");
  });

  it("rebuilds once when a complete environment fails hello, then fails with a fixed message", async () => {
    await ensurePythonEnvironment(options());
    world.helloFailuresLeft = 1;
    world.calls = [];
    const again = await ensurePythonEnvironment(options());
    expect(again.built).toBe(true);
    expect(world.count(isVenvCall)).toBe(1);

    world.helloFailuresLeft = 2;
    const err = (await ensurePythonEnvironment(options()).catch((e: unknown) => e)) as PythonEnvError;
    expect(err.failure).toBe("hello_failed");
    expect(err.message).not.toContain("ImportError: boom");
    // Untrusted stderr reached the debug log only, sanitized.
    expect(log.at("debug").join("\n")).toContain("helper stderr (unstructured): ImportError: boom");
    expect([...log.at("info"), ...log.at("warn"), ...log.at("error")].join("\n")).not.toContain("boom");
  });

  it("refuses a helper that reports the wrong pyschlage, backend or Python version", async () => {
    world.helloPyschlage = "0.0.1";
    await expect(ensurePythonEnvironment(options())).rejects.toMatchObject({ failure: "hello_failed" });
    world.helloPyschlage = PINNED;
    world.helloBackend = "unavailable";
    await expect(ensurePythonEnvironment(options())).rejects.toMatchObject({ failure: "hello_failed" });
    world.helloBackend = "available";
    world.helloPython = "3.13.1";
    await expect(ensurePythonEnvironment(options())).rejects.toMatchObject({ failure: "hello_failed" });
  });

  it.each([
    ["network", "WARNING: Retrying ... NewConnectionError('Failed to establish a new connection')\nERROR: Could not find a version that satisfies the requirement pyschlage", "network", true],
    ["no wheel", "ERROR: Could not find a version that satisfies the requirement cffi\nERROR: No matching distribution found for cffi", "no_wheel", false],
    ["hash mismatch", "ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE.", "hash_mismatch", false],
    ["disk full", "OSError: [Errno 28] No space left on device", "disk_full", false],
    ["read-only", "OSError: [Errno 30] Read-only file system", "permission", false],
    ["other", "ERROR: something else", "install_failed", false],
  ])("classifies a pip failure (%s) with fixed text, output only at debug", async (_l, stderr, failure, retryable) => {
    world.pipResult = { code: 1, stderr: `${stderr}\nuser synthetic.user@example.invalid` };
    const err = (await ensurePythonEnvironment(options()).catch((e: unknown) => e)) as PythonEnvError;
    expect(err.failure).toBe(failure);
    expect(err.retryable).toBe(retryable);
    expect(err.message).not.toContain("ERROR");
    expect(log.text()).not.toContain("@example.invalid");
  });

  it("ignores a pointer that names a path outside venvs/", async () => {
    const paths = storagePaths(storage);
    await mkdir(paths.root, { recursive: true });
    await writeFile(paths.pointer, JSON.stringify({ identity: "0123456789abcdef", venvPath: "/tmp/evil", python: "3.14.9", pyschlage: PINNED, createdAt: "x" }));
    expect(await readPointer(paths)).toBeNull();
  });

  it("two concurrent bootstraps: one builds, the other waits and reuses it", async () => {
    world.venvDelayMs = 100;
    const [x, y] = await Promise.all([ensurePythonEnvironment(options()), ensurePythonEnvironment(options())]);
    expect(x.identity).toBe(y.identity);
    expect([x.built, y.built].sort()).toEqual([false, true]);
    expect(world.count(isVenvCall)).toBe(1);
    expect(log.at("info").join("\n")).toContain("Waiting for another process");
  });

  it("refuses to start when storage is not writable", async () => {
    await chmod(storage, 0o500);
    try {
      await expect(ensurePythonEnvironment(options())).rejects.toMatchObject({ failure: "permission" });
    } finally {
      await chmod(storage, 0o700);
    }
  });
});

describe("bootstrap lock", () => {
  let lockPath: string;
  const deps = (extra: Partial<Parameters<typeof acquireBootstrapLock>[1]> = {}) => ({
    timing: { ...DEFAULT_LOCK_TIMING, pollMs: 5, maxWaitMs: 200, heartbeatMs: 10 },
    now: Date.now,
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    isAlive: () => true,
    log,
    ...extra,
  });

  beforeEach(() => {
    lockPath = join(scratch.path, "bootstrap.lock");
  });

  it("is exclusive and released only by its owner", async () => {
    const release = await acquireBootstrapLock(lockPath, deps());
    await expect(acquireBootstrapLock(lockPath, deps())).rejects.toMatchObject({ failure: "bootstrap_lock_timeout" });
    await release();
    const again = await acquireBootstrapLock(lockPath, deps());
    await again();
  });

  it("breaks a lock whose pid is dead", async () => {
    await writeFile(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now(), token: "old" }));
    const release = await acquireBootstrapLock(lockPath, deps({ isAlive: (pid) => pid !== 999999 }));
    expect(log.at("warn").join()).toContain("stale");
    await release();
  });

  it("breaks a lock older than 30 minutes even if the pid is alive", async () => {
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 31 * 60_000, token: "old" }));
    const release = await acquireBootstrapLock(lockPath, deps());
    await release();
  });

  it("waits on a half-written lock that is still fresh", async () => {
    await writeFile(lockPath, "");
    await expect(acquireBootstrapLock(lockPath, deps())).rejects.toMatchObject({ failure: "bootstrap_lock_timeout" });
  });

  describe("heartbeat", () => {
    const HOUR = 60 * 60_000;
    /** A lock whose holder stopped, while its pid now belongs to a live process. */
    const abandoned = () => writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "old", heartbeat: true }));

    it("a live lock survives past 30 minutes", async () => {
      const release = await acquireBootstrapLock(lockPath, deps({ now: () => Date.now() - HOUR }));
      expect(JSON.parse(await readFile(lockPath, "utf8"))).toMatchObject({ heartbeat: true });
      // About 80 checks, each long after the 30-minute age limit.
      const waiter = acquireBootstrapLock(lockPath, deps({ timing: { ...deps().timing, maxWaitMs: 400 } }));
      await expect(waiter).rejects.toMatchObject({ failure: "bootstrap_lock_timeout" });
      expect(log.at("warn")).toEqual([]);
      await release();
    });

    it("a silent lock is broken after 24 checks although its pid is alive", async () => {
      await abandoned();
      let sleeps = 0;
      const release = await acquireBootstrapLock(lockPath, deps({ sleep: async () => void sleeps++ }));
      expect(sleeps).toBe(24);
      expect(log.at("warn")).toEqual([expect.stringContaining("no longer building")]);
      await release();
    });

    it("a lock from an older version keeps the 30-minute rule", async () => {
      let now = Date.now();
      let sleeps = 0;
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: now, token: "old" }));
      const release = await acquireBootstrapLock(lockPath, deps({
        now: () => now,
        sleep: async () => { sleeps++; now += 5_000; },
        timing: { ...DEFAULT_LOCK_TIMING, maxWaitMs: HOUR },
      }));
      expect(sleeps).toBe(361); // the first check past 30 minutes
      await release();
    });

    it("a clock jump breaks nothing", async () => {
      await abandoned();
      let now = Date.now();
      let sleeps = 0;
      const release = await acquireBootstrapLock(lockPath, deps({
        now: () => now,
        sleep: async () => { if (++sleeps === 3) now += 10 * HOUR; },
        timing: { ...DEFAULT_LOCK_TIMING, maxWaitMs: 100 * HOUR },
      }));
      expect(sleeps).toBe(24); // the same as without the jump
      await release();
    });

    it("release stops the heartbeat and leaves a newer lock alone", async () => {
      const release = await acquireBootstrapLock(lockPath, deps());
      const ours = join(scratch.path, "ours");
      const mtime = async (path: string) => (await stat(path)).mtimeMs;
      await rename(lockPath, ours);
      await writeFile(lockPath, "newer");
      const newer = await mtime(lockPath);
      const before = await mtime(ours);
      await vi.waitFor(async () => expect(await mtime(ours)).not.toBe(before));
      await release();
      const last = await mtime(ours);
      await new Promise((r) => setTimeout(r, 60));
      expect(await mtime(ours)).toBe(last);
      expect(await mtime(lockPath)).toBe(newer);
      expect(await readFile(lockPath, "utf8")).toBe("newer");
    });
  });
});
