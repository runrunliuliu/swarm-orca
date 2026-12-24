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
    if code is not None:
        message = fields["error"]["message"].strip()
        message = re.sub("^" + _GATEWAY_CODE + r"\s*", "", message)
        if _MODEL_RESPONSE[code].match(message):
            return code
    return None
