#!/usr/bin/env python3
"""Zero-dependency Python 3 <-> TypeScript GError conformance fixture."""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path
from typing import Any


OMITTED_REASONS = {"cycle", "depth-limit", "size-limit", "unsupported-value", "redacted"}


def validate_gerror_json(obj: Any) -> None:
    if not isinstance(obj, dict):
        raise ValueError("GErrorJSON must be a JSON object")
    if obj.get("version") != 1:
        raise ValueError(f"Unsupported version: {obj.get('version')!r}")
    code = obj.get("code")
    if not isinstance(code, int) or isinstance(code, bool) or not (1 <= code <= 16):
        raise ValueError(f"Invalid canonical code: {code!r}")
    if not isinstance(obj.get("message"), str):
        raise ValueError("message must be a string")
    details = obj.get("details")
    if not isinstance(details, list):
        raise ValueError("details must be an array")
    for detail in details:
        if not isinstance(detail, dict) or set(detail.keys()) != {"typeUrl", "value"}:
            raise ValueError(f"Invalid ErrorDetail: {detail!r}")
        if not isinstance(detail["typeUrl"], str) or not isinstance(detail["value"], str):
            raise ValueError("ErrorDetail typeUrl and value must be strings")
        base64.b64decode(detail["value"], validate=True)

    info = obj.get("info")
    if info is not None:
        if not isinstance(info, dict) or not set(info.keys()).issubset({"domain", "reason", "metadata"}):
            raise ValueError(f"Invalid ErrorInfo: {info!r}")
        if not isinstance(info.get("domain"), str) or not info["domain"]:
            raise ValueError("ErrorInfo.domain must be a non-empty string")
        if not isinstance(info.get("reason"), str) or not info["reason"]:
            raise ValueError("ErrorInfo.reason must be a non-empty string")
        meta = info.get("metadata")
        if meta is not None:
            if not isinstance(meta, dict) or any(
                not isinstance(k, str) or not isinstance(v, str) for k, v in meta.items()
            ):
                raise ValueError("ErrorInfo.metadata must be a string map")

    cause = obj.get("cause")
    if cause is not None:
        if not isinstance(cause, dict):
            raise ValueError("cause must be an object")
        kind = cause.get("kind")
        if kind == "error":
            validate_gerror_json(cause.get("error"))
        elif kind == "value":
            if set(cause.keys()) != {"kind", "value"}:
                raise ValueError("Invalid value cause keys")
        elif kind == "omitted":
            if cause.get("reason") not in OMITTED_REASONS:
                raise ValueError(f"Invalid omitted reason: {cause.get('reason')!r}")
        else:
            raise ValueError(f"Invalid cause kind: {kind!r}")

    errors = obj.get("errors")
    if errors is not None:
        if not isinstance(errors, list):
            raise ValueError("errors must be an array")
        for member in errors:
            validate_gerror_json(member)


def read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def parse_proto_fields(buf: bytes) -> list[tuple[int, int, bytes | int]]:
    fields: list[tuple[int, int, bytes | int]] = []
    pos = 0
    while pos < len(buf):
        tag, pos = read_varint(buf, pos)
        field_no = tag >> 3
        wire_type = tag & 0x7
        if wire_type == 0:
            val, pos = read_varint(buf, pos)
            fields.append((field_no, wire_type, val))
        elif wire_type == 2:
            length, pos = read_varint(buf, pos)
            fields.append((field_no, wire_type, buf[pos : pos + length]))
            pos += length
        else:
            raise ValueError(f"Unsupported protobuf wire type {wire_type}")
    return fields


def emit(path: Path) -> None:
    payload = {
        "version": 1,
        "code": 9,
        "message": "python puppet not ready",
        "info": {
            "domain": "wechaty.dev",
            "reason": "PUPPET_NOT_READY",
            "metadata": {"puppetId": "py-1", "region": "eu-west"},
        },
        "details": [
            {
                "typeUrl": "type.googleapis.com/acme.v1.PyOpaque",
                "value": base64.b64encode(b"\xca\xfe\xba\xbe").decode("ascii"),
            }
        ],
        "diagnostics": {
            "name": "PuppetError",
            "stack": "PuppetError: python puppet not ready\n  at puppet.py:42",
            "originalCode": "E_PY_NOT_READY",
        },
        "cause": {
            "kind": "value",
            "value": {"attempt": 2, "retriable": True},
        },
        "errors": [
            {
                "version": 1,
                "code": 14,
                "message": "gateway offline",
                "details": [],
                "cause": {"kind": "omitted", "reason": "redacted"},
            }
        ],
    }
    validate_gerror_json(payload)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def verify_json(path: Path) -> None:
    obj = json.loads(path.read_text(encoding="utf-8"))
    validate_gerror_json(obj)
    if obj["code"] != 9 or obj["info"]["reason"] != "TS_REASON":
        raise ValueError(f"Unexpected TS GErrorJSON payload: {obj!r}")


def verify_status_wire(path: Path) -> None:
    raw = path.read_bytes()
    fields = parse_proto_fields(raw)
    codes = [val for no, wt, val in fields if no == 1 and wt == 0]
    messages = [val.decode("utf-8") for no, wt, val in fields if no == 2 and wt == 2 and isinstance(val, bytes)]
    any_type_urls: list[str] = []
    for no, wt, val in fields:
        if no == 3 and wt == 2 and isinstance(val, bytes):
            for ano, awt, aval in parse_proto_fields(val):
                if ano == 1 and awt == 2 and isinstance(aval, bytes):
                    any_type_urls.append(aval.decode("utf-8"))
    if codes != [9] or messages != ["ts status wire"]:
        raise ValueError(f"Unexpected Status header: codes={codes}, messages={messages}")
    if "type.googleapis.com/google.rpc.ErrorInfo" not in any_type_urls:
        raise ValueError(f"Missing ErrorInfo in Status.details: {any_type_urls}")
    if "type.googleapis.com/gerror.v1.ErrorContext" not in any_type_urls:
        raise ValueError(f"Missing ErrorContext in Status.details: {any_type_urls}")


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: conformance.py <emit|verify-json|verify-status-wire> <file>", file=sys.stderr)
        return 2
    cmd, target = sys.argv[1], Path(sys.argv[2])
    if cmd == "emit":
        emit(target)
    elif cmd == "verify-json":
        verify_json(target)
    elif cmd == "verify-status-wire":
        verify_status_wire(target)
    else:
        print(f"unknown command: {cmd}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
