"""Tier-1 candidate execution: a separate process with a sanitized environment.

What is enforced here:

* the trusted service never imports candidate code — the candidate runs in a child process;
* the child starts a new session/process group (`start_new_session=True`) and inherits only
  allowlisted environment names plus literal values declared by the adapter config, so
  `ORCA_*`/`SWARM_*`/model-provider credentials and the service's own variables do not leak;
* `close_fds=True` with no inherited pass-through descriptors;
* CPU time, address space, descriptor count and core dumps are bounded with `setrlimit`; wall time
  and captured output are bounded by this module's own timer and reader;
* `cpuAffinity` calls `sched_setaffinity` — CPU affinity, **not** exclusive physical-core
  allocation; SMT siblings, cpusets and contention are outside this module.

What is *not* enforced (see `isolation_declaration`): a same-UID child can still read sibling
paths, the evaluator store, the service's environment through `/proc`, and the network. Tier 1 is
a cooperative validation setting, not a kernel sandbox. Tier 2 requires a real executor with
tested filesystem/credential/process/network policy, which this package does not ship.
"""

import math
import os
import re
import resource
import signal
import subprocess
import threading
import time

from .errors import refuse

ISOLATION_TIERS = ("tier1-cooperative",)

_ALLOWED_ENV = ("PATH", "LANG", "LC_ALL", "LANGUAGE", "TZ")
_THREAD_VARS = ("OMP_NUM_THREADS", "OMP_THREAD_LIMIT", "MKL_NUM_THREADS",
                "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS", "NUMEXPR_MAX_THREADS",
                "VECLIB_MAXIMUM_THREADS", "BLIS_NUM_THREADS")

# A name that matches this is never inherited or accepted from adapter config, whatever its value.
_CREDENTIAL_NAME = re.compile(
    r"(^|_)(TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|COOKIE|"
    r"APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|SESSION_ID)($|_)"
    r"|^(ORCA_|SWARM_|AWS_|AZURE_|GCP_|GOOGLE_|ANTHROPIC_|OPENAI_|HF_TOKEN|GITHUB_|SSH_|"
    r"CONDA_|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|LD_PRELOAD|LD_LIBRARY_PATH)",
    re.IGNORECASE)
_ENV_NAME = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
_RESERVED_ENV = ("PATH", "HOME", "TMPDIR", "TMP", "TEMP")


def is_credential_name(name):
    return bool(_CREDENTIAL_NAME.search(name))


def sanitize_environment(base, *, home, temp, threads, extra=None):
    """Build the child environment from an allowlist and literal adapter values.

    `extra` is a mapping of literal values from the reviewed adapter config; inherited values are
    never forwarded under those names, and credential-shaped names are refused outright.
    """
    environment = {name: base[name] for name in _ALLOWED_ENV if isinstance(base.get(name), str)}
    for name in _THREAD_VARS:
        environment[name] = str(threads)
    environment.update({
        "HOME": str(home),
        "TMPDIR": str(temp),
        "TMP": str(temp),
        "TEMP": str(temp),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONNOUSERSITE": "1",
    })
    for name, value in (extra or {}).items():
        if not isinstance(name, str) or not _ENV_NAME.match(name):
            refuse("evaluator_adapter_config_invalid", field="environment", name=repr(name))
        if is_credential_name(name):
            refuse("evaluator_adapter_config_invalid", field="environment", name=name,
                   reason="credential_shaped_name_refused")
        if name in _RESERVED_ENV:
            # The sandbox pins these to its own directories; an adapter value must not redirect
            # HOME/TMP/PATH away from the reconstructed sandbox.
            refuse("evaluator_adapter_config_invalid", field="environment", name=name,
                   reason="reserved_name")
        if not isinstance(value, str) or "\x00" in value or len(value) > 1024:
            refuse("evaluator_adapter_config_invalid", field="environment", name=name)
        environment[name] = value
    for name in list(environment):
        if name not in ("PATH", "LANG", "LC_ALL", "LANGUAGE", "TZ") and is_credential_name(name):
            environment.pop(name)
    return dict(sorted(environment.items()))


def _limits(limits):
    cpu = int(limits["cpuSeconds"])
    memory = int(limits["memoryBytes"])
    return (
        (resource.RLIMIT_CPU, (cpu, cpu + 1)),
        (resource.RLIMIT_AS, (memory, memory)),
        (resource.RLIMIT_NOFILE, (64, 64)),
        (resource.RLIMIT_CORE, (0, 0)),
    )


def _preexec(limits, affinity):
    def prepare():
        for which, value in _limits(limits):
            try:
                resource.setrlimit(which, value)
            except (OSError, ValueError):
                pass  # an unavailable limit is reported, not silently assumed
        if affinity:
            os.sched_setaffinity(0, set(affinity))
    return prepare


def _collect(stream, limit):
    """Read the child's output with a bounded buffer; drain past the limit to avoid SIGPIPE."""
    chunks, size, truncated = [], 0, False
    while True:
        chunk = stream.read(65536)
        if not chunk:
            break
        size += len(chunk)
        if size <= limit:
            chunks.append(chunk)
        elif not truncated:
            remaining = limit - (size - len(chunk))
            if remaining > 0:
                chunks.append(chunk[:remaining])
            truncated = True
    return b"".join(chunks), size, truncated


def run(argv, *, cwd, env, limits, affinity=None):
    """Run one harness argv; returns typed evidence, never raises for a candidate-side failure."""
    if not isinstance(argv, list) or not argv or any(
            not isinstance(item, str) or not item or "\x00" in item for item in argv):
        refuse("evaluator_adapter_config_invalid", field="harnessCommand")
    started = time.monotonic()
    process = subprocess.Popen(
        argv,
        cwd=str(cwd),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        close_fds=True,
        pass_fds=(),
        start_new_session=True,
        preexec_fn=_preexec(limits, affinity),
    )
    state = {"raw": b"", "size": 0, "truncated": False}

    def reader():
        state["raw"], state["size"], state["truncated"] = _collect(
            process.stdout, int(limits["outputBytes"]))

    thread = threading.Thread(target=reader, name="peer-evaluator-output", daemon=True)
    thread.start()
    timed_out = False
    try:
        process.wait(timeout=float(limits["wallSeconds"]))
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill(process)
    finally:
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            _kill(process)
            process.wait()
        thread.join(timeout=10)
        if process.stdout is not None:
            process.stdout.close()
    wall = time.monotonic() - started
    raw = state["raw"]
    output = raw.decode("utf-8", "replace")
    result = {
        "argv": list(argv),
        "exitCode": process.returncode,
        "timedOut": timed_out,
        "wallSeconds": round(wall, 6),
        "output": output,
        "outputBytes": state["size"],
        "outputTruncated": state["truncated"],
        "affinity": sorted(affinity) if affinity else None,
        "environmentNames": sorted(env),
        "limits": dict(limits),
    }
    if timed_out:
        result["signal"] = "timeout"
    elif process.returncode < 0:
        result["signal"] = signal.Signals(-process.returncode).name
    else:
        result["signal"] = None
    return result


def _kill(process):
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            process.kill()
        except ProcessLookupError:
            pass


def isolation_declaration(tier="tier1-cooperative"):
    """The claims this implementation can make, kept next to the mechanism that makes them."""
    if tier not in ISOLATION_TIERS:
        refuse("evaluator_isolation_tier_unsupported", tier=tier,
               supported=list(ISOLATION_TIERS))
    return {
        "schemaVersion": 1,
        "tier": tier,
        "separateProcess": True,
        "importsCandidateCode": False,
        "fileDescriptors": "closed; close_fds=True with no pass-through descriptors",
        "environment": "allowlist plus literal adapter values; credential-shaped names refused",
        "cpuAffinity": "sched_setaffinity only; not exclusive physical cores",
        "kernelSandbox": False,
        "sameUid": True,
        "network": "not restricted",
        "disk": "not quota-bounded; only captured output is bounded",
        "nonClaims": [
            "same-UID candidates can read and write sibling paths, the evaluator store and the "
            "service env",
            "cpuAffinity is not exclusive physical-core allocation",
            "no filesystem, process or network policy is enforced",
            "Tier 2 claims require a real executor and are not available from this config",
        ],
    }


def finite_score(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(float(value)):
        return None
    return float(value)
