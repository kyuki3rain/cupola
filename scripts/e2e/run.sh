#!/usr/bin/env bash
# scripts/e2e/run.sh — invoke the Rust E2E test crates in `tests/e2e_*.rs`.
#
# Usage:
#   scripts/e2e/run.sh                   # all E2E scenarios (every tag)
#   scripts/e2e/run.sh --tag init        # only `init`-tagged scenarios
#   scripts/e2e/run.sh --tag init --tag doctor   # union of init + doctor
#   scripts/e2e/run.sh -- --nocapture    # forward args after `--` to cargo test
#
# Tag → cargo test target mapping is filename-based: each test file under
# `tests/e2e_<tag>.rs` becomes the binary for that tag. A scenario that
# logically carries multiple tags lives in its primary tag's file (the
# strategy doc owns the assignment).
#
# This script is intentionally bash and intentionally thin — heavy lifting
# (TestEnv, ephemeral repo, ManagedChild) is in `tests/e2e/` and reused
# from every test binary.

set -euo pipefail
IFS=$'\n\t'

# Tags currently implemented. Extend in lockstep with new
# `tests/e2e_<tag>.rs` files; an unknown tag exits with a clear
# error instead of silently selecting nothing.
KNOWN_TAGS=(init doctor polling runner tracker lifecycle)

tags=()
cargo_passthrough=()
saw_double_dash=0

while [[ $# -gt 0 ]]; do
  if [[ "$saw_double_dash" -eq 1 ]]; then
    cargo_passthrough+=("$1"); shift; continue
  fi
  case "$1" in
    --keep-repo)
      export CUPOLA_E2E_KEEP_REPO=1; shift ;;
    --reuse-repo)
      [[ $# -ge 2 ]] || { echo "error: --reuse-repo requires a value" >&2; exit 2; }
      export CUPOLA_E2E_REUSE_REPO="$2"; shift 2 ;;
    --tag)
      [[ $# -ge 2 ]] || { echo "error: --tag requires a value" >&2; exit 2; }
      tags+=("$2"); shift 2 ;;
    --tag=*)
      tags+=("${1#--tag=}"); shift ;;
    --) saw_double_dash=1; shift ;;
    -h|--help)
      sed -n '2,/^set -euo/p' "$0" | sed -n '/^#/p' | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *)
      echo "error: unrecognised argument: $1" >&2
      echo "       use --tag NAME or pass cargo-test args after a literal --" >&2
      exit 2 ;;
  esac
done

# Validate every tag the caller asked for. The `(( ${#tags[@]} ))` guard
# is required because `for tag in "${tags[@]:-}"` expands to a single
# empty-string iteration when the array is empty under set -u, which
# then trips the unknown-tag branch with a confusing message.
if (( ${#tags[@]} > 0 )); then
  for tag in "${tags[@]}"; do
    found=0
    for known in "${KNOWN_TAGS[@]}"; do
      [[ "$tag" == "$known" ]] && { found=1; break; }
    done
    if [[ "$found" -eq 0 ]]; then
      printf 'error: unknown tag `%s`; known: %s\n' \
        "$tag" "${KNOWN_TAGS[*]}" >&2
      exit 2
    fi
  done
fi

# Common cargo flags. `--release` so the binary under test matches what
# operators install. `--test-threads=1` because scenarios may share a
# real GitHub user (and inherit `gh` auth) — serialising avoids any
# accidental cross-talk while the suite is still small.
cargo_args=(test --release --no-fail-fast)
test_args=(--ignored --test-threads=1)

if [[ ${#tags[@]} -eq 0 ]]; then
  # No tag filter → run every E2E test binary (the `--ignored` flag
  # is what restricts the scope; non-E2E tests are not ignored).
  cargo_args+=(--tests)
  exec cargo "${cargo_args[@]}" -- "${test_args[@]}" "${cargo_passthrough[@]}"
fi

exit_code=0
for tag in "${tags[@]}"; do
  printf '\n==> E2E tag: %s\n' "$tag"
  if ! cargo "${cargo_args[@]}" --test "e2e_${tag}" \
        -- "${test_args[@]}" "${cargo_passthrough[@]}"; then
    exit_code=1
  fi
done
exit "$exit_code"
