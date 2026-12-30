#!/usr/bin/env bash
# Seed and merge isolated Vitest fsModuleCache directories for parallel CI lanes.
# Vitest writes module files and per-project manifests via temp+rename, while
# _metadata.json is overwritten in place and cleared on lockfile mismatch.
# Hardlinking module/manifest files and copying _metadata.json gives each lane
# a warm, independent cache without duplicating disk bytes.
set -euo pipefail

exec python3 -B - "$@" <<'PY'
import errno
import os
import shutil
import sys
from pathlib import Path


def link_or_copy(src: Path, dest: Path) -> None:
    try:
        os.link(src, dest)
    except OSError as exc:
        if exc.errno in (errno.EXDEV, errno.EPERM, errno.EACCES, errno.EMLINK, errno.EOPNOTSUPP):
            shutil.copy2(src, dest)
        else:
            raise


def replace_with_link_or_copy(src: Path, dest: Path) -> None:
    tmp = dest.with_name(f".{dest.name}.merge-{os.getpid()}")
    try:
        if tmp.exists():
            tmp.unlink()
        link_or_copy(src, tmp)
        os.replace(tmp, dest)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise


def cmd_seed(src_arg: str, dest_arg: str) -> int:
    src = Path(src_arg)
    dest = Path(dest_arg)
    if dest.exists() or dest.is_symlink():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)
    if not src.is_dir():
        return 0
    with os.scandir(src) as it:
        for entry in it:
            if not entry.is_file(follow_symlinks=False):
                continue
            src_path = Path(entry.path)
            dest_path = dest / entry.name
            if entry.name == "_metadata.json":
                shutil.copy2(src_path, dest_path)
            else:
                link_or_copy(src_path, dest_path)
    return 0


def cmd_merge(dest_arg: str, src_args: list[str]) -> int:
    dest = Path(dest_arg)
    dest.mkdir(parents=True, exist_ok=True)
    for src_arg in src_args:
        src = Path(src_arg)
        if not src.is_dir():
            continue
        with os.scandir(src) as it:
            for entry in it:
                if not entry.is_file(follow_symlinks=False):
                    continue
                name = entry.name
                src_path = Path(entry.path)
                dest_path = dest / name
                if not dest_path.exists():
                    if name == "_metadata.json":
                        shutil.copy2(src_path, dest_path)
                    else:
                        link_or_copy(src_path, dest_path)
                    continue
                if name in ("_metadata.json", "CACHEDIR.TAG"):
                    continue
                if name.startswith("_manifest-") and name.endswith(".json"):
                    src_st = entry.stat(follow_symlinks=False)
                    dest_st = dest_path.stat()
                    if src_st.st_ino != dest_st.st_ino and src_st.st_mtime_ns > dest_st.st_mtime_ns:
                        replace_with_link_or_copy(src_path, dest_path)
    return 0


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("Usage: vitest-cache.sh <seed|merge> ...", file=sys.stderr)
        return 2
    cmd = argv[1]
    if cmd == "seed" and len(argv) == 4:
        return cmd_seed(argv[2], argv[3])
    if cmd == "merge" and len(argv) >= 4:
        return cmd_merge(argv[2], argv[3:])
    print("Usage: vitest-cache.sh <seed|merge> ...", file=sys.stderr)
    return 2


raise SystemExit(main(sys.argv))
PY
