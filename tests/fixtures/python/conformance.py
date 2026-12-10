#!/usr/bin/env python3
"""Python 3 <-> TypeScript GError conformance fixture using googleapis-common-protos,
grpcio-tools (protoc), and jsonschema (Draft 2020-12).
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import grpc_tools
import jsonschema
from google.protobuf import any_pb2, duration_pb2
from google.rpc import error_details_pb2, status_pb2
from grpc_tools import protoc

REPO_ROOT = Path(__file__).resolve().parents[3]
PROTO_DIR = REPO_ROOT / "packages" / "gerror-protobuf" / "proto"
SCHEMA_PATH = REPO_ROOT / "packages" / "gerror" / "schema" / "gerror-json.v1.json"


def load_error_context_pb2(gen_dir: Path):
    grpc_proto_dir = Path(grpc_tools.__file__).resolve().parent / "_proto"
    site_packages_dir = Path(status_pb2.__file__).resolve().parents[2]
    rc = protoc.main(
        [
            "grpc_tools.protoc",
            f"-I{PROTO_DIR}",
            f"-I{site_packages_dir}",
            f"-I{grpc_proto_dir}",
            f"--python_out={gen_dir}",
            str(PROTO_DIR / "gerror" / "v1" / "error_context.proto"),
        ]
    )
    if rc != 0:
        raise RuntimeError(f"grpc_tools.protoc failed with exit code {rc}")
    sys.path.insert(0, str(gen_dir))
    from gerror.v1 import error_context_pb2  # type: ignore[import-not-found]

    return error_context_pb2


def load_schema_validator() -> jsonschema.Draft202012Validator:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema)


def emit_status(path: Path, error_context_pb2) -> None:
    err_info = error_details_pb2.ErrorInfo(
        domain="wechaty.dev",
        reason="PUPPET_NOT_READY",
        metadata={"puppetId": "py-1", "region": "eu-west"},
    )
    retry_info = error_details_pb2.RetryInfo(
        retry_delay=duration_pb2.Duration(seconds=5),
    )

    err_info_any = any_pb2.Any()
    err_info_any.Pack(err_info)
    retry_any = any_pb2.Any()
    retry_any.Pack(retry_info)
    opaque_any = any_pb2.Any(
        type_url="type.googleapis.com/acme.v1.PyOpaque",
        value=b"\xca\xfe\xba\xbe",
    )

    cause_status = status_pb2.Status(code=14, message="gateway offline")
    ctx = error_context_pb2.ErrorContext(
        diagnostics=error_context_pb2.Diagnostics(
            name="PuppetError",
            text="E_PY_NOT_READY",
        ),
        error=cause_status,
    )
    ctx_any = any_pb2.Any()
    ctx_any.Pack(ctx)

    status = status_pb2.Status(
        code=9,
        message="python puppet not ready",
        details=[err_info_any, retry_any, opaque_any, ctx_any],
    )
    path.write_bytes(status.SerializeToString())


def verify_status(path: Path, error_context_pb2) -> None:
    status = status_pb2.Status()
    status.ParseFromString(path.read_bytes())
    if status.code != 9 or status.message != "ts status wire":
        raise ValueError(f"Unexpected Status header: code={status.code}, message={status.message!r}")

    found_info = None
    found_retry = None
    found_ctx = None
    for detail in status.details:
        if detail.Is(error_details_pb2.ErrorInfo.DESCRIPTOR):
            found_info = error_details_pb2.ErrorInfo()
            detail.Unpack(found_info)
        elif detail.Is(error_details_pb2.RetryInfo.DESCRIPTOR):
            found_retry = error_details_pb2.RetryInfo()
            detail.Unpack(found_retry)
        elif detail.Is(error_context_pb2.ErrorContext.DESCRIPTOR):
            found_ctx = error_context_pb2.ErrorContext()
            detail.Unpack(found_ctx)

    if found_info is None or found_info.reason != "PUPPET_NOT_READY":
        raise ValueError(f"Unexpected ErrorInfo: {found_info!r}")
    if dict(found_info.metadata) != {"puppetId": "ts-1", "region": "us-east"}:
        raise ValueError(f"Unexpected ErrorInfo.metadata: {dict(found_info.metadata)!r}")
    if found_retry is None or found_retry.retry_delay.seconds != 7:
        raise ValueError(f"Unexpected RetryInfo: {found_retry!r}")
    if found_ctx is None or found_ctx.WhichOneof("cause") != "error":
        raise ValueError(f"Missing ErrorContext.error: {found_ctx!r}")
    if found_ctx.error.code != 14 or found_ctx.error.message != "upstream closed":
        raise ValueError(f"Unexpected ErrorContext.error: {found_ctx.error!r}")
    if found_ctx.HasField("diagnostics"):
        raise ValueError(f"ErrorContext.diagnostics must be omitted by default: {found_ctx.diagnostics!r}")


def emit_json(path: Path) -> None:
    payload = {
        "version": 1,
        "code": 9,
        "message": "python json puppet",
        "info": {
            "domain": "wechaty.dev",
            "reason": "PUPPET_NOT_READY",
            "metadata": {"puppetId": "py-1", "region": "eu-west"},
        },
        "details": [],
        "cause": {"kind": "value", "value": {"attempt": 2, "retriable": True}},
    }
    load_schema_validator().validate(payload)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def verify_json(path: Path) -> None:
    obj = json.loads(path.read_text(encoding="utf-8"))
    load_schema_validator().validate(obj)
    if obj["code"] != 9 or obj["info"]["reason"] != "PUPPET_NOT_READY":
        raise ValueError(f"Unexpected TS GErrorJSON payload: {obj!r}")


def main() -> int:
    if len(sys.argv) != 3:
        print(
            "usage: conformance.py <emit-status|verify-status|emit-json|verify-json> <file>",
            file=sys.stderr,
        )
        return 2
    cmd, target = sys.argv[1], Path(sys.argv[2])
    if cmd == "emit-json":
        emit_json(target)
        return 0
    if cmd == "verify-json":
        verify_json(target)
        return 0
    with tempfile.TemporaryDirectory(prefix="gerror-py-pb2-") as tmp_dir:
        error_context_pb2 = load_error_context_pb2(Path(tmp_dir))
        if cmd == "emit-status":
            emit_status(target, error_context_pb2)
        elif cmd == "verify-status":
            verify_status(target, error_context_pb2)
        else:
            print(f"unknown command: {cmd}", file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
