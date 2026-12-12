// Exercise the same packed bytes through the native npm shims on every supported OS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [tarball] = process.argv.slice(2);
if (!tarball || process.argv.length !== 3) throw new Error("Usage: node scripts/smoke-package.ts <candidate.tgz>");
const cwd = await mkdtemp(join(tmpdir(), "milieu-consumer-"));
try {
  await copyFile(tarball, join(cwd, "candidate.tgz"));
  await writeFile(join(cwd, "package.json"), '{"name":"milieu-consumer","private":true}');
  const sha256 = createHash("sha256").update(await readFile(join(cwd, "candidate.tgz"))).digest("hex");
  const win = process.platform === "win32";
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith("_API_KEY")));
  function run(exe: string, args: string[], expectedExit = 0) {
    // npm uses .cmd shims on Windows. Only fixed arguments are passed to the shell.
    const result = spawnSync(exe, args, { cwd, env, encoding: "utf8", shell: win });
    assert.ifError(result.error);
    assert.equal(result.status, expectedExit, exe + " " + args.join(" ") + "\n" + result.stderr + result.stdout);
    return result.stdout;
  }
  run(win ? "npm.cmd" : "npm", ["install", "--engine-strict", "--no-audit", "--no-fund", "./candidate.tgz"]);
  const pkg = join(cwd, "node_modules", "milieu-cli");
  const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  const readme = await readFile(join(pkg, "README.md"), "utf8");
  const localGuides = [...readme.matchAll(/\]\((?:\.\/)?(docs\/[^)#\s]+)(?:#[^)\s]+)?\)/g)].map(match => match[1]);
  for (const guide of localGuides) await access(resolve(pkg, guide));
  await writeFile(join(cwd, "offline.cjs"), [
    "const deny = () => { throw Error('network disabled in package smoke test'); };",
    "require('node:net').Socket.prototype.connect = deny;",
    "require('node:dns/promises').lookup = deny;",
    "globalThis.fetch = deny;",
  ].join("\n"));
  env.NODE_OPTIONS = "--require=./offline.cjs";
  for (const bin of ["milieu", "milieu-cli"]) {
    const exe = win ? ".\\node_modules\\.bin\\" + bin + ".cmd" : "./node_modules/.bin/" + bin;
    assert.equal(run(exe, ["--version"]).trim(), manifest.version);
    assert.match(run(exe, ["scan", "--help"]), /--require-complete/);
    assert.match(run(exe, ["diff", "--help"]), /--map-origin/);
    // Exercise the packaged scan worker and its transport without opening a socket.
    const blocked = JSON.parse(run(exe, ["scan", "https://127.0.0.1", "--no-registry-lookup", "--json"], 1));
    assert.equal(blocked.ok, true);
    assert.equal(blocked.incomplete, true);
    assert.equal(blocked.overallScore, null);
    assert.equal(blocked.overallScoreLabel, null);
    assert.equal(blocked.bridges[0].abortReason, "ssrf_blocked");
    assert.equal(blocked.bridges[0].score, null);
    assert.equal(blocked.bridges[0].checks[0].status, "error");
    assert.equal(blocked.requestContext.denied, 0);
    assert.equal(blocked.requestContext.started, 0);
    const report = bin + "-scan.json";
    await writeFile(join(cwd, report), JSON.stringify(blocked));
    const comparison = JSON.parse(run(exe, ["diff", report, report, "--json"]));
    assert.equal(comparison.version, manifest.version);
    assert.equal(comparison.baseOrigin, "https://127.0.0.1");
    assert.equal(comparison.headOrigin, comparison.baseOrigin);
    assert.deepEqual(comparison.findings, []);
    console.log(bin + " passed version, help, offline scan and report comparison");
  }
  console.log(JSON.stringify({ sha256, os: process.platform, arch: process.arch, node: process.version }));
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `sha256=${sha256}\n`);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
