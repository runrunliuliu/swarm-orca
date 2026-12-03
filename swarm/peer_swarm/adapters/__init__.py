"""Benchmark adapters. Each adapter owns its edit surface, harness argv and scoring formula.

The registry is what turns a plan's declared `evaluator.adapter`/`version` into code. A declaration
this build cannot resolve is refused by name: silently running with another adapter would score a
candidate against a rule nobody approved.
"""

from ..errors import refuse
from .mls_bench import MlsBenchAdapter

ADAPTERS = {(MlsBenchAdapter.name, MlsBenchAdapter.version): MlsBenchAdapter}


def for_evaluator(declared, adapter_config):
    """Instantiate the adapter a plan declared, or raise `evaluator_adapter_unsupported`."""
    key = (declared.get("adapter"), declared.get("version"))
    adapter = ADAPTERS.get(key)
    if adapter is None:
        refuse("evaluator_adapter_unsupported", adapter=key[0], version=key[1],
               supported=sorted("%s@%d" % name for name in ADAPTERS))
    return adapter(adapter_config)
