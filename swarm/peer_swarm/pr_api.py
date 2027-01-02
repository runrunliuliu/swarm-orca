"""Shared pull-request provider error for Merge Train adapters (#747).

`status` carries the HTTP status when the provider answered; `None` is reserved
for transport, process, and response-shape failures so callers can distinguish
"the platform rejected this merge" from "we never got an answer".
"""


class PrApiError(Exception):
    """One failed PR API call; `status` is the HTTP code or None."""

    def __init__(self, status, detail, *, provider="pr"):
        super().__init__("%s api failed: %s" % (provider, detail or status))
        self.status = status
        self.detail = detail
