// oxlint-disable effecttsgo/node-builtin-import -- The updater calls these from electron-updater's promise API.
import * as NodeChildProcess from "node:child_process";

// Stages the new bundle beside the current one so the swap is two renames, then
// reopens whichever app is in place; the log sits next to the built app. One helper
// (a symlink naming its PID) owns a bundle: a second would delete the first's
// staging and backup, and mv would nest bundles inside the one just placed.
export const SWAP_APP_SCRIPT = `
pid=$1 next=$2 current=$3
exec >>"$(dirname "$next")/install.log" 2>&1
owner="$current.installing" staged="$current.next" previous="$current.previous"
if ! ln -s "$$" "$owner" 2>/dev/null; then
  echo "installation marker already exists for $current; leave it untouched"
  exit 1
fi
trap 'rm -f "$owner"' EXIT
[ -e "$current" ] || [ ! -e "$previous" ] || mv "$previous" "$current"
rm -rf "$staged" "$previous"
ditto "$next" "$staged" && staged_ok=1 || echo "staging $next failed"
while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
if [ -n "\${staged_ok:-}" ] && mv "$current" "$previous"; then
  if mv "$staged" "$current"; then rm -rf "$previous"; else mv "$previous" "$current"; fi
fi
rm -rf "$staged"
open "$current"
`;

/**
 * Whether `main` or any `fork/*` branch in the fork checkout has commits that
 * `builtCommit` (the commit this app was built from) does not contain. An
 * unknown commit or a git failure counts as no changes, so a broken checkout
 * never offers a rebuild on every check.
 */
export function hasUnbuiltForkChanges(forkSource: string, builtCommit: string): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["rev-list", "-n", "1", "refs/heads/main", "--branches=fork/*", "--not", builtCommit, "--"],
      { cwd: forkSource },
      (error, stdout) => resolve(error === null && stdout.trim() !== ""),
    );
  });
}

/**
 * The upstream version `scripts/fork-verify.sh` last merged and checked, read from
 * the subject of `origin/fork-verified`.
 */
export function readVerifiedVersion(forkSource: string): Promise<string> {
  const git = (...args: ReadonlyArray<string>) =>
    new Promise<string>((resolve, reject) => {
      NodeChildProcess.execFile("git", args, { cwd: forkSource }, (error, stdout) =>
        error === null ? resolve(stdout.trim()) : reject(error),
      );
    });
  const ref = "refs/remotes/origin/fork-verified";
  return git("fetch", "--quiet", "origin", `+refs/heads/fork-verified:${ref}`)
    .then(() => git("log", "-1", "--format=%s", ref))
    .then((subject) => {
      const version = /^Fork verified (\d\S*)$/.exec(subject)?.[1];
      if (version === undefined) throw new Error(`Unexpected fork-verified commit: ${subject}`);
      return version;
    });
}
