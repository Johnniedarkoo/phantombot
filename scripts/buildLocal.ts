import { spawnSync } from "node:child_process";

function git(...args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.error}`);
  }
  return result.stdout.trim();
}

const baseTag = git("describe", "--tags", "--abbrev=0", "--first-parent", "--match", "v1.1.[0-9]*");
if (!/^v1\.1\.\d+$/.test(baseTag)) {
  throw new Error(`Expected an upstream v1.1 release tag, got ${baseTag}`);
}
const commit = git("rev-parse", "--short=12", "HEAD");
const dirty = git("status", "--porcelain", "--untracked-files=no") ? ".dirty" : "";
const version = `${baseTag.slice(1)}-local+g${commit}${dirty}`;
console.log(`Building PhantomBot ${version}`);
const build = Bun.spawn([process.execPath, "build", "--compile", "./src/index.ts",
  "--define", `PHANTOMBOT_LOCAL_VERSION=${JSON.stringify(version)}`, ...process.argv.slice(2),
], { stdout: "inherit", stderr: "inherit" });
process.exitCode = await build.exited;
