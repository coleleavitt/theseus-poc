"""Prepare one local parity-fix branch and pause for human review."""

import argparse
from pathlib import Path
import re
import subprocess
import sys

from shadow import ROOT, locked_index, read_case, replay, sample_path


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, text=True,
                          stdout=subprocess.PIPE).stdout


def select(build_id):
    with locked_index() as index:
        build = build_id or index["active_build_id"]
        eligible = [
            (cluster["hits"][build], shape)
            for shape, cluster in index["clusters"].items()
            if cluster["status"] == "unresolved" and cluster["hits"].get(build)
        ]
    return max(eligible)[1] if eligible else None


def relative_sample(shape):
    return sample_path(shape).relative_to(ROOT)


def run(*args, timeout=120):
    subprocess.run(args, cwd=ROOT, check=True, timeout=timeout)


def scope_gate(base, branch, fixture):
    if git("rev-parse", "HEAD").strip() != base or git("branch", "--show-current").strip() != branch:
        raise ValueError("Agent changed the branch or commit")
    git("diff", "--quiet", base, "--", "legacy/")
    status = git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")
    for entry in status.split("\0"):
        if entry:
            path = entry[3:]
            if path != fixture and path != "Cargo.lock" and not path.startswith("target/"):
                raise ValueError(f"Unexpected agent change: {path}")
            if (ROOT / path).is_symlink():
                raise ValueError(f"Unexpected symlink: {path}")
    if not (ROOT / fixture).is_file():
        raise ValueError(f"Missing regression fixture: {fixture}")
    if not git("diff", "--name-only", base, "--", "target/").strip():
        raise ValueError("The repair must modify tracked target code")


def launch(shape, fixture):
    sample = relative_sample(shape)
    prompt = (
        f"Repair parity cluster {shape}. The exact captured case is {sample}. "
        f"Run the verifier on it first and fix the reported root cause. "
        f"Save a minimized synthetic regression fixture at {fixture}. "
        "Run each verifier or Cargo command separately from the repository root."
    )
    run(
        "claude", "-p", prompt, "--restricted", "--strict-mcp-config",
        "--no-session-persistence", "--permission-mode", "dontAsk",
        "--append-system-prompt-file", str(ROOT / "CLAUDE.md"),
        "--tools", "Read,Edit,Write,Bash",
        "--allowedTools",
        f"Read,Edit(/target/**),Edit(/{fixture}),Edit(/Cargo.lock),"
        f"Bash(python3 harness/local_check.py {sample}),"
        f"Bash(python3 harness/local_check.py {fixture}),Bash(cargo build),Bash(cargo test)",
        timeout=420,
    )


def commit_candidate(shape, base, branch, fixture):
    scope_gate(base, branch, fixture)
    run("cargo", "build", "--locked")
    for case in (relative_sample(shape), Path(fixture)):
        run("python3", "harness/local_check.py", str(case))
    run("cargo", "test", "--locked")
    scope_gate(base, branch, fixture)
    git("add", "-A", "--", "target/", "Cargo.lock", fixture)
    git("commit", "-m", f"fix: restore parity for {shape}")
    with locked_index() as index:
        index["clusters"][shape].update(status="pending_review", branch=branch,
                                       commit=git("rev-parse", "HEAD").strip())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-id", help="Defaults to the last build recorded by shadow.py")
    args = parser.parse_args()
    try:
        shape = select(args.build_id)
        if shape is None:
            print("No unresolved clusters for this build.")
            return 0
        if not re.fullmatch(r"[0-9a-f]{12}", shape):
            raise ValueError("Invalid shape hash in index")
        if git("status", "--porcelain").strip():
            raise ValueError("Triage requires a clean working tree")
        base = git("rev-parse", "HEAD").strip()
        branch = f"theseus/fix-{shape}"
        fixture = f"tests/parity_cases/{shape}.json"
        sample = read_case(sample_path(shape))
        run("cargo", "build", "--locked")
        if not any(diff.metadata()["shape_hash"] == shape for diff in replay(sample)):
            raise ValueError(f"Cluster {shape} does not reproduce on this checkout")
        git("switch", "-c", branch)
        print(f"Selected {shape} on {branch}", flush=True)
        launch(shape, fixture)
        commit_candidate(shape, base, branch, fixture)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Triage failed: {error}", file=sys.stderr)
        return 1
    print(f"Committed {branch}. Pending human PR review.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
