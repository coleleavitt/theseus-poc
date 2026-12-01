"""Check a captured request and response without invoking a model."""

import argparse
from difflib import unified_diff
from pathlib import Path
import subprocess
import sys

from shadow import read_case, replay


def snippet(data, first):
    start = max(first - 60, 0)
    while start < len(data) and data[start] & 0xC0 == 0x80:
        start += 1
    return data[start:start + 120].decode("utf-8", errors="ignore")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", type=Path)
    args = parser.parse_args()
    try:
        differences = replay(read_case(args.case))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"STATUS: ERROR\n{error}", file=sys.stderr)
        return 2
    if not differences:
        print("STATUS: MATCH")
        return 0
    print("STATUS: DIFF")
    for diff in differences:
        meta = diff.metadata()
        first = meta["first_diff_byte"]
        print(f"step={diff.step} piece={diff.piece} legacy_len={len(diff.legacy)} "
              f"target_len={len(diff.target)} first_diff_byte={first}")
        for line in unified_diff([snippet(diff.legacy, first)], [snippet(diff.target, first)],
                                 fromfile="legacy", tofile="target", lineterm=""):
            print(line)
    return 1


if __name__ == "__main__":
    sys.exit(main())
