"""Did the launch's brief reach the agent session? (issue #88)

A created workspace, a created terminal and `createdWithAgent` prove that a process
was started. They do not prove the agent received the brief. Issue #88 is that gap:
the configured launch command was a shell wrapper whose prompt pass-through lived
on one branch only, the branch actually used passed `--yolo` and dropped the brief,
the TUI came up with an empty input box, and nothing in the receipt could say so.

This module turns a bounded, read-only observation of the launched terminal into one
of two verdicts. It never claims a delivery it did not observe, and it never reports
"the command did not work" as "the task did not arrive": those are different facts,
and the wrapper's own shell-compatibility noise is a third.

The facts it reads are `terminal.agentStatus` rows: `isRunningAgent` says whether the
pane's foreground process is the agent at all, and `status` (`working`, `permission`,
`idle`, unknown) is the agent's own hook report. No pane content, no exit code and no
identifier is used as evidence that a turn started.

This module is a judgement, not a launcher: it sends nothing, resends nothing and
authorizes nothing. The caller keeps the intent and the native receipt either way.
"""

import re
import sys
import time

# A caller may forget `python3 -B`; a runtime run must never write bytecode into the skill
# artifact it is shipped in (issue #201).
sys.dont_write_bytecode = True

STARTED = 'development_started'
UNCONFIRMED = 'launch_unconfirmed'

REASON_TURN_OBSERVED = 'turn-observed'
REASON_NO_TURN = 'no-turn-observed'
REASON_AGENT_NOT_RUNNING = 'agent-not-running'
REASON_STATUS_UNAVAILABLE = 'status-unavailable'

# A turn is in progress: `working`, or `permission` (blocked on a human). `permission`
# proves a turn started, not that the turn is about this brief — a startup approval
# prompt can report it too (launch-command-contract §5).
TURN_STATES = frozenset({'working', 'permission'})
KNOWN_STATES = TURN_STATES | {'idle'}

# What a wrapper emits before the agent's TUI when bash-only constructs run under
# /bin/sh (dash) or a zsh login shell. Bash `shopt` and `${!var}` are the two shapes
# issue #88 saw; the pattern is deliberately narrow so an agent's own output is not
# reclassified.
SHELL_COMPATIBILITY_NOISE = (
    re.compile(r'\bshopt: (?:command )?not found\b'),
    re.compile(r'\bshopt not found\b'),
    re.compile(r'\bcommand not found: shopt\b'),
    re.compile(r'\bbad substitution\b'),
)
OUTPUT_SHELL_NOISE = 'shell-compatibility'
OUTPUT_UNCLASSIFIED = 'none'

# Hard guard against a pathological timeout/poll pair; the window is the real bound. With
# the default 120 s / 2 s the cap is never reached, and a receipt whose `statusReads` equals
# it ended on this cap rather than on the deadline.
MAX_STATUS_READS = 10_000


def classify_launch_output(text):
    """`shell-compatibility` when the pane shows the wrapper's own shell failure.

    This is a classification of what the reader is looking at, not a launch verdict:
    the agent may still be perfectly alive behind it. Reporting it as the delivery
    failure would repeat the misread issue #88 describes.
    """
    if not isinstance(text, str):
        return OUTPUT_UNCLASSIFIED
    folded = text.casefold()
    return (
        OUTPUT_SHELL_NOISE
        if any(pattern.search(folded) for pattern in SHELL_COMPATIBILITY_NOISE)
        else OUTPUT_UNCLASSIFIED
    )


def normalize_status(observed):
    """Shape one `terminal.agentStatus` row, or refuse it.

    A malformed read fails like an unreadable one: it is not evidence of a turn.
    """
    if not isinstance(observed, dict):
        raise ValueError('agent_status_not_an_object')
    running = observed.get('isRunningAgent')
    if running is not None and type(running) is not bool:
        raise ValueError('agent_status_running_not_boolean')
    status = observed.get('status')
    if status is not None and status not in KNOWN_STATES:
        raise ValueError('agent_status_unknown_state')
    return {'isRunningAgent': running, 'status': status}


def _evidence(*, handle, reads, running_seen, last_status, last_error, output):
    return {
        'agentHandle': handle,
        'agentHandlePresent': bool(handle),
        'statusReads': reads,
        'agentRunningObserved': running_seen,
        'lastAgentStatus': last_status,
        'lastReadError': last_error,
        'launchOutputClass': classify_launch_output(output),
    }


def confirm(
    *,
    read_status,
    timeout,
    poll,
    agent_handle=None,
    launch_output=None,
    clock=time.monotonic,
    sleep=time.sleep,
):
    """Observe the launched session until a turn starts, or the window closes.

    `read_status` returns one `terminal.agentStatus` shape; it may raise (a refused or
    lost read is unknown evidence, never a turn). `launch_output` is the pane text read
    after a negative verdict, used only to separate shell noise from a real failure.

    The returned receipt always carries the verdict, a reason and its evidence. It is
    never a promise that a later read would have said something else.
    """
    if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or timeout <= 0:
        raise ValueError('delivery_timeout_must_be_positive')
    if not isinstance(poll, (int, float)) or isinstance(poll, bool) or poll <= 0:
        raise ValueError('delivery_poll_must_be_positive')
    if timeout > 3600 or poll > 300:
        raise ValueError('delivery_observation_out_of_bounds')

    deadline = clock() + timeout
    reads = 0
    running_seen = False
    running_flag_known = False
    status_seen = False
    success_read_seen = False
    last_status = None
    last_error = None
    while reads < MAX_STATUS_READS:
        reads += 1
        try:
            status = normalize_status(read_status())
        except (OSError, ValueError) as error:
            # A malformed row is a ValueError too; both mean "this read proved nothing".
            last_error = getattr(error, 'code', None) or str(error) or type(error).__name__
        else:
            success_read_seen = True
            last_error = None
            last_status = status['status']
            running_flag_known = running_flag_known or status['isRunningAgent'] is not None
            running_seen = running_seen or status['isRunningAgent'] is True
            status_seen = status_seen or status['status'] is not None
            if status['status'] in TURN_STATES:
                return {
                    'verdict': STARTED,
                    'reason': REASON_TURN_OBSERVED,
                    'evidence': _evidence(
                        handle=agent_handle,
                        reads=reads,
                        running_seen=running_seen,
                        last_status=last_status,
                        last_error=None,
                        output=None,
                    ),
                }
        remaining = deadline - clock()
        if remaining <= 0:
            break
        sleep(min(poll, remaining))

    if not success_read_seen:
        reason = REASON_STATUS_UNAVAILABLE
    elif running_seen and status_seen:
        reason = REASON_NO_TURN
    elif running_seen:
        # The agent runs but never published a state at all: an agent without turn hooks,
        # or a host whose read cannot say more. "No turn" is not distinguishable from "no
        # status surface", so claiming the brief did not arrive would over-read the read.
        reason = REASON_STATUS_UNAVAILABLE
    elif running_flag_known:
        # A host that answers the question and says "not an agent" is a command failure.
        reason = REASON_AGENT_NOT_RUNNING
    else:
        # A host that never answered the question did not prove the command failed either.
        reason = REASON_STATUS_UNAVAILABLE
    return {
        'verdict': UNCONFIRMED,
        'reason': reason,
        'evidence': _evidence(
            handle=agent_handle,
            reads=reads,
            running_seen=running_seen,
            last_status=last_status,
            last_error=last_error,
            output=launch_output,
        ),
    }


def describe(receipt):
    """One readable sentence, with the failure classes kept apart.

    "The launch command did not work", "the agent started but the task never arrived"
    and "this host/agent publishes no turn status" are different statements; a single
    notice that says "error" for all three is how the wrapper's shell noise became the
    user's explanation for a lost brief (issue #88).
    """
    verdict = receipt.get('verdict')
    reason = receipt.get('reason')
    evidence = receipt.get('evidence') or {}
    if verdict == STARTED:
        return (
            'A turn started after the launch. That is the strongest delivery evidence this host '
            'exposes; the turn content itself is not observed.'
        )
    if reason == REASON_NO_TURN:
        sentence = (
            'The agent is running but no turn started inside the observation window: either the '
            'task never reached the session (for example a launch wrapper that does not forward '
            'the brief), or the agent is still starting. Nothing was resent.'
        )
    elif reason == REASON_AGENT_NOT_RUNNING:
        sentence = (
            'The launch command left no agent running in the promoted terminal, so no task could '
            'reach a session. This is a launch-command failure, not a delivery that would have '
            'worked on a later try.'
        )
    elif reason == REASON_STATUS_UNAVAILABLE:
        sentence = (
            'The session published no turn status (an agent without status hooks, or a host '
            'without a terminal agent-status read), so delivery cannot be proven.'
        )
    else:
        sentence = 'Delivery could not be confirmed.'
    if evidence.get('launchOutputClass') == OUTPUT_SHELL_NOISE:
        # Stated beside the verdict, never instead of it: the wrapper's shell failure and the
        # missing brief are two different facts, and issue #88 is what conflating them cost.
        sentence += (
            ' The pane also shows shell-compatibility noise from the launch command (bash-only '
            'constructs run under sh or zsh); that is a launch-command defect, not the delivery '
            'failure.'
        )
    return sentence
