#!/bin/sh
# Test-merges this fork onto the newest upstream nightly and, when everything
# passes, publishes the result as origin/fork-verified. The desktop app offers
# only that version (see apps/desktop/src/electron/ForkUpdater.ts), so a nightly
# that conflicts with the fork never reaches the update button.
#
#   scripts/fork-verify.sh [upstream-version]
#
# Works on what is pushed: origin/main plus every origin/fork/* branch.
# Exit 0: verified, or already verified. 1: could not run. 3: "@conflict <branch>:
# <files>" lines name every branch that needs the tag merged. 4: checks failed.
#
# Env overrides: T3CODE_FORK_VERIFY_DIR (disposable worktree), T3CODE_FORK_UPSTREAM.
main() {
  set -u
  script_repo=$(cd "$(dirname "$0")/.." && pwd)
  common_dir=$(git -C "$script_repo" rev-parse --path-format=absolute --git-common-dir) || fail "Not a git checkout: $script_repo"
  primary_repo=$(dirname "$common_dir")
  verify_dir=${T3CODE_FORK_VERIFY_DIR:-$primary_repo-verify}
  upstream=${T3CODE_FORK_UPSTREAM:-upstream}
  verified=refs/remotes/origin/fork-verified

  cd "$primary_repo" || fail "Missing $primary_repo"
  git fetch "$upstream" --tags --quiet || fail "git fetch $upstream failed"
  git fetch origin --prune --quiet || fail "git fetch origin failed"
  git fetch origin --quiet "+refs/heads/fork-verified:$verified" 2>/dev/null

  if [ -n "${1:-}" ]; then
    tag=v$1
  else
    tag=$(git for-each-ref --sort=-creatordate --count=1 --format='%(refname:short)' 'refs/tags/v*-nightly.*')
  fi
  git rev-parse --verify --quiet "$tag^{commit}" >/dev/null || fail "Upstream tag $tag not found"
  branches="origin/main $(git for-each-ref --format='%(refname:short)' 'refs/remotes/origin/fork/*')"

  # Naming every merged commit makes a removed branch count as a change too.
  message=$(
    printf 'Fork verified %s\n\n' "${tag#v}"
    for branch in $branches; do echo "$(git rev-parse "$branch") $branch"; done
  )
  if [ "$(git log -1 --format=%B "$verified" 2>/dev/null)" = "$message" ]; then
    echo "@verified ${tag#v} (unchanged)"
    exit 0
  fi

  if [ ! -e "$verify_dir" ]; then
    git worktree prune
    git worktree add --quiet --detach "$verify_dir" "$tag" || fail "Could not create $verify_dir"
  fi
  cd "$verify_dir" || fail "Missing $verify_dir"
  # The reset below discards that checkout, so never run it anywhere else.
  [ "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$common_dir" ] ||
    fail "$verify_dir is not a worktree of $primary_repo"
  [ -z "$(git symbolic-ref --short -q HEAD)" ] || fail "$verify_dir must have a detached HEAD"
  mkdir "$common_dir/fork-verify.lock" 2>/dev/null ||
    fail "Another verification is running (remove $common_dir/fork-verify.lock if not)"
  trap 'rm -rf "$common_dir/fork-verify.lock"' EXIT INT TERM
  log="$common_dir/fork-verify.log"
  : >"$log"

  git reset --hard --quiet "$tag" || fail "Could not reset $verify_dir to $tag"
  conflicted=0
  for branch in $branches; do
    git merge --no-edit --no-verify "$branch" >>"$log" 2>&1 && continue
    conflicted=1
    echo "@conflict $branch: $(git diff --name-only --diff-filter=U | tr '\n' ' ')"
    git merge --abort >/dev/null 2>&1
  done
  if [ "$conflicted" -ne 0 ]; then
    echo "@tag $tag"
    exit 3
  fi
  merged=$(git rev-parse HEAD)

  vp i >>"$log" 2>&1 || check_failed "vp i"
  vp run check </dev/null >>"$log" 2>&1 || check_failed "vp run check"
  vp run i18n:check >>"$log" 2>&1 || check_failed "vp run i18n:check"

  commit=$(git commit-tree "$merged^{tree}" -p "$merged" -m "$message") ||
    fail "Could not record the verified commit"
  # Rebuilt from the tag each time, so the published ref is replaced, not extended.
  git push --quiet --force --no-verify origin "$commit:refs/heads/fork-verified" >>"$log" 2>&1 ||
    fail "Could not push fork-verified (log: $log)"
  git update-ref "$verified" "$commit"
  echo "@verified ${tag#v}"
}

fail() {
  echo "@error $1"
  exit 1
}

check_failed() {
  echo "@failed $1 on $tag (log: $log)"
  exit 4
}

main "$@"; exit $?
