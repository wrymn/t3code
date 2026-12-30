#!/bin/sh
# Rebuilds this fork for an upstream release: resets a dedicated release
# worktree to the upstream release tag, merges the fork branch (main) and every
# fork/* feature branch, builds the mac app, and prints the built .app path.
# Each branch is merged from origin when the pushed copy is ahead of the local one.
# The desktop app runs this from its update button (see
# apps/desktop/src/electron/ForkUpdater.ts). scripts/fork-status.sh lists the
# feature branches.
#
#   scripts/fork-update.sh build <upstream-version>
#
# Output protocol on stdout: "@progress <0-100>", "@app <path>", "@error <msg>".
# Everything else goes to the log file.
#
# Signing: git config fork.signIdentity <codesigning identity hash or name>.
#
# Env overrides: T3CODE_FORK_DIR (release worktree), T3CODE_FORK_BRANCH (branch
# holding your changes, default main), T3CODE_FORK_UPSTREAM (remote, default upstream).

# Wrapped in main so the shell parses the whole file before the merge below
# rewrites it on disk.
main() {
  set -u
  command=${1:-}
  version=${2:-}
  if [ "$command" != "build" ] || [ -z "$version" ]; then
    echo "@error usage: fork-update.sh build <upstream-version>"
    exit 2
  fi

  script_repo=$(cd "$(dirname "$0")/.." && pwd)
  common_dir=$(git -C "$script_repo" rev-parse --path-format=absolute --git-common-dir) || fail "Not a git checkout: $script_repo"
  primary_repo=$(dirname "$common_dir")
  fork_dir=${T3CODE_FORK_DIR:-$primary_repo-release}
  fork_branch=${T3CODE_FORK_BRANCH:-main}
  upstream=${T3CODE_FORK_UPSTREAM:-upstream}
  release_branch=fork-release
  tag=v$version

  if [ ! -e "$fork_dir" ]; then
    if git -C "$primary_repo" show-ref --verify --quiet "refs/heads/$release_branch"; then
      git -C "$primary_repo" worktree add "$fork_dir" "$release_branch" >/dev/null 2>&1
    else
      git -C "$primary_repo" worktree add -b "$release_branch" "$fork_dir" "$fork_branch" >/dev/null 2>&1
    fi || fail "Could not create the release worktree at $fork_dir"
  fi
  cd "$fork_dir" || fail "Missing release worktree $fork_dir"
  # The reset below discards that checkout, so never run it anywhere else.
  [ "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$common_dir" ] ||
    fail "$fork_dir is not a worktree of $primary_repo"
  [ "$(git symbolic-ref --short -q HEAD)" = "$release_branch" ] ||
    fail "$fork_dir must have $release_branch checked out"

  previous=$(git rev-parse HEAD) || fail "Could not read the current commit of $fork_dir"
  mkdir -p release
  lock="$fork_dir/release/fork-update.lock"
  mkdir "$lock" 2>/dev/null || fail "Another fork update is running (remove $lock if not)"
  trap finish EXIT
  trap 'exit 1' INT TERM
  log="$fork_dir/release/fork-update.log"
  : >"$log"

  echo "@progress 2"
  git fetch "$upstream" --tags --quiet >>"$log" 2>&1 || fail "git fetch $upstream failed (log: $log)"
  # Offline or unpushed work still builds from the local branches.
  git fetch origin --quiet >>"$log" 2>&1 || echo "git fetch origin failed; using local branches" >>"$log"
  git rev-parse --verify --quiet "$tag^{commit}" >/dev/null || fail "Upstream tag $tag not found"
  # Builds regenerate tracked files, so leftovers are expected. Stash them
  # instead of failing, so nothing is lost and the next update still runs.
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    git stash push --quiet -m "fork-update: leftovers before $tag" >>"$log" 2>&1 ||
      fail "Could not stash leftover changes in $fork_dir (log: $log)"
    echo "Stashed leftover changes in $fork_dir (git stash list)" >>"$log"
  fi

  install_merge_drivers

  echo "@progress 5"
  # Rebuilt from the tag each time, so deleting a fork/* branch drops that
  # feature and the version label always matches the upstream source.
  git reset --hard --quiet "$tag" || fail "Could not reset $fork_dir to $tag"
  merge "$fork_branch"
  for feature in $(git for-each-ref --format='%(refname:short)' 'refs/heads/fork/*'); do
    merge "$feature"
  done

  echo "@progress 10"
  vp i >>"$log" 2>&1 || fail "vp i failed (log: $log)"

  echo "@progress 20"
  # One directory per version, so a build never replaces an app the desktop
  # app has already offered to install.
  out="$fork_dir/release/fork/$version"
  rm -rf "$out"
  # Progress during the build is approximate: one point per few log lines.
  {
    T3CODE_FORK_SOURCE="$fork_dir" \
      T3CODE_DESKTOP_UPDATE_REPOSITORY="pingdotgg/t3code" \
      node scripts/build-desktop-artifact.ts --platform mac --target zip \
      --arch "$(uname -m | sed 's/x86_64/x64/')" --build-version "$version" --output-dir "$out" 2>&1
    echo "@exit $?"
  } | {
    lines=0
    status=1
    while IFS= read -r line; do
      case "$line" in
        "@exit "*) status=${line#@exit } ;;
        *)
          echo "$line" >>"$log"
          lines=$((lines + 1))
          percent=$((20 + lines / 3))
          [ "$percent" -gt 90 ] && percent=90
          echo "@progress $percent"
          ;;
      esac
    done
    exit "$status"
  } || fail "Build failed (log: $log)"

  echo "@progress 95"
  zip=$(ls "$out"/*.zip 2>/dev/null | head -n 1)
  [ -n "$zip" ] || fail "Build produced no zip (log: $log)"
  extracted="$out/app"
  ditto -x -k "$zip" "$extracted" || fail "Could not extract $zip"
  app=$(ls -d "$extracted"/*.app 2>/dev/null | head -n 1)
  [ -n "$app" ] || fail "No .app inside $zip"
  # Unsigned builds get a new ad-hoc identity each time, which resets keychain
  # "Always Allow" and privacy grants on every update. A stable certificate keeps them.
  identity=$(git config fork.signIdentity)
  if [ -n "$identity" ]; then
    codesign --force --deep --preserve-metadata=entitlements --sign "$identity" "$app" >>"$log" 2>&1 ||
      fail "Signing with $identity failed (log: $log)"
  fi

  echo "@progress 100"
  echo "@app $app"
}

# The reset to the tag removes this script until "main" is merged. An update that stops in
# between puts the previous build back, or every later one would find no script to run.
finish() {
  [ -e scripts/fork-update.sh ] || git reset --hard --quiet "$previous"
  rm -rf "$lock"
}

fail() {
  echo "@error $1"
  exit 1
}

merge() {
  source=$1
  if git merge-base --is-ancestor "$1" "origin/$1" 2>/dev/null; then source=origin/$1; fi
  if ! T3CODE_FORK_UPDATE=1 git merge --no-edit "$source" >>"$log" 2>&1; then
    conflicts=$(git diff --name-only --diff-filter=U | head -n 5 | tr '\n' ' ')
    git merge --abort >/dev/null 2>&1
    fail "$1 conflicts with $tag in: $conflicts. Merge $tag into $1, resolve, commit, then update again."
  fi
}

# Drivers live in the shared git dir, so they also apply to merges done by hand.
#
# fork-i18n: upstream and fork branches both append keys at the end of the translation
# catalogs, so a line merge conflicts on every nightly. It merges them by top-level key,
# keeping each entry's text as formatted, and falls back to a line merge when one key
# changed on both sides.
#
# fork-tests: the build never reads test files, so during an update a conflicting test file
# keeps the version already merged and the branch's change to it waits for the next manual
# merge of the tag. Outside an update it is an ordinary line merge.
install_merge_drivers() {
  tests_driver="$common_dir/fork-merge-tests.sh"
  cat >"$tests_driver" <<'EOF'
merged=$(mktemp) || exit 1
cp "$2" "$merged"
if git merge-file -L ours -L base -L theirs "$merged" "$1" "$3"; then
  mv "$merged" "$2"
  exit 0
fi
if [ -n "${T3CODE_FORK_UPDATE:-}" ]; then
  rm -f "$merged"
  echo "fork-tests: kept the already merged $4; this branch's change to it was skipped" >&2
  exit 0
fi
mv "$merged" "$2"
exit 1
EOF
  git config merge.fork-tests.driver "sh '$tests_driver' %O %A %B %P"

  driver="$common_dir/fork-merge-i18n.mjs"
  cat >"$driver" <<'EOF'
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const [basePath, oursPath, theirsPath] = process.argv.slice(2);

function entries(path) {
  const lines = NodeFS.readFileSync(path, "utf8").split("\n");
  if (lines[0] !== "{") return null;
  const map = new Map();
  let key = null;
  let block = [];
  const flush = () => key !== null && map.set(key, block.join("\n").replace(/,$/, ""));
  for (const line of lines.slice(1)) {
    const start = /^ {2}("(?:[^"\\]|\\.)*"):/.exec(line);
    if (start) {
      flush();
      key = start[1];
      block = [line];
    } else if (line === "}") {
      flush();
      return map;
    } else if (key !== null) block.push(line);
    else if (line.trim() !== "") return null;
  }
  return null;
}

function merge(base, ours, theirs) {
  const out = new Map();
  for (const [key, mine] of ours) {
    const was = base.get(key);
    const other = theirs.get(key);
    if (other === undefined) {
      if (was === undefined) out.set(key, mine);
      else if (was !== mine) return null;
    } else if (mine === other || other === was) out.set(key, mine);
    else if (mine === was) out.set(key, other);
    else return null;
  }
  for (const [key, other] of theirs) {
    if (ours.has(key)) continue;
    const was = base.get(key);
    if (was === undefined) out.set(key, other);
    else if (was !== other) return null;
  }
  return out;
}

function lineMerge() {
  try {
    NodeChildProcess.execFileSync("git", ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", oursPath, basePath, theirsPath]);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}

const [base, ours, theirs] = [basePath, oursPath, theirsPath].map(entries);
const merged = base && ours && theirs ? merge(base, ours, theirs) : null;
if (!merged) lineMerge();
const text = merged.size === 0 ? "{}\n" : `{\n${[...merged.values()].join(",\n")}\n}\n`;
JSON.parse(text);
NodeFS.writeFileSync(oursPath, text);
EOF
  git config merge.fork-i18n.driver "node '$driver' %O %A %B"

  mkdir -p "$common_dir/info"
  for rule in '**/i18n/translations/*.json merge=fork-i18n' '*.test.ts merge=fork-tests' \
    '*.test.tsx merge=fork-tests'; do
    grep -qsxF "$rule" "$common_dir/info/attributes" || echo "$rule" >>"$common_dir/info/attributes"
  done
}

main "$@"; exit $?
