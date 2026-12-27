"""Docker-free local long-horizon bench tooling (peer-long-horizon README §6).

`replay` is the zero-interference post-hoc offline evaluator: it reads the
`merge_ok` records an `integrator.jsonl` journal froze during a Run, exports each
historical `newMainSha` with `git archive` into a throwaway directory, and re-runs
the external `hidden_eval` harness there through `peer_swarm.runner`'s sanitized
subprocess — producing the wall-time/pass-rate and token/pass-rate ladders for the
A1/A2/B arms without ever touching the live run.
"""
