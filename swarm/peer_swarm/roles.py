"""Per-member role dispatch for plan v2 `members[].role` (peer-long-horizon §4.4, M4b).

`role` is a plan field, not a plugin: the only supported values are `builder` and `tester`
(`plan._MEMBER_ROLES`), and an absent role means `builder`. A tester slot gets the same base
`task.prompt` every member gets plus one deterministic addendum — the role discipline is part
of the dispatched prompt, so it is pinned by the plan hash like the rest of the prompt and a
restart re-derives it byte-identically. Builder members keep the base prompt untouched, which
keeps every pre-M4b plan's dispatch bytes unchanged.
"""

from . import plan as plan_module

# The tester discipline, appended verbatim after the base prompt. It names the Board verbs'
# controlled tags so the consumer-side contract in `board_protocol` is the same one the Worker
# was told about, and it draws the merge-queue boundary explicitly: a tester never posts
# `patch_summary` and never pushes a branch for merge — its `fail`/`suggestion` output reaches
# `main` only when a builder adopts it.
TESTER_PROMPT_BLOCK = """=== ROLE: tester ===
You are the tester slot of this Peer trial. Your job is adversarial coverage of the shared
`main` branch, not feature delivery:

- Business implementation code is READ-ONLY for you. Never edit it, never commit to it,
  and never push a branch for merge.
- Repeatedly `git fetch origin` and keep your tests based on the latest `origin/main`.
- Write boundary and regression tests — new test files or test-only changes — that probe
  edge cases, failure paths and recently merged behaviour.
- Report every reproduced failure to the Board as a `fail` post carrying `repro=<cmd>` and,
  when it pinpoints code, `anchor=`; a `fail` without `repro=` is demoted and helps nobody.
- You may also post `fact`, `observed` or `suggestion` when they carry `evidence=`.
- You must NOT post `patch_summary`: the integrator's merge queue is the builders' delivery
  channel, and tester output enters `main` only through a builder adopting your `fail` or
  `suggestion`. A tester `patch_summary` is off-contract and will not be merged.
- Retire each generation with a `retire` post as usual."""


def member_prompt(member, prompt):
    """The dispatch prompt for one plan member: base text plus its role addendum, if any.

    `member` is the plan's own member row (the one carrying `role`); an unknown or absent role
    is `builder` and returns the base prompt unchanged. The plan is the only role source — the
    controller never invents one from the assignment.
    """
    if plan_module.member_role(member) == "tester":
        return prompt + "\n\n" + TESTER_PROMPT_BLOCK
    return prompt
