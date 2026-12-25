#!/usr/bin/env bash
# Run a command with /usr/local/libexec/uit-coreutils/mv overlaid onto /usr/bin/mv
# in a private mount namespace, keeping the caller's user, environment, cwd,
# arguments, and exit code.
#
# Uses sudo unshare instead of an outer bwrap because Ubuntu's bwrap AppArmor
# profile stacks unpriv_bwrap on children and denies capabilities, which breaks
# the inner bwrap user-namespace sandbox.
set -euo pipefail

if (( $# < 1 )); then
  echo "Usage: with-trial-mv.sh <command> [args...]" >&2
  exit 2
fi

trial_mv="/usr/local/libexec/uit-coreutils/mv"
if [[ ! -x "$trial_mv" ]]; then
  echo "::error::OpenCode trial sandbox tests require executable ${trial_mv} to overlay /usr/bin/mv (GNU coreutils >= 9.5)." >&2
  exit 1
fi

uid="$(id -u)"
gid="$(id -g)"
groups="$(id -G | tr ' ' ',')"
env_file="$(umask 077 && mktemp "${RUNNER_TEMP:-/tmp}/g3-trial-mv-env-XXXXXX")"
trap 'rm -f -- "$env_file"' EXIT
env -0 > "$env_file"

exec_with_env='import os, signal, sys
env_file, cmd = sys.argv[1], sys.argv[2:]
with open(env_file, "rb") as fh:
    raw = fh.read()
os.unlink(env_file)
env = dict(
    (os.fsdecode(k), os.fsdecode(v))
    for entry in raw.split(b"\0")
    if b"=" in entry
    for k, v in (entry.split(b"=", 1),)
)
for sig in (signal.SIGPIPE, signal.SIGXFSZ):
    signal.signal(sig, signal.SIG_DFL)
os.execvpe(cmd[0], cmd, env)'

sudo -n -- unshare --mount --propagation private -- \
  bash -euo pipefail -c '
    mv_bin="$1"
    uid="$2"
    gid="$3"
    groups="$4"
    env_file="$5"
    exec_with_env="$6"
    shift 6
    mount --bind "$mv_bin" /usr/bin/mv
    mount -o bind,remount,ro /usr/bin/mv
    exec setpriv --reuid="$uid" --regid="$gid" --groups="$groups" --inh-caps=-all -- \
      python3 -c "$exec_with_env" "$env_file" "$@"
  ' _ "$trial_mv" "$uid" "$gid" "$groups" "$env_file" "$exec_with_env" "$@"
