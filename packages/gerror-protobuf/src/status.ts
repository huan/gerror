/**
 * Bidirectional `GError` / `GErrorJSON` <-> `google.rpc.Status` conversions.
 *
 * Owns `toStatus`, `fromStatus`, and internal `jsonToStatus` / `statusToJSON` using
 * generated Protobuf-ES v2 schemas (`google.rpc.Status`, `google.rpc.ErrorInfo`,
 * `gerror.v1.ErrorContext`) while preserving opaque `Any` detail bytes.
 */

import { create } from '@bufbuild/protobuf'
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt'
import {
  Code,
  type ErrorCause,
  type ErrorDetail,
  type ErrorDiagnostics,
  type GErrorInfo,
  GError,
  type GErrorJSON,
  type SerializationOptions,
  type ValidationOptions,
} from 'gerror'
import {
  DEFAULT_MAX_BYTES as MAX_BYTES,
  DEFAULT_MAX_DEPTH as MAX_DEPTH,
  DEFAULT_MAX_DETAIL_BYTES as MAX_DETAIL_BYTES,
  DEFAULT_MAX_DETAILS as MAX_DETAILS,
  DEFAULT_MAX_ERRORS as MAX_ERRORS,
  DEFAULT_MAX_MESSAGE_BYTES as MAX_MESSAGE_BYTES,
  DEFAULT_MAX_NODES as MAX_NODES,
  DEFAULT_MAX_STACK_BYTES as MAX_STACK_BYTES,
  DEFAULT_MAX_TYPE_URL_BYTES as MAX_TYPE_URL_BYTES,
  HARD_CAP_MAX_BYTES,
  HARD_CAP_MAX_DEPTH,
  HARD_CAP_MAX_NODES,
} from 'gerror/limits'

import {
  anyToDetail,
  base64ToBytes,
  detailToAny,
  ERROR_CONTEXT_TYPE_URL,
  ERROR_INFO_TYPE_URL,
  isErrorInfoTypeUrl,
  jsonToProtoValue,
  protoValueToJson,
  tryLiftErrorInfoBytes,
} from './details.ts'
import {
  type Diagnostics,
  DiagnosticsSchema,
  type ErrorContext,
  ErrorContextSchema,
  OmittedReason,
} from './generated/gerror/v1/error_context_pb.ts'
import { ErrorInfoSchema } from './generated/google/rpc/error_details_pb.ts'
import { type Status, StatusSchema } from './generated/google/rpc/status_pb.ts'

const MAX_CONTEXT_WIRE_BYTES = HARD_CAP_MAX_BYTES
const textEncoder = new TextEncoder()

interface StatusBudget {
  remainingNodes: number
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxBytes: number
  budgetError?: RangeError
}

function throwStatusBudgetError(budget: StatusBudget, message: string): never {
  const err = new RangeError(message)
  budget.budgetError = err
  throw err
}

function resolveStatusLimit(
  value: number | undefined,
  defaultValue: number,
  hardCap: number,
  name: string,
): number {
  if (value === undefined) {
    return defaultValue
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new TypeError(`ValidationOptions.${name} must be a finite integer`)
  }
  if (value <= 0) {
    throw new RangeError(`ValidationOptions.${name} must be a positive integer`)
  }
  return Math.min(value, hardCap)
}

function createStatusBudget(options?: ValidationOptions): StatusBudget {
  const maxDepth = resolveStatusLimit(options?.maxDepth, MAX_DEPTH, HARD_CAP_MAX_DEPTH, 'maxDepth')
  const maxNodes = resolveStatusLimit(options?.maxNodes, MAX_NODES, HARD_CAP_MAX_NODES, 'maxNodes')
  const maxBytes = resolveStatusLimit(options?.maxBytes, MAX_BYTES, HARD_CAP_MAX_BYTES, 'maxBytes')
  return {
    remainingNodes: maxNodes,
    maxDepth,
    maxNodes,
    maxBytes,
  }
}

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).byteLength
}

const REASON_TO_PROTO: Record<
  Extract<ErrorCause, { readonly kind: 'omitted' }>['reason'],
  OmittedReason
> = {
  cycle: OmittedReason.CYCLE,
  'depth-limit': OmittedReason.DEPTH_LIMIT,
  'size-limit': OmittedReason.SIZE_LIMIT,
  'unsupported-value': OmittedReason.UNSUPPORTED_VALUE,
  redacted: OmittedReason.REDACTED,
}

const PROTO_TO_REASON: Partial<
  Record<OmittedReason, Extract<ErrorCause, { readonly kind: 'omitted' }>['reason']>
> = {
  [OmittedReason.CYCLE]: 'cycle',
  [OmittedReason.DEPTH_LIMIT]: 'depth-limit',
  [OmittedReason.SIZE_LIMIT]: 'size-limit',
  [OmittedReason.UNSUPPORTED_VALUE]: 'unsupported-value',
  [OmittedReason.REDACTED]: 'redacted',
}

function isCanonicalCode(value: number): value is Code {
  return Number.isInteger(value) && value >= 1 && value <= 16
}

function detailToValidatedAny(detail: ErrorDetail): ReturnType<typeof detailToAny> {
  if (detail.typeUrl === ERROR_CONTEXT_TYPE_URL) {
    throw new TypeError('GErrorJSON.details must not manually include gerror.v1.ErrorContext')
  }
  return detailToAny(detail)
}

function encodeDiagnostics(diagnostics: ErrorDiagnostics): Diagnostics | undefined {
  if (
    diagnostics.name === undefined &&
    diagnostics.stack === undefined &&
    diagnostics.originalCode === undefined
  ) {
    return undefined
  }
  const encoded = create(DiagnosticsSchema)
  if (diagnostics.name !== undefined) {
    encoded.name = diagnostics.name
  }
  if (diagnostics.stack !== undefined) {
    encoded.stack = diagnostics.stack
  }
  if (typeof diagnostics.originalCode === 'number') {
    encoded.originalCode = { case: 'number', value: diagnostics.originalCode }
  } else if (typeof diagnostics.originalCode === 'string') {
    encoded.originalCode = { case: 'text', value: diagnostics.originalCode }
  }
  return encoded
}

function decodeDiagnostics(diagnostics: Diagnostics): ErrorDiagnostics {
  if (diagnostics.stack !== undefined && utf8Bytes(diagnostics.stack) > MAX_STACK_BYTES) {
    throw new RangeError(`ErrorContext.diagnostics.stack exceeds ${MAX_STACK_BYTES} UTF-8 bytes`)
  }
  let originalCode: string | number | undefined
  if (diagnostics.originalCode.case === 'number') {
    if (!Number.isFinite(diagnostics.originalCode.value)) {
      throw new TypeError('ErrorContext.diagnostics.original_code.number must be finite')
    }
    originalCode = diagnostics.originalCode.value
  } else if (diagnostics.originalCode.case === 'text') {
    originalCode = diagnostics.originalCode.value
  }
  return {
    ...(diagnostics.name !== undefined ? { name: diagnostics.name } : {}),
    ...(diagnostics.stack !== undefined ? { stack: diagnostics.stack } : {}),
    ...(originalCode !== undefined ? { originalCode } : {}),
  }
}

function encodeStatusNode(data: GErrorJSON, depth: number, budget: StatusBudget): Status {
  const details = data.details.map((detail) => {
    if (data.info !== undefined && isErrorInfoTypeUrl(detail.typeUrl)) {
      throw new TypeError(
        'Cannot specify both GError.info and a google.rpc.ErrorInfo entry in details',
      )
    }
    return detailToValidatedAny(detail)
  })

  if (data.info !== undefined) {
    const errorInfoMsg = create(ErrorInfoSchema, {
      domain: data.info.domain,
      reason: data.info.reason,
      ...(data.info.metadata !== undefined ? { metadata: { ...data.info.metadata } } : {}),
    })
    details.push(anyPack(ErrorInfoSchema, errorInfoMsg))
  }

  const ctx = create(ErrorContextSchema)
  let hasContext = false

  const diagnostics =
    data.diagnostics !== undefined ? encodeDiagnostics(data.diagnostics) : undefined
  if (diagnostics !== undefined) {
    ctx.diagnostics = diagnostics
    hasContext = true
  }

  if (data.cause !== undefined) {
    hasContext = true
    if (data.cause.kind === 'error') {
      ctx.cause = {
        case: 'error',
        value: encodeStatusNode(data.cause.error, depth + 1, budget),
      }
    } else if (data.cause.kind === 'value') {
      ctx.cause = {
        case: 'value',
        value: jsonToProtoValue(data.cause.value, depth + 1, budget, budget.maxDepth),
      }
    } else {
      ctx.cause = { case: 'omitted', value: REASON_TO_PROTO[data.cause.reason] }
    }
  }

  if (data.errors !== undefined && data.errors.length > 0) {
    hasContext = true
    ctx.errors = data.errors.map((member) => encodeStatusNode(member, depth + 1, budget))
  }

  if (hasContext) {
    const packedContext = anyPack(ErrorContextSchema, ctx)
    if (packedContext.value.byteLength > MAX_CONTEXT_WIRE_BYTES) {
      throwStatusBudgetError(budget, `ErrorContext exceeds ${MAX_CONTEXT_WIRE_BYTES} bytes`)
    }
    details.push(packedContext)
  }

  return create(StatusSchema, {
    code: data.code,
    message: data.message,
    details,
  })
}

function decodeStatusNode(status: Status, depth: number, budget: StatusBudget): GErrorJSON {
  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    throw new RangeError(`Status decoding exceeds maximum node budget (${budget.maxNodes})`)
  }
  if (depth > budget.maxDepth) {
    throw new RangeError(`Status decoding exceeds maximum depth (${budget.maxDepth})`)
  }

  if (status.code === 0) {
    throw new TypeError('google.rpc.Status with code 0 (OK) cannot be decoded as GError')
  }
  if (utf8Bytes(status.message) > MAX_MESSAGE_BYTES) {
    throw new RangeError(`google.rpc.Status.message exceeds ${MAX_MESSAGE_BYTES} UTF-8 bytes`)
  }
  // At most MAX_DETAILS caller details, plus one lifted ErrorInfo and one ErrorContext.
  if (status.details.length > MAX_DETAILS + 2) {
    throw new RangeError(`google.rpc.Status.details exceeds maximum count (${MAX_DETAILS})`)
  }

  let code: Code
  let originalRpcCode: number | undefined
  if (isCanonicalCode(status.code)) {
    code = status.code
  } else {
    code = Code.Unknown
    originalRpcCode = status.code
  }

  const details: ErrorDetail[] = []
  let errorContext: ErrorContext | undefined

  for (const any of status.details) {
    if (utf8Bytes(any.typeUrl) > MAX_TYPE_URL_BYTES) {
      throw new RangeError(`Any.typeUrl exceeds ${MAX_TYPE_URL_BYTES} UTF-8 bytes`)
    }
    if (any.typeUrl === ERROR_CONTEXT_TYPE_URL) {
      if (any.value.byteLength > MAX_CONTEXT_WIRE_BYTES) {
        throw new RangeError(`ErrorContext exceeds ${MAX_CONTEXT_WIRE_BYTES} bytes`)
      }
      if (errorContext !== undefined) {
        throw new TypeError('google.rpc.Status contains duplicate gerror.v1.ErrorContext details')
      }
      let unpacked: ErrorContext | undefined
      try {
        unpacked = anyUnpack(any, ErrorContextSchema)
      } catch (err) {
        // Protobuf-ES reports malformed bytes with plain Error or RangeError. Normalize them so
        // callers (including gerror-connect's onInvalid: 'fallback') see a validation TypeError,
        // while RangeError stays reserved for budget violations.
        throw new TypeError('Malformed gerror.v1.ErrorContext detail', { cause: err })
      }
      if (unpacked === undefined) {
        throw new TypeError('Failed to unpack gerror.v1.ErrorContext detail')
      }
      errorContext = unpacked
      continue
    }

    if (any.value.byteLength > MAX_DETAIL_BYTES) {
      throw new RangeError(`Any.value exceeds ${MAX_DETAIL_BYTES} bytes`)
    }
    details.push(anyToDetail(any))
    if (details.length > MAX_DETAILS + 1) {
      throw new RangeError(`google.rpc.Status.details exceeds maximum count (${MAX_DETAILS})`)
    }
  }

  let info: GErrorInfo | undefined
  const errorInfoIndices: number[] = []
  for (let i = 0; i < details.length; i += 1) {
    const entry = details[i]
    if (entry !== undefined && isErrorInfoTypeUrl(entry.typeUrl)) {
      errorInfoIndices.push(i)
    }
  }
  if (errorInfoIndices.length === 1) {
    const idx = errorInfoIndices[0]!
    if (details[idx]!.typeUrl === ERROR_INFO_TYPE_URL) {
      const lifted = tryLiftErrorInfoBytes(base64ToBytes(details[idx]!.value))
      if (lifted !== undefined) {
        info = lifted
        details.splice(idx, 1)
      }
    }
  }
  if (details.length > MAX_DETAILS) {
    throw new RangeError(`google.rpc.Status.details exceeds maximum count (${MAX_DETAILS})`)
  }

  let contextDiagnostics: ErrorDiagnostics | undefined
  let cause: ErrorCause | undefined
  let errors: GErrorJSON[] | undefined

  if (errorContext !== undefined) {
    if (errorContext.diagnostics !== undefined) {
      contextDiagnostics = decodeDiagnostics(errorContext.diagnostics)
    }

    if (errorContext.cause.case === 'error') {
      cause = {
        kind: 'error',
        error: decodeStatusNode(errorContext.cause.value, depth + 1, budget),
      }
    } else if (errorContext.cause.case === 'value') {
      cause = {
        kind: 'value',
        value: protoValueToJson(errorContext.cause.value, depth + 1, budget, budget.maxDepth),
      }
    } else if (errorContext.cause.case === 'omitted') {
      // UNSPECIFIED and unknown enum values still record that a cause existed.
      const mapped = PROTO_TO_REASON[errorContext.cause.value] ?? 'unsupported-value'
      cause = { kind: 'omitted', reason: mapped }
    }

    if (errorContext.errors.length > 0) {
      if (errorContext.errors.length > MAX_ERRORS) {
        throw new RangeError(`ErrorContext.errors exceeds maximum count (${MAX_ERRORS})`)
      }
      errors = errorContext.errors.map((member) => decodeStatusNode(member, depth + 1, budget))
    }
  }

  // A non-canonical Status.code is the most direct evidence of the original code, so it takes
  // precedence over ErrorContext.diagnostics.original_code.
  const mergedDiagnostics: ErrorDiagnostics = {
    ...contextDiagnostics,
    ...(originalRpcCode !== undefined ? { originalCode: originalRpcCode } : {}),
  }
  const diagnostics: ErrorDiagnostics | undefined =
    Object.keys(mergedDiagnostics).length > 0 ? mergedDiagnostics : undefined

  return {
    version: 1,
    code,
    message: status.message,
    ...(info !== undefined ? { info } : {}),
    details,
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(errors !== undefined ? { errors } : {}),
  }
}

/**
 * Builds a minimal degraded `GErrorJSON` snapshot when Status encoding exceeds budget.
 *
 * Keeps `data.message` verbatim because `data` already passed core serialization
 * under the same `DEFAULT_MAX_MESSAGE_BYTES` (8192-byte) limit.
 */
function degradeStatusData(data: GErrorJSON): GErrorJSON {
  let cause: ErrorCause | undefined
  if (data.cause !== undefined) {
    cause = data.cause.kind === 'omitted' ? data.cause : { kind: 'omitted', reason: 'size-limit' }
  }
  return {
    version: 1,
    code: data.code,
    message: data.message,
    ...(data.info !== undefined ? { info: data.info } : {}),
    details: [],
    ...(cause !== undefined ? { cause } : {}),
  }
}

function encodeStatusWithBudget(data: GErrorJSON, budget: StatusBudget): Status {
  if (utf8Bytes(JSON.stringify(data)) > budget.maxBytes) {
    throwStatusBudgetError(
      budget,
      `GErrorJSON exceeds maximum serialized size (${budget.maxBytes} bytes)`,
    )
  }
  return encodeStatusNode(data, 0, budget)
}

/**
 * Converts a canonical `GErrorJSON` snapshot into a `google.rpc.Status` message.
 *
 * Low-level, no-policy converter: forwards `data.cause` verbatim without
 * applying `cause: 'redact'` or `overflow: 'degrade'`.
 */
function jsonToStatus(data: GErrorJSON, options?: ValidationOptions): Status {
  return encodeStatusWithBudget(data, createStatusBudget(options))
}

/**
 * Converts a `google.rpc.Status` message into a canonical `GErrorJSON` snapshot.
 *
 * @throws {TypeError} When `status.code` is `0` (`OK`), or `ErrorContext` is duplicated or malformed.
 * @throws {RangeError} When recursive depth or node budgets are exceeded.
 */
function statusToJSON(status: Status, options?: ValidationOptions): GErrorJSON {
  const budget = createStatusBudget(options)
  const data = decodeStatusNode(status, 0, budget)
  if (utf8Bytes(JSON.stringify(data)) > budget.maxBytes) {
    throw new RangeError(
      `Decoded Status exceeds maximum serialized size (${budget.maxBytes} bytes)`,
    )
  }
  return data
}

/**
 * Converts `error` to a `google.rpc.Status` message under `options` (defaulting
 * `overflow` to `'degrade'` and `cause` to `'redact'`).
 *
 * Non-`GError` inputs fail closed on the wire as `Code.Internal` with message
 * `'internal error'` (origin-free, without leaking raw exception messages or
 * local stacks even under `{ diagnostics: 'include' }`).
 */
export function toStatus(error: unknown, options?: SerializationOptions): Status {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('SerializationOptions must be an object')
  }
  const effectiveOptions: SerializationOptions = {
    ...options,
    overflow: options?.overflow === undefined ? 'degrade' : options.overflow,
    cause: options?.cause === undefined ? 'redact' : options.cause,
  }
  let gerror: GError
  if (GError.isGError(error)) {
    gerror = error
  } else {
    gerror = GError.fromJSON({
      version: 1,
      code: Code.Internal,
      message: 'internal error',
      details: [],
    })
    // Shadow any inherited Error.prototype / GError.prototype cause so
    // non-GError wire fallbacks remain strictly zero-detail under any policy.
    Object.defineProperty(gerror, 'cause', {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
  const data = GError.prototype.toJSON.call(gerror, effectiveOptions)
  const budget = createStatusBudget(effectiveOptions)
  try {
    return encodeStatusWithBudget(data, budget)
  } catch (err) {
    if (
      effectiveOptions.overflow === 'degrade' &&
      budget.budgetError !== undefined &&
      err === budget.budgetError
    ) {
      return jsonToStatus(degradeStatusData(data), effectiveOptions)
    }
    throw err
  }
}

/**
 * Converts a `google.rpc.Status` message into a local `GError` instance.
 */
export function fromStatus(status: Status, options?: ValidationOptions): GError {
  return GError.fromJSON(statusToJSON(status, options), options)
}
