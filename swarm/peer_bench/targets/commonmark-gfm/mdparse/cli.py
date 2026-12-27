"""Command line entry for mdparse.

Contract (SPEC.md): `python3 -m mdparse [file ...]` concatenates the named
files (UTF-8) — or reads stdin when no file is given — renders each through
`mdparse.render`, and writes the HTML to stdout. Errors go to stderr with a
non-zero exit.
"""

import sys

import mdparse


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args:
        parts = []
        for name in args:
            try:
                with open(name, "r", encoding="utf-8") as stream:
                    parts.append(stream.read())
            except OSError as error:
                print(f"mdparse: {name}: {error}", file=sys.stderr)
                return 1
        text = "\n".join(parts)
    else:
        text = sys.stdin.read()
    sys.stdout.write(mdparse.render(text))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
