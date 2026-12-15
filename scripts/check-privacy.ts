// Inspect the Git index so this same check works before committing and in CI.
import { spawnSync } from "node:child_process";

function fail(reason: string): never {
  console.error("Privacy check failed. " + reason);
  process.exit(1);
}

// Never echo a matching line, private filename or malformed manifest into CI logs.
function git(...args: string[]) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0 && !(args[0] === "grep" && result.status === 1)) {
    fail("Could not inspect tracked files. Run this from a Git checkout.");
  }
  return result;
}

if (git("ls-files", "--cached", "--ignored", "--exclude-from=.gitignore", "-z").stdout) {
  fail("A tracked path matches .gitignore. Remove internal planning files and other ignored files from the index.");
}

// Require an absolute path at a boundary, avoiding API paths such as /api/users/123.
const home = String.raw`(^|[^[:alnum:]_./-]|file://)(/(Users|home)/|[[:alpha:]]:[/\\]+[Uu]sers[/\\]+)[[:alnum:]_.-]`;
if (git("grep", "--cached", "-qI", "-E", home, "--").status === 0) {
  fail("A tracked file contains a local home directory. Use a relative path or a placeholder.");
}

const manifest = git("show", ":package.json").stdout;
try {
  const { author, maintainers, contributors } = JSON.parse(manifest);
  const contacts = JSON.stringify([author, maintainers, contributors]);
  if (/[^\s<>"@/()]@[^\s<>"@/()]/.test(contacts)) {
    fail("Use handles instead of email addresses in package.json contact fields.");
  }
} catch {
  fail("Could not parse the tracked package.json.");
}
