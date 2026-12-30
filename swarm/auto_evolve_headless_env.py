"""Subprocess environment sanitizer for headless auto-evolve agent calls (#714).

Headless judge, reviewer, and watchdog invocations spawn read-only ``agy`` or
``codex`` child processes via ``subprocess.run``. When the parent command runs
inside an Orca-managed terminal (such as an Orca Automation with
``reuseSession: false`` or an interactive Orca pane), inheriting ``ORCA_*``
hook and pane identity variables causes the child CLI's Orca hooks (e.g.
``PreInvocation``, ``PostInvocation``, ``Stop``) to report status against the
parent terminal. A child ``Stop`` hook can prematurely mark the outer agent
idle, hijack automation output snapshots, or terminate the parent terminal
mid-run.

This helper produces a shallow copy of the environment with all ``ORCA_*``
variables removed so the child runs detached from Orca's hook/session binding
while leaving the parent process's ``os.environ`` untouched.
"""

import os

ORCA_ENV_PREFIX = 'ORCA_'


def scrub_orca_hook_env(base=None):
    """Return a copy of ``base`` (default ``os.environ``) without ``ORCA_*`` keys.

    Does not mutate ``base`` or ``os.environ``.
    """
    source = os.environ if base is None else base
    return {
        key: value
        for key, value in source.items()
        if not (isinstance(key, str) and key.upper().startswith(ORCA_ENV_PREFIX))
    }
