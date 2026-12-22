"""Builders shared by the retrospective tests: synthetic transcripts, never a real host sample."""

import json
from datetime import datetime, timezone
from pathlib import Path

WORKTREE = "/scratch/workspaces/swarm-orca/issue-89"


def iso(seconds):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def write_jsonl(path, records):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")
    return path


def pi_session(*, session_id="pi-1", cwd=WORKTREE, with_usage=True, broken_link=False,
               tool_output="ok", user_text="issue #89", command="grep -rn foo ."):
    records = [{"type": "session", "version": 3, "id": session_id, "timestamp": iso(1000),
                "cwd": cwd}]
    records.append({"type": "message", "id": "u1", "parentId": None, "timestamp": iso(1001),
                    "message": {"role": "user", "content": [{"type": "text", "text": user_text}]}})
    call = {"type": "toolCall", "id": "call-1", "name": "bash",
            "arguments": {"command": command}}
    assistant = {"role": "assistant", "content": [call]}
    if with_usage:
        assistant["usage"] = {"input": 100, "output": 20, "cacheRead": 5, "cacheWrite": 0,
                              "reasoning": 3, "totalTokens": 125,
                              "cost": {"total": 0, "totalFromProvider": False}}
    records.append({"type": "message", "id": "a1", "parentId": "u1", "timestamp": iso(1060),
                    "message": assistant})
    records.append({"type": "message", "id": "t1", "parentId": "zz-broken" if broken_link else "a1",
                    "timestamp": iso(1061),
                    "message": {"role": "toolResult", "toolCallId": "call-1", "toolName": "bash",
                                "content": [{"type": "text", "text": tool_output}]}})
    return records


def rollout(*, agent="trae", session_id="S", cwd=WORKTREE, roots=None, thread_source="user",
            parent=None, turns=1, token_totals=(100, 300), tool_name="Bash",
            command="grep -rn foo .", duration_ms=200000, user_text=None,
            usage_style=None, declared_session_id=None):
    usage_style = usage_style or ("token_count" if agent == "codex-ark" else "token_usage_record")
    records = []
    payload = {"session_id": declared_session_id or session_id, "id": session_id, "cwd": cwd,
               "runtime_workspace_roots": roots if roots is not None else [WORKTREE],
               "originator": "traex-tui", "thread_source": thread_source}
    if parent:
        payload["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": parent}}}
    else:
        payload["source"] = "cli"
    records.append({"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
                    "payload": payload})
    ordinal = 1
    if user_text is not None:
        records.append({"timestamp": iso(1001), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "message", "role": "user",
                                    "content": [{"type": "input_text", "text": user_text}]}})
        ordinal += 1
    for turn in range(turns):
        start = 1000 + turn * 500
        records.append({"timestamp": iso(start), "ordinal": ordinal, "type": "event_msg",
                        "payload": {"type": "task_started", "turn_id": f"T{turn}",
                                    "started_at": start}})
        ordinal += 1
        records.append({"timestamp": iso(start + 10), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "function_call", "name": tool_name, "call_id": "c1",
                                    "arguments": json.dumps({"command": command})}})
        ordinal += 1
        records.append({"timestamp": iso(start + 11), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": "c1",
                                    "output": "Process exited with code 0"}})
        ordinal += 1
        for total in token_totals:
            if usage_style == "token_count":
                records.append({
                    "timestamp": iso(start + 12), "ordinal": ordinal, "type": "event_msg",
                    "payload": {"type": "token_count", "info": {
                        "total_token_usage": {"input_tokens": total // 2, "cached_input_tokens": 0,
                                              "output_tokens": total // 2, "total_tokens": total},
                        "last_token_usage": {"input_tokens": 10, "output_tokens": 5,
                                             "total_tokens": 15}}},
                })
                ordinal += 1
                continue
            records.append({
                "timestamp": iso(start + 12), "ordinal": ordinal, "type": "token_usage_record",
                "payload": {
                    "turn_id": f"T{turn}", "response_id": "r",
                    "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
                    "thread_token_usage": {"input_tokens": total // 2, "cached_input_tokens": 0,
                                           "output_tokens": total // 2, "total_tokens": total},
                    "per_model_token_usage": {"revision": 1, "entries": [
                        {"identity": {"model": "m"},
                         "usage": {"inputTokens": total // 2, "outputTokens": total // 2,
                                   "totalTokens": total}},
                    ]},
                },
            })
            ordinal += 1
        records.append({"timestamp": iso(start + duration_ms // 1000), "ordinal": ordinal,
                        "type": "event_msg",
                        "payload": {"type": "task_complete", "turn_id": f"T{turn}",
                                    "duration_ms": duration_ms, "time_to_first_token_ms": 1000,
                                    "completed_at": start + duration_ms // 1000}})
        ordinal += 1
    return records


def rollout_calls(calls, *, session_id="S", duration_ms=200000):
    """One turn whose tool calls are given as (name, command, exit_code[, output])."""
    records = [{"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
                "payload": {"session_id": session_id, "id": session_id, "cwd": WORKTREE,
                            "runtime_workspace_roots": [WORKTREE], "originator": "traex-tui",
                            "thread_source": "user", "source": "cli"}},
               {"timestamp": iso(1001), "ordinal": 1, "type": "event_msg",
                "payload": {"type": "task_started", "turn_id": "T", "started_at": 1001}}]
    ordinal = 2
    for position, call in enumerate(calls):
        name, command, code = call[:3]
        output = call[3] if len(call) > 3 else f"Process exited with code {code}"
        call_id = f"c{position}"
        records.append({"timestamp": iso(1002 + position), "ordinal": ordinal,
                        "type": "response_item",
                        "payload": {"type": "function_call", "name": name, "call_id": call_id,
                                    "arguments": json.dumps({"command": command})}})
        ordinal += 1
        records.append({"timestamp": iso(1002 + position), "ordinal": ordinal,
                        "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": call_id,
                                    "output": output}})
        ordinal += 1
    records.append({"timestamp": iso(1001 + duration_ms // 1000), "ordinal": ordinal,
                    "type": "event_msg",
                    "payload": {"type": "task_complete", "turn_id": "T", "duration_ms": duration_ms,
                                "completed_at": 1001 + duration_ms // 1000}})
    return records


def worker_preamble(*, task="task_1", dispatch="ctx_1"):
    """The launch text a dispatched Worker receives: ids only, the brief stays in its inbox."""
    return ("You are a newly launched Orca Worker. Your complete task is in your durable Dispatch "
            "inbox.\n"
            f"Expected Task: {task}; expected Dispatch: {dispatch}.\n"
            "Before doing any task work, use your shell tool to run this exact command:\n"
            "orca orchestration check --wait --timeout-ms 1000 --json\n")


def dispatch_body(*, task="task_1", detail="fix issue #89"):
    """The pasted dispatch body: the shape where the brief itself is the user text."""
    return ("You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n"
            f"Your task ID is: {task}\n\n=== TASK ===\n{detail}\n")


def dispatched_worker(*, task="task_1", dispatch="ctx_1", inbox="no messages",
                      user_text=None, session_id="W", calls=None):
    """One Worker turn: launch preamble in the user text, brief in the `orchestration check` output."""
    calls = calls if calls is not None else [
        ("Bash", "orca orchestration check --wait --timeout-ms 1000 --json", 0, inbox)]
    records = rollout_calls(calls, session_id=session_id)
    records.insert(1, {"timestamp": iso(1001), "ordinal": 1, "type": "response_item",
                       "payload": {"type": "message", "role": "user",
                                   "content": [{"type": "input_text",
                                                "text": user_text if user_text is not None
                                                else worker_preamble(task=task,
                                                                     dispatch=dispatch)}]}})
    return records


CODEBUDDY_BASE_MS = 1_760_000_000_000


def codebuddy_session(*, session_id="cb-1", cwd=WORKTREE, user_text="issue #89",
                      tools=(), assistant_text="done", usage=None,
                      turn_duration_ms=None, token_delta=None, extra=(),
                      start_ms=CODEBUDDY_BASE_MS):
    """Synthetic CodeBuddy JSONL: user message, paired call/result records, turn metrics.

    `tools` entries are dicts with `call_id`, `name`, `arguments`, `output`, `status`,
    `duration_ms`, and optionally `with_result=False` for an unpaired call.
    """
    records = [{
        "id": "u-1", "type": "message", "role": "user", "sessionId": session_id, "cwd": cwd,
        "timestamp": start_ms,
        "content": [{"type": "input_text", "text": user_text}],
    }]
    cursor = start_ms + 1000
    for position, tool in enumerate(tools):
        call_id = tool.get("call_id", f"c{position}")
        name = tool.get("name", "Bash")
        arguments = tool.get("arguments", {"command": "git status --porcelain"})
        records.append({
            "id": f"call-{position}-id", "type": "function_call", "sessionId": session_id,
            "cwd": cwd, "timestamp": cursor, "callId": call_id, "name": name,
            "arguments": arguments if isinstance(arguments, str) else json.dumps(arguments),
        })
        result_ms = cursor + 500
        if tool.get("with_result", True):
            output = tool.get("output", "ok")
            if isinstance(output, str):
                output_payload = {"type": "text", "text": output}
            else:
                output_payload = output
            result = {
                "id": f"result-{position}-id", "type": "function_call_result",
                "sessionId": session_id, "cwd": cwd, "timestamp": result_ms,
                "callId": call_id, "name": name,
                "status": tool.get("status", "completed"), "output": output_payload,
            }
            if "duration_ms" in tool:
                result["durationMs"] = tool["duration_ms"]
            records.append(result)
        cursor = result_ms + 1000
    assistant = {
        "id": "a-1", "type": "message", "role": "assistant", "sessionId": session_id, "cwd": cwd,
        "timestamp": cursor,
        "content": [{"type": "output_text", "text": assistant_text}],
    }
    if usage is not None:
        assistant["message"] = {"usage": usage}
    records.append(assistant)
    cursor += 500
    if turn_duration_ms is not None or token_delta is not None:
        metrics = {"id": "tm-1", "type": "turn-metrics", "sessionId": session_id,
                   "cwd": cwd, "timestamp": cursor}
        if turn_duration_ms is not None:
            metrics["durationMs"] = turn_duration_ms
        if token_delta is not None:
            metrics["tokenDelta"] = token_delta
        records.append(metrics)
    records.extend(extra)
    return records
