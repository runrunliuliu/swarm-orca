"""Full-scope token metering: parse Anthropic / OpenAI JSON and SSE responses.

The center Proxy meters where the bytes actually are — the upstream response — so the
number never depends on a CLI's log format or a backend that reports `tokens=None`.
Three shapes are covered, each non-streaming (JSON) and streaming (SSE):

* **Anthropic Messages** — `usage.input_tokens/output_tokens/cache_creation_input_tokens/
  cache_read_input_tokens`; streaming sends `message_start` (input + cache + the message
  id) then `message_delta` (cumulative `output_tokens`) and `message_stop`.
* **OpenAI Chat Completions** — `usage.prompt_tokens/completion_tokens/total_tokens`
  (+ `prompt_tokens_details.cached_tokens`); a final streaming chunk carries `usage`, then
  `data: [DONE]`.
* **OpenAI Responses** — `usage.input_tokens/output_tokens/total_tokens`
  (+ `input_tokens_details.cached_tokens`); streaming emits `response.completed`, and a
  cut stream may emit `response.incomplete`/`response.failed` carrying partial usage.

Rules enforced here rather than documented:

* **Dedupe by `usageId`.** The id is the upstream body id (Anthropic `msg_…`, OpenAI
  `resp_…`/`chatcmpl-…`); the store namespaces it per trial and collapses a partial stream
  into its final observation.
* **Unknown is not zero.** A failed/interrupted stream that never reported a counter yields
  `None`, never `0`; the aggregate skips it.
* **OpenAI cache is a subset.** For OpenAI, cached tokens are *inside* the input count, so a
  missing `total_tokens` is `input + output` (cached is NOT added). Anthropic reports cache
  read/write as separate billable inputs, so they *are* added.
* **Streaming is forwarded live and redacted on byte boundaries** (`StreamRedactor`): a real
  key split across two socket reads is still caught, and no UTF-8 sequence is corrupted.
"""

import json

PROVIDERS = ("anthropic", "openai_chat", "openai_responses")


def _int(value):
    return value if type(value) is int and value >= 0 else None


def _sum(*values):
    present = [value for value in values if value is not None]
    return sum(present) if present else None


def _field(mapping, key):
    return _int(mapping.get(key)) if isinstance(mapping, dict) else None


def _total_for(provider, input_tokens, output_tokens, cache_read, cache_write,
               explicit):
    if explicit is not None:
        return explicit
    if provider == "anthropic":
        return _sum(input_tokens, output_tokens, cache_read, cache_write)
    # OpenAI: cached tokens are a subset of input; count input + output only.
    return _sum(input_tokens, output_tokens)


def _record(*, usage_id, provider, model, input_tokens=None, output_tokens=None,
            cache_read=None, cache_write=None, explicit_total=None, complete=False,
            success=True):
    return {
        "usageId": usage_id,
        "provider": provider,
        "model": model if isinstance(model, str) and model else None,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read,
        "cacheWriteTokens": cache_write,
        "totalTokens": _total_for(provider, input_tokens, output_tokens, cache_read,
                                  cache_write, explicit_total),
        "complete": bool(complete),
        "success": bool(success),
    }


def _fallback_id(request_id):
    seed = request_id if isinstance(request_id, str) and request_id else "unknown"
    return "req:" + seed


def _anthropic_usage(usage):
    return {"input_tokens": _field(usage, "input_tokens"),
            "output_tokens": _field(usage, "output_tokens"),
            "cache_read": _field(usage, "cache_read_input_tokens"),
            "cache_write": _field(usage, "cache_creation_input_tokens"),
            "total": None}


def _openai_chat_usage(usage):
    details = usage.get("prompt_tokens_details") if isinstance(usage, dict) else None
    return {"input_tokens": _field(usage, "prompt_tokens"),
            "output_tokens": _field(usage, "completion_tokens"),
            "cache_read": _field(details, "cached_tokens"),
            "cache_write": None,
            "total": _field(usage, "total_tokens")}


def _openai_responses_usage(usage):
    details = usage.get("input_tokens_details") if isinstance(usage, dict) else None
    return {"input_tokens": _field(usage, "input_tokens"),
            "output_tokens": _field(usage, "output_tokens"),
            "cache_read": _field(details, "cached_tokens"),
            "cache_write": None,
            "total": _field(usage, "total_tokens")}


_USAGE_BUILDERS = {
    "anthropic": _anthropic_usage,
    "openai_chat": _openai_chat_usage,
    "openai_responses": _openai_responses_usage,
}


def parse_json(provider, payload, *, request_id, success=True):
    """One non-streaming upstream body -> one metered record (unknown tokens stay `None`)."""
    if provider not in _USAGE_BUILDERS or not isinstance(payload, dict):
        return _record(usage_id=_fallback_id(request_id), provider=provider,
                       model=None, complete=True, success=bool(success))
    usage = payload.get("usage")
    fields = _USAGE_BUILDERS[provider](usage if isinstance(usage, dict) else None)
    usage_id = payload.get("id")
    if not isinstance(usage_id, str) or not usage_id:
        usage_id = _fallback_id(request_id)
    return _record(usage_id=usage_id, provider=provider, model=payload.get("model"),
                   input_tokens=fields["input_tokens"],
                   output_tokens=fields["output_tokens"],
                   cache_read=fields["cache_read"], cache_write=fields["cache_write"],
                   explicit_total=fields["total"], complete=True,
                   success=bool(success))


class SseMeter:
    """Incremental SSE meter: `feed(bytes)` as chunks arrive, `record()` at any point.

    It keeps only the latest counters, never the whole stream, so the Proxy forwards bytes
    as they land and can persist an interim row (same `usageId`, upserted to the fullest) the
    moment a counter appears — which is what lets the budget breaker react mid-stream.
    CRLF and LF frame separators are both accepted.
    """

    def __init__(self, provider, *, request_id):
        self.provider = provider
        self.request_id = request_id
        self._buffer = ""
        self._usage_id = None
        self._model = None
        self._input = None
        self._output = None
        self._cache_read = None
        self._cache_write = None
        self._explicit_total = None
        self._complete = False
        self._failed = False

    def feed(self, chunk):
        if not chunk:
            return
        self._buffer += chunk.decode("utf-8", "replace").replace("\r\n", "\n") \
            .replace("\r", "\n")
        while "\n\n" in self._buffer:
            frame, self._buffer = self._buffer.split("\n\n", 1)
            self._consume_frame(frame)

    def _consume_frame(self, frame):
        event = None
        data_lines = []
        for line in frame.splitlines():
            if line.startswith("event:"):
                event = line[len("event:"):].strip()
            elif line.startswith("data:"):
                data_lines.append(line[len("data:"):].lstrip())
        if not data_lines:
            return
        raw = "\n".join(data_lines).strip()
        if raw == "[DONE]":
            self._complete = True
            return
        try:
            document = json.loads(raw)
        except ValueError:
            return
        if isinstance(document, dict):
            self._absorb(document, document.get("type") or event)

    def _absorb(self, document, kind):
        if self.provider == "anthropic":
            self._absorb_anthropic(document, kind)
        elif self.provider == "openai_chat":
            self._absorb_chat(document)
        elif self.provider == "openai_responses":
            self._absorb_responses(document, kind)

    def _absorb_anthropic(self, document, kind):
        message = document.get("message") if isinstance(document.get("message"),
                                                          dict) else {}
        usage = document.get("usage") if isinstance(document.get("usage"),
                                                     dict) else None
        if kind == "message_start":
            if message.get("id"):
                self._usage_id = message["id"]
            self._model = message.get("model") or self._model
            self._merge(_anthropic_usage(message.get("usage") or usage or {}))
        elif kind == "message_delta":
            self._merge(_anthropic_usage(usage or {}))
        elif kind == "message_stop":
            self._complete = True
        elif kind == "error":
            self._failed = True

    def _absorb_chat(self, document):
        chunk_id = document.get("id")
        if isinstance(chunk_id, str) and chunk_id:
            self._usage_id = chunk_id
        self._model = document.get("model") or self._model
        usage = document.get("usage")
        if isinstance(usage, dict):
            self._merge(_openai_chat_usage(usage))

    def _absorb_responses(self, document, kind):
        response = document.get("response") if isinstance(document.get("response"),
                                                           dict) else {}
        if isinstance(response.get("id"), str) and response["id"]:
            self._usage_id = response["id"]
        self._model = response.get("model") or self._model
        usage = response.get("usage") if isinstance(response.get("usage"), dict) \
            else document.get("usage")
        if kind == "response.completed":
            if isinstance(usage, dict):
                self._merge(_openai_responses_usage(usage))
            self._complete = True
        elif kind == "response.incomplete":
            if isinstance(usage, dict):
                self._merge(_openai_responses_usage(usage))
        elif kind in ("response.failed", "error"):
            if isinstance(usage, dict):
                self._merge(_openai_responses_usage(usage))
            self._failed = True

    def _merge(self, fields):
        def pick(current, incoming):
            if incoming is None:
                return current
            if current is None:
                return incoming
            return max(current, incoming)

        self._input = pick(self._input, fields["input_tokens"])
        self._output = pick(self._output, fields["output_tokens"])
        self._cache_read = pick(self._cache_read, fields["cache_read"])
        self._cache_write = pick(self._cache_write, fields["cache_write"])
        self._explicit_total = pick(self._explicit_total, fields["total"])

    def fail(self):
        self._failed = True

    def observed_total(self):
        """The total as observed so far (for interim persistence / breaker timeliness)."""
        return _total_for(self.provider, self._input, self._output, self._cache_read,
                          self._cache_write, self._explicit_total)

    def record(self, *, success=True):
        """The metered record. `complete` is True only when a terminal event was seen."""
        return _record(
            usage_id=self._usage_id or _fallback_id(self.request_id),
            provider=self.provider, model=self._model,
            input_tokens=self._input, output_tokens=self._output,
            cache_read=self._cache_read, cache_write=self._cache_write,
            explicit_total=self._explicit_total, complete=self._complete,
            success=bool(success) and not self._failed)


class StreamRedactor:
    """Boundary-safe secret redaction for a live byte stream.

    It never emits a byte that could still grow into a secret: before releasing a prefix it
    holds back the longest tail that is a *proper prefix* of any secret. A key split across
    two socket reads is therefore still seen whole and replaced once its remainder arrives,
    and replacement is on raw bytes (never decoding), so a multi-byte UTF-8 sequence crossing
    a chunk boundary is not corrupted. `flush()` emits the held tail at stream end.
    """

    def __init__(self, secrets):
        self._secrets = [str(secret).encode("utf-8") for secret in secrets if secret]
        self._buffer = b""

    def _replace(self, data):
        for secret in self._secrets:
            data = data.replace(secret, b"[redacted]")
        return data

    def _retain(self):
        """Longest tail of `_buffer` that is a proper prefix of some secret."""
        keep = 0
        for secret in self._secrets:
            longest = min(len(secret) - 1, len(self._buffer))
            for length in range(longest, 0, -1):
                if self._buffer.endswith(secret[:length]):
                    keep = max(keep, length)
                    break
        return keep

    def feed(self, chunk):
        # Redact every complete occurrence in the whole buffer *before* deciding how much is
        # safe to release. This is what makes a self-overlapping secret (e.g. "abcab") safe:
        # once the full key is present it is replaced here, so a trailing suffix that merely
        # looks like a prefix can no longer leak the key's head.
        self._buffer = self._replace(self._buffer + chunk)
        emit_length = len(self._buffer) - self._retain()
        emit = self._buffer[:emit_length]
        self._buffer = self._buffer[emit_length:]
        return emit

    def flush(self):
        emit, self._buffer = self._replace(self._buffer), b""
        return emit


def redact(payload, secrets):
    """Replace real upstream keys in a complete body (bytes stay bytes, no re-encoding)."""
    if isinstance(payload, (bytes, bytearray)):
        data = bytes(payload)
        for secret in secrets:
            if secret:
                data = data.replace(str(secret).encode("utf-8"), b"[redacted]")
        return data
    text = str(payload)
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[redacted]")
    return text
