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
mkdir -p "$reports_dir" || exit $?
log_file="$reports_dir/${key}.log"

if [[ "$safe_output" == true ]]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "$script_dir/../.." && pwd)"
  sanitizer="$repo_root/.github/scripts/runner-safe-output.py"
  "$@" 2>&1 | python3 -u "$sanitizer" | tee "$log_file"
  pipe_status=("${PIPESTATUS[@]}")
  cmd_status="${pipe_status[0]}"
  sanitizer_status="${pipe_status[1]}"
  tee_status="${pipe_status[2]}"
  if (( cmd_status != 0 )); then
    status="$cmd_status"
  elif (( sanitizer_status != 0 )); then
    echo "run-step.sh: output sanitizer failed with exit code $sanitizer_status" >&2
    status="$sanitizer_status"
  elif (( tee_status != 0 )); then
    echo "run-step.sh: tee failed with exit code $tee_status" >&2
    status="$tee_status"
  else
    status=0
  fi
else
  "$@" 2>&1 | tee "$log_file"
  pipe_status=("${PIPESTATUS[@]}")
  cmd_status="${pipe_status[0]}"
  tee_status="${pipe_status[1]}"
  if (( cmd_status != 0 )); then
    status="$cmd_status"
  elif (( tee_status != 0 )); then
    echo "run-step.sh: tee failed with exit code $tee_status" >&2
    status="$tee_status"
  else
    status=0
  fi
fi

if (( status != 0 )); then
  failed_steps_file="$reports_dir/failed-steps.tsv"
  if [[ -n "${CI_FAILED_STEPS_FILE:-}" ]] &&
    [[ -z "${CI_FAILED_STEPS_REPORTS_DIR:-}" || "$reports_dir" == "$CI_FAILED_STEPS_REPORTS_DIR" ]]; then
    failed_steps_file="$CI_FAILED_STEPS_FILE"
  fi
  mkdir -p "$(dirname "$failed_steps_file")" || exit "$status"
  printf '%s\t%s\t%d\n' "$key" "$label" "$status" >> "$failed_steps_file"
fi

exit "$status"
