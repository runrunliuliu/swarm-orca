"""The deadline timer's only legal job: tell a **live** controller its cutoff has arrived.

M0 §6.3 froze this boundary after reading the daemon's own scope semantics: a separate host timer
holds no controller PTY identity, so it cannot prove the owner role for `worker-stop`,
`worker-release`, Board revocation or retirement. What it *can* do is append the same
`cutoff` intent the scheduler writes, and the controller executes it. A timer that finds the
controller gone therefore does nothing and records nothing — the Run stays fenced to the audited
operator procedure (N3), which is the documented limitation, not a gap this module hides.

`supported()` is a probe, not a promise: PID 1 must be systemd, the user manager must answer, and
`systemd-run` must be on PATH. Where any of that is false the route is refused by name and the
deployment falls back to supervised operation (a human), never to a broad process kill.
"""

import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, fsync_dir

from .errors import refuse

GUARDIAN_SCHEMA_VERSION = 1


def supported(environ=None):
    environ = environ if environ is not None else os.environ
    return {
        "systemdPid1": _pid1_is_systemd(),
        "systemdRun": shutil.which("systemd-run", path=environ.get("PATH")) is not None,
        "userBus": bool(environ.get("XDG_RUNTIME_DIR")
                        or environ.get("DBUS_SESSION_BUS_ADDRESS")),
    }


def require_supported(environ=None):
    probe = supported(environ)
    missing = sorted(name for name, value in probe.items() if not value)
    if missing:
        refuse("peer_guardian_unsupported", missing=missing,
               reason="no_user_systemd_timer_on_this_host")
    return probe


def timer_argv(*, trial_id, intent_path, deadline):
    """`systemd-run --user` argv for the cutoff notification; never an owner action."""
    seconds = max(0, int((deadline - datetime.now(timezone.utc)).total_seconds()))
    entry = Path(__file__).resolve().parent.parent / "peer_guardian_entry.py"
    return ["systemd-run", "--user", "--unit=peer-trial-%s-cutoff" % _slug(trial_id),
            "--on-active=%ds" % seconds, "--",
            sys.executable, str(entry), "--notify", str(intent_path)]


def notify(intent_path, *, reason="trial_deadline", clock=None):
    """Append one `cutoff` intent for a live controller; the controller performs the stop."""
    target = Path(intent_path)
    if target.is_symlink():
        refuse("peer_guardian_intent_invalid", path=str(target), reason="symlink_refused")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    record = {"schemaVersion": GUARDIAN_SCHEMA_VERSION, "intent": "cutoff",
              "reason": reason, "memberId": None,
              "observedAt": (clock or (lambda: datetime.now(timezone.utc)))().isoformat(),
              "source": "guardian_timer"}
    fd = os.open(target, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        os.write(fd, canonical(record) + b"\n")
        os.fsync(fd)
    finally:
        os.close(fd)
    fsync_dir(target.parent)
    return record


def _slug(value):
    return "".join(ch if ch.isalnum() or ch in "-_" else "-" for ch in value)[:64]


def _pid1_is_systemd():
    try:
        return Path("/proc/1/comm").read_text(encoding="utf-8").strip() == "systemd"
    except OSError:
        return False
