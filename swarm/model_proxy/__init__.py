"""Central Model Proxy service package (multi-host-scaling §3.4, issue #664 / C3a).

Stateless proxy: every mutable fact (metering rows, proxy tokens, pooled RPM/TPM
admission samples, cooldowns, per-trial budget) lives in the shared store, so several
proxy instances over one store enforce the same limits. The wire carries only logical
identifiers (`trialId`/`nodeId`/`slotId`/`generation`/`model`), per §4.2.
"""
