import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32");
const argv = [process.execPath, "-e", "process.stdin.pipe(process.stdout)"];
const payload = "stdin-203609:<проверка>\n".repeat(512);
if (process.argv[2] === "inherit") {
  const { spawnAndWait } = await import("../../src/process/spawn-utils.ts");
  const child = await spawnAndWait({ argv, options: { stdio: ["inherit","pipe","pipe"] } });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  assert.deepEqual(await once(child,"close"), [0,null]);
} else {
  const { runUtf8CommandWithTimeout } = await import("../../src/process/exec.ts");
  const result = await runUtf8CommandWithTimeout(argv, { input: payload, timeoutMs: 15000 });
  assert.equal(result.code,0,result.stderr);
  assert.equal(result.termination,"exit");
  assert(result.stdout === payload, "explicit stdin was lost or modified");
  console.log("PASS real runUtf8CommandWithTimeout and piped stdin", Buffer.byteLength(payload));
  const inherited = spawnSync(process.execPath,["--import","tsx",fileURLToPath(import.meta.url),"inherit"],
    { input:payload, timeout:30000, encoding:"utf8" });
  assert.equal(inherited.status,0,inherited.stderr);
  assert(inherited.stdout===payload,"inherited stdin was lost or modified");
  console.log("PASS real spawnAndWait and inherited stdin", Buffer.byteLength(payload));
}
