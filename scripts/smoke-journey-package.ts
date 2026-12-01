// Install precisely these tarball bytes in a new consumer project on each native OS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [tarball] = process.argv.slice(2);
const cwd = await mkdtemp(join(tmpdir(), "milieu-consumer-"));
await copyFile(tarball, join(cwd, "candidate.tgz"));
await writeFile(join(cwd, "package.json"), '{"name":"journey-consumer","private":true}');
const sha256 = createHash("sha256").update(await readFile(tarball)).digest("hex");
const win = process.platform === "win32";
const env = { ...process.env };
delete env.OPENAI_API_KEY;
function run(exe: string, args: string[]) {
  // On Windows npm exposes both binaries as .cmd shims. All command arguments here are constants.
  const result = spawnSync(exe, args, { cwd, env, encoding: "utf8", shell: win });
  if (result.error || result.status !== 0) throw new Error(exe + " failed: " + (result.error?.message ?? result.stderr));
  return result.stdout;
}
run(win ? "npm.cmd" : "npm", ["install", "--engine-strict", "--no-audit", "--no-fund", "./candidate.tgz"]);
for (const bin of ["milieu", "milieu-cli"]) {
  const exe = win ? ".\\node_modules\\.bin\\" + bin + ".cmd" : "./node_modules/.bin/" + bin;
  assert.match(run(exe, ["scan", "--help"]), /--require-complete/);
  const demo = JSON.parse(run(exe, ["journey", "demo", "--json"]));
  assert.equal(demo.kind, "journey_demo");
  assert.equal(demo.ok, true);
  assert.equal(demo.runs.length, 4);
  console.log(bin + " passed scan --help and journey demo --json");
}
console.log(JSON.stringify({ sha256, os: process.platform, arch: process.arch, node: process.version, cwd }));
