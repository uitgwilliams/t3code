#!/usr/bin/env bash
# Runs a CI step command, teeing output into $RUNNER_TEMP/ci-reports/<key>.log
# and recording failed steps for scripts/ci/failure-summary.py without rerunning.
set -uo pipefail

safe_output=false
if [[ "${1:-}" == "--safe-output" ]]; then
  safe_output=true
  shift
fi

if (( $# < 3 )); then
  echo "Usage: run-step.sh [--safe-output] <key> <label> <command...>" >&2
  exit 2
fi

key="$1"
label="$2"
shift 2

reports_dir="${CI_REPORTS_DIR:-${RUNNER_TEMP:-/tmp}/ci-reports}"
mkdir -p "$reports_dir"
log_file="$reports_dir/${key}.log"

if [[ "$safe_output" == true ]]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "$script_dir/../.." && pwd)"
  sanitizer="$repo_root/.github/scripts/runner-safe-output.py"
  "$@" 2>&1 | python3 -u "$sanitizer" | tee "$log_file"
  status="${PIPESTATUS[0]}"
else
  "$@" 2>&1 | tee "$log_file"
  status="${PIPESTATUS[0]}"
fi

if (( status != 0 )); then
  printf '%s\t%s\t%d\n' "$key" "$label" "$status" >> "$reports_dir/failed-steps.tsv"
fi

exit "$status"
