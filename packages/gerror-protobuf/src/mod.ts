/**
 * Public entry point for `gerror-protobuf`.
 *
 * Exports `toStatus`, `fromStatus`, `packDetail`, and `unpackDetail`, plus the
 * generated Protobuf-ES v2 schemas and types for `google.rpc.Status` and the
 * standard Google RPC error details. The `gerror.v1.ErrorContext` wire message
 * stays internal: `toStatus()` and `fromStatus()` are its only supported readers
 * and writers.
 */

export {
  BadRequestSchema,
  type BadRequest,
  DebugInfoSchema,
  type DebugInfo,
  ErrorInfoSchema,
  type ErrorInfo,
  HelpSchema,
  type Help,
  LocalizedMessageSchema,
  type LocalizedMessage,
  PreconditionFailureSchema,
  type PreconditionFailure,
  QuotaFailureSchema,
  type QuotaFailure,
  RequestInfoSchema,
  type RequestInfo,
  ResourceInfoSchema,
  type ResourceInfo,
  RetryInfoSchema,
  type RetryInfo,
} from './generated/google/rpc/error_details_pb.ts'
export { StatusSchema, type Status } from './generated/google/rpc/status_pb.ts'
export { packDetail, unpackDetail } from './details.ts'
export { fromStatus, toStatus } from './status.ts'
