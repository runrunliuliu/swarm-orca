"""One typed refusal type for the evaluator protocol.

Every refusal carries a stable code (documented in `swarm/docs/peer-swarm/evaluator.md`) and
structured details that are safe to return to a Worker: paths are candidate-relative, never host
paths, and no result of another group is included.
"""


class Refusal(ValueError):
    """A protocol refusal: `code` is the contract, `details` is evidence, never a stack trace."""

    def __init__(self, code, **details):
        super().__init__(code)
        self.code = code
        self.details = dict(details)

    def as_dict(self):
        return {"ok": False, "error": self.code, "details": dict(self.details)}


def refuse(code, **details):
    raise Refusal(code, **details)
