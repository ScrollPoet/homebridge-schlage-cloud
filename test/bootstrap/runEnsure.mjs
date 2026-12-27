// OPT-IN bootstrap check helper (npm run test:bootstrap). Runs the BUILT
// pythonEnv (dist/) once, in its own Node process, and prints one JSON line:
// {result, logs}. Arguments: <storagePath> <pluginDir> <pythonPath> [salt]
// The storage path must lie under the repository's .scratch-storage/.
import { resolve, relative, sep } from "node:path";
import { ensurePythonEnvironment } from "../../dist/helper/pythonEnv.js";

const [storagePath, pluginDir, pythonPath, salt] = process.argv.slice(2);
const scratch = resolve(pluginDir, ".scratch-storage");
const rel = relative(scratch, resolve(storagePath));
if (!rel || rel.startsWith("..") || rel.startsWith(sep) || resolve(storagePath).includes(`${sep}.homebridge`)) {
  console.error("refusing: storage path is not under .scratch-storage/");
  process.exit(2);
}
const logs = [];
const log = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (message) => logs.push({ level, message })]));
try {
  const env = await ensurePythonEnvironment({
    storagePath, pluginDir, pythonPath, log,
    timing: { pollMs: 1000, heartbeatMs: 4000 },
    ...(salt ? { identitySaltForTests: salt } : {}),
  });
  console.log(JSON.stringify({ result: { identity: env.identity, venvDir: env.venvDir, built: env.built, hello: env.hello, interpreter: env.interpreter.name }, logs }));
} catch (err) {
  console.log(JSON.stringify({ error: { name: err?.name, failure: err?.failure, message: err?.message }, logs }));
  process.exitCode = 1;
}
