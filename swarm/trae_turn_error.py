"""Extract the gateway failure fields shared by Trae rollout readers."""

import re


GATEWAY_CODES = (992, 993)
_GATEWAY_CODE = r"\((992|993)\)"
_MODEL_RESPONSE = {
    992: re.compile(r"Model response failed\b", re.IGNORECASE),
    993: re.compile(r"Model response timeout\b", re.IGNORECASE),
}


def gateway_code(message):
    """Recognize either documented placement of the Trae gateway code."""
    if isinstance(message, str):
        matches = set(re.findall(_GATEWAY_CODE, message))
        if len(matches) == 1:
            return int(matches.pop())
    return None


def gateway_failure(error):
    """Only the documented 992/993 model failures, never an unrelated error."""
    message = error if isinstance(error, str) else (
        error.get("message") if isinstance(error, dict) else None)
    if isinstance(message, str) and message.strip():
        code = gateway_code(message)
        if code is not None:
            text = re.sub("^" + _GATEWAY_CODE + r"\s*", "", message.strip())
            if _MODEL_RESPONSE[code].match(text):
                return code
        return None
    if isinstance(error, dict):
        reported = error.get("code", error.get("error_code"))
        for code in GATEWAY_CODES:
            if reported is not None and str(reported) == str(code):
                return code
    return None


def error_fields(error):
    if not isinstance(error, dict):
        return {}
    fields = {key: error[key] for key in ("message", "trae_error_info")
              if isinstance(error.get(key), str) and error[key]}
    if not fields:
        return {}
    code = gateway_failure(fields)
    if code is None:
        return {}
    return {"error": fields, "error_code": code}
