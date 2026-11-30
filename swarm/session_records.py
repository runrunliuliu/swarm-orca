"""Primitives shared by every transcript adapter: safe reads, digests, timestamps, tool verdicts.

These are the pieces where a mistake is silent - a followed symlink, a millisecond epoch read as
seconds, `Exit code 1` missed because the pattern was lowercase - so they live in one small module
with their own tests instead of inside a 1200-line extractor.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from datetime import datetime, timezone


def _read_lines(path):
    """Read a regular file line by line with O_NOFOLLOW|O_NONBLOCK; refuse anything else."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular file")
        data = source.read()
    return data.splitlines()


def file_sha256(path):
    digest = hashlib.sha256()
    for line in _read_lines(path):
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


def prefix_sha256(path, line_count):
    digest = hashlib.sha256()
    for index, line in enumerate(_read_lines(path), 1):
        if index > line_count:
            break
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()

def _iso(value):
    """Normalise a timestamp, or None. Epoch values may be seconds or milliseconds; a bad value is
    None (the caller reports a gap) rather than an exception that would drop the whole session."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value != value or value <= 0:  # NaN or non-positive
            return None
        seconds = value / 1000.0 if value >= 1e11 else float(value)
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return None
    text = str(value).strip()
    if not text:
        return None
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        return datetime.fromisoformat(candidate).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def _seconds(later, earlier):
    if not later or not earlier:
        return None
    try:
        left = datetime.fromisoformat(later.replace("Z", "+00:00"))
        right = datetime.fromisoformat(earlier.replace("Z", "+00:00"))
    except ValueError:
        return None
    return round((left - right).total_seconds(), 3)

def _as_dict(value):
    return value if isinstance(value, dict) else {}


def _json_arg(value):
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return value if isinstance(value, dict) else {}

def _exit_code(text):
    """Process exit code out of a tool output, or None when the output does not state one."""
    if not isinstance(text, str):
        return None
    match = re.search(r'(?i)(?:process exited with code|exited with code|exit\s*code\s*:?|exit=|"exit_code"\s*:)\s*(-?\d+)', text)
    if match:
        return int(match.group(1))
    return None


def _user_text(text):
    return text if isinstance(text, str) else ""

def _content_parts(content):
    if isinstance(content, list):
        return [part for part in content if isinstance(part, dict)]
    return []


def _content_texts(content):
    if isinstance(content, str):
        return [content]
    return [part.get("text", "") for part in _content_parts(content) if isinstance(part.get("text"), str)]


def _bytes(path):
    try:
        return os.stat(path, follow_symlinks=False).st_size
    except OSError:
        return None


def _sorted_counts(counts):
    return {key: counts[key] for key in sorted(counts)}
