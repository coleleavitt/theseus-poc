"""Record a human reviewer's rejection as a rule for future parity fixes."""

import argparse

from shadow import ROOT


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rule", help="One actionable rule from the reviewer")
    args = parser.parse_args()
    rule = " ".join(args.rule.split())
    if not rule:
        parser.error("rule must contain text")
    with (ROOT / "CLAUDE.md").open("a", encoding="utf-8") as file:
        file.write(f"- {rule}\n")


if __name__ == "__main__":
    main()
