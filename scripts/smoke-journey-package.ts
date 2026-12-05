// Exercise the same packed bytes through the native npm shims on every supported OS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [tarball] = process.argv.slice(2);
if (!tarball || process.argv.length !== 3) throw new Error("Usage: node scripts/smoke-journey-package.ts <candidate.tgz>");
const cwd = await mkdtemp(join(tmpdir(), "milieu-consumer-"));
try {
  await copyFile(tarball, join(cwd, "candidate.tgz"));
  await writeFile(join(cwd, "package.json"), '{"name":"journey-consumer","private":true}');
  const sha256 = createHash("sha256").update(await readFile(join(cwd, "candidate.tgz"))).digest("hex");
  const win = process.platform === "win32";
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  function run(exe: string, args: string[], expectedExit = 0) {
    // npm uses .cmd shims on Windows. Only fixed arguments are passed to the shell.
    const result = spawnSync(exe, args, { cwd, env, encoding: "utf8", shell: win });
    assert.ifError(result.error);
    assert.equal(result.status, expectedExit, exe + " " + args.join(" ") + "\n" + result.stderr + result.stdout);
    return result.stdout;
  }
  run(win ? "npm.cmd" : "npm", ["install", "--engine-strict", "--no-audit", "--no-fund", "./candidate.tgz"]);
  const pkg = join(cwd, "node_modules", "milieu-cli");
  const readme = await readFile(join(pkg, "README.md"), "utf8");
  const localGuides = [...readme.matchAll(/\]\((?:\.\/)?(docs\/[^)#\s]+)(?:#[^)\s]+)?\)/g)].map(match => match[1]);
  assert.ok(localGuides.includes("docs/journeys.md") && localGuides.includes("docs/journey-qualification.md"));
  for (const guide of localGuides) await access(resolve(pkg, guide));
  await writeFile(join(cwd, "offline.cjs"), [
    "const deny = () => { throw Error('network disabled in installed walkthrough'); };",
    "require('node:net').Socket.prototype.connect = deny;",
    "require('node:dns/promises').lookup = deny;",
    "globalThis.fetch = deny;",
  ].join("\n"));
  env.NODE_OPTIONS = "--require=./offline.cjs";
  for (const bin of ["milieu", "milieu-cli"]) {
    const exe = win ? ".\\node_modules\\.bin\\" + bin + ".cmd" : "./node_modules/.bin/" + bin;
    assert.match(run(exe, ["scan", "--help"]), /--require-complete/);
    // Exercise the packaged scan worker and its transport without opening a socket.
    const blocked = JSON.parse(run(exe, ["scan", "https://127.0.0.1", "--no-registry-lookup", "--json"], 1));
    assert.equal(blocked.bridges[0].abortReason, "ssrf_blocked");
    assert.equal(blocked.requestContext.started, 0);
    const demo = JSON.parse(run(exe, ["journey", "demo", "--json"]));
    assert.equal(demo.kind, "journey_demo");
    assert.equal(demo.ok, true);
    const grounded = demo.runs.find((r: {caseKind: string}) => r.caseKind === "grounded_answer");
    assert.equal(grounded.schemaVersion, 3);
    const catalog = demo.runs.filter((r: {caseKind: string}) => r.caseKind === "api_read");
    const reportPath = (target: string) => bin + "-" + target + ".json";
    for (const target of ["working", "docs-missing", "broken"]) {
      const report = catalog.find((r: {target: {name: string}}) => r.target.name === target);
      assert.equal(report.schemaVersion, 2);
      await writeFile(join(cwd, reportPath(target)), JSON.stringify(report));
    }
    const broken = run(exe, ["journey", "inspect", reportPath("broken"), "--verbose"]);
    assert.match(broken, /items-array fail/);
    assert.match(broken, /Direct API control: fail/);
    const docs = run(exe, ["journey", "inspect", reportPath("docs-missing")]);
    assert.match(docs, /api\.docs_excerpt fail/);
    assert.match(docs, /Direct API control: pass/);
    const name = bin + "-authored.json";
    assert.ok(run(exe, ["journey", "init", name, "--kind", "api_read"]).includes("journey validate " + name));
    assert.equal(JSON.parse(run(exe, ["journey", "validate", name, "--json"])).kind, "journey_validation");
    const gate = run(exe, ["journey", "compare", reportPath("working"), reportPath("broken"), "--gate"], 1);
    assert.match(gate, /Gate: regression/);
    console.log(bin + " passed scan help, offline scan, demo, inspect, init, validate and gated comparison (exit 1)");
  }
  console.log(JSON.stringify({ sha256, os: process.platform, arch: process.arch, node: process.version }));
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `sha256=${sha256}\n`);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
