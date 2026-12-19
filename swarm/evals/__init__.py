"""M0 counterfactual evaluation suite: read-only question bank + stdlib grader.

This package holds the *ruler* for the governed symbolic world model work
(`docs/design/symbolic-world-model.md` §7/§8 M0): a fixed set of read-only
counterfactual questions about this repository's real contracts, a
deterministic machine grader, and the metrics-record format a measurement run
must emit. It never calls a model; a separately authorized run feeds agent
answers in through `--results`.

Layout contract (source checkout): this file lives at `swarm/evals/`, so the
repository root — the directory that contains `swarm/` — is `parents[2]`.
Evidence-pin paths inside the question bank are repository-relative
(`swarm/...`, `orca/...`). In the published artifact the same files sit under
`code/evals/` and the pins resolve against the artifact root only if the
caller passes `--repo-dir` accordingly; the bank itself is authored against
the source checkout.
"""
