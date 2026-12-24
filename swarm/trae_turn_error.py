"""Extract the gateway failure fields shared by Trae rollout readers."""

import re


GATEWAY_CODES = (992, 993)
_GATEWAY_CODE = r"\((992|993)\)"
_MODEL_RESPONSE = {
    992: re.compile(r"\bModel response failed\b", re.IGNORECASE),
    993: re.compile(r"\bModel response timeout\b", re.IGNORECASE),
}


def gateway_code(message):
    """Recognize either documented placement of the Trae gateway code."""
    if isinstance(message, str):
        match = re.search(_GATEWAY_CODE, message)
        if match:
            return int(match[1])
    return None


def error_fields(error):
    if not isinstance(error, dict):
        return {}
    fields = {key: error[key] for key in ("message", "trae_error_info")
              if isinstance(error.get(key), str) and error[key]}
    if not fields:
        return {}
    result = {"error": fields}
    message = fields.get("message", "").strip()
    match = re.search(_GATEWAY_CODE + "$", message) or re.match(_GATEWAY_CODE, message)
    if match:
        result["error_code"] = int(match[1])
    return result


def gateway_failure(error):
    fields = error_fields(error)
    code = fields.get("error_code")
    if code is not None and _MODEL_RESPONSE[code].search(fields["error"]["message"]):
        return code
    return None
