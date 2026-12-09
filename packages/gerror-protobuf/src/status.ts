/**
 * Bidirectional `GError` / `GErrorJSON` <-> `google.rpc.Status` conversions.
 *
 * Owns `toStatus`, `fromStatus`, and internal `jsonToStatus` / `statusToJSON` using
 * generated Protobuf-ES v2 schemas (`google.rpc.Status`, `gerror.v1.ErrorContext`,
 * `google.rpc.DebugInfo`) while preserving unknown `Any` detail bytes and
 * third-party `DebugInfo` entries.
 */

import { create, toBinary } from '@bufbuild/protobuf'
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt'
import {
  Code,
  type ErrorCause,
  type ErrorDetail,
  type ErrorDiagnostics,
  type ErrorInfo as CoreErrorInfo,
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
  bytesToBase64,
  DEBUG_INFO_TYPE_URL,
  detailToAny,
  ERROR_CONTEXT_TYPE_URL,
  GERROR_STACK_DETAIL_TAG,
  isErrorInfoTypeUrl,
  jsonToProtoValue,
  protoValueToJson,
  tryLiftErrorInfoBytes,
} from './details.ts'
import {
  type ErrorContext,
  ErrorContextSchema,
  OmittedCause_Reason,
  OmittedCauseSchema,
} from './generated/gerror/v1/error_context_pb.ts'
import { DebugInfoSchema, ErrorInfoSchema } from './generated/google/rpc/error_details_pb.ts'
import { type Status, StatusSchema } from './generated/google/rpc/status_pb.ts'

const MAX_CONTEXT_WIRE_BYTES = HARD_CAP_MAX_BYTES
const MAX_INT32 = 2_147_483_647
const MIN_INT32 = -2_147_483_648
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

function isInt32(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_INT32 && value <= MAX_INT32
}

const REASON_TO_PROTO: Record<
  Extract<ErrorCause, { readonly kind: 'omitted' }>['reason'],
  OmittedCause_Reason
> = {
  cycle: OmittedCause_Reason.CYCLE,
  'depth-limit': OmittedCause_Reason.DEPTH_LIMIT,
  'size-limit': OmittedCause_Reason.SIZE_LIMIT,
  'unsupported-value': OmittedCause_Reason.UNSUPPORTED_VALUE,
  redacted: OmittedCause_Reason.REDACTED,
}

const PROTO_TO_REASON: Partial<
  Record<OmittedCause_Reason, Extract<ErrorCause, { readonly kind: 'omitted' }>['reason']>
> = {
  [OmittedCause_Reason.CYCLE]: 'cycle',
  [OmittedCause_Reason.DEPTH_LIMIT]: 'depth-limit',
  [OmittedCause_Reason.SIZE_LIMIT]: 'size-limit',
  [OmittedCause_Reason.UNSUPPORTED_VALUE]: 'unsupported-value',
  [OmittedCause_Reason.REDACTED]: 'redacted',
}

function isCanonicalCode(value: number): value is Code {
  return Number.isInteger(value) && value >= 1 && value <= 16
}

function detailToValidatedAny(detail: ErrorDetail): ReturnType<typeof detailToAny> {
  if (detail.typeUrl === ERROR_CONTEXT_TYPE_URL) {
    throw new TypeError('GErrorJSON.details must not manually include gerror.v1.ErrorContext')
  }
  const any = detailToAny(detail)
  if (any.typeUrl === DEBUG_INFO_TYPE_URL) {
    const unpacked = anyUnpack(any, DebugInfoSchema)
    if (unpacked?.detail === GERROR_STACK_DETAIL_TAG) {
      throw new TypeError('GErrorJSON.details must not manually include gerror.v1.stack DebugInfo')
    }
  }
  return any
}

function applyDetailPolicyToInfo(
  data: GErrorJSON,
  detailPolicy: NonNullable<SerializationOptions['detailPolicy']>,
): GErrorJSON {
  let info = data.info
  let details = data.details

  if (info !== undefined) {
    const errorInfoMsg = create(ErrorInfoSchema, {
      domain: info.domain,
      reason: info.reason,
      ...(info.metadata !== undefined ? { metadata: { ...info.metadata } } : {}),
    })
    const packedDetail: ErrorDetail = {
      typeUrl: `type.googleapis.com/${ErrorInfoSchema.typeName}`,
      value: bytesToBase64(toBinary(ErrorInfoSchema, errorInfoMsg)),
    }
    const policyResult = detailPolicy(packedDetail)
    info = undefined
    if (policyResult !== undefined) {
      if (
        typeof policyResult === 'object' &&
        policyResult !== null &&
        typeof policyResult.typeUrl === 'string' &&
        typeof policyResult.value === 'string' &&
        utf8Bytes(policyResult.typeUrl) <= MAX_TYPE_URL_BYTES &&
        isErrorInfoTypeUrl(policyResult.typeUrl)
      ) {
        let lifted: CoreErrorInfo | undefined
        try {
          lifted = tryLiftErrorInfoBytes(base64ToBytes(policyResult.value))
        } catch {
          lifted = undefined
        }
        if (lifted !== undefined) {
          info = lifted
        } else {
          details = [...details, policyResult]
        }
      } else {
        details = [...details, policyResult]
      }
    }
  }

  const cause =
    data.cause?.kind === 'error'
      ? { kind: 'error' as const, error: applyDetailPolicyToInfo(data.cause.error, detailPolicy) }
      : data.cause
  const errors =
    data.errors !== undefined
      ? data.errors.map((member) => applyDetailPolicyToInfo(member, detailPolicy))
      : undefined

  return {
    version: data.version,
    code: data.code,
    message: data.message,
    ...(info !== undefined ? { info } : {}),
    details,
    ...(data.diagnostics !== undefined ? { diagnostics: data.diagnostics } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(errors !== undefined ? { errors } : {}),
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

  if (data.diagnostics?.stack !== undefined) {
    const debugInfo = create(DebugInfoSchema, {
      detail: GERROR_STACK_DETAIL_TAG,
      stackEntries: data.diagnostics.stack.split('\n'),
    })
    details.push(anyPack(DebugInfoSchema, debugInfo))
  }

  const ctx = create(ErrorContextSchema)
  let hasContext = false

  if (data.diagnostics?.name !== undefined) {
    ctx.name = data.diagnostics.name
    hasContext = true
  }

  if (data.diagnostics?.originalCode !== undefined) {
    if (
      typeof data.diagnostics.originalCode === 'number' &&
      isInt32(data.diagnostics.originalCode)
    ) {
      ctx.originalRpcCode = data.diagnostics.originalCode
    } else {
      ctx.originalErrorCode = String(data.diagnostics.originalCode)
    }
    hasContext = true
  }

  if (data.cause !== undefined) {
    hasContext = true
    if (data.cause.kind === 'error') {
      ctx.cause = {
        case: 'errorCause',
        value: encodeStatusNode(data.cause.error, depth + 1, budget),
      }
    } else if (data.cause.kind === 'value') {
      ctx.cause = {
        case: 'valueCause',
        value: jsonToProtoValue(data.cause.value, depth + 1, budget, budget.maxDepth),
      }
    } else {
      ctx.cause = {
        case: 'omittedCause',
        value: create(OmittedCauseSchema, {
          reason: REASON_TO_PROTO[data.cause.reason],
        }),
      }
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
  if (status.details.length > MAX_DETAILS + 3) {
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
  let stackFromDebugInfo: string | undefined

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
      const unpacked = anyUnpack(any, ErrorContextSchema)
      if (unpacked === undefined) {
        throw new TypeError('Failed to unpack gerror.v1.ErrorContext detail')
      }
      errorContext = unpacked
      continue
    }

    if (any.typeUrl === DEBUG_INFO_TYPE_URL) {
      const unpacked = anyUnpack(any, DebugInfoSchema)
      if (unpacked !== undefined && unpacked.detail === GERROR_STACK_DETAIL_TAG) {
        if (stackFromDebugInfo !== undefined) {
          throw new TypeError(
            'google.rpc.Status contains duplicate gerror.v1.stack DebugInfo details',
          )
        }
        const joined = unpacked.stackEntries.join('\n')
        if (utf8Bytes(joined) > MAX_STACK_BYTES) {
          throw new RangeError(`DebugInfo stack exceeds ${MAX_STACK_BYTES} UTF-8 bytes`)
        }
        stackFromDebugInfo = joined
        continue
      }
    }

    if (any.value.byteLength > MAX_DETAIL_BYTES) {
      throw new RangeError(`Any.value exceeds ${MAX_DETAIL_BYTES} bytes`)
    }
    details.push(anyToDetail(any))
    if (details.length > MAX_DETAILS + 1) {
      throw new RangeError(`google.rpc.Status.details exceeds maximum count (${MAX_DETAILS})`)
    }
  }

  let info: CoreErrorInfo | undefined
  const errorInfoIndices: number[] = []
  for (let i = 0; i < details.length; i += 1) {
    const entry = details[i]
    if (entry !== undefined && isErrorInfoTypeUrl(entry.typeUrl)) {
      errorInfoIndices.push(i)
    }
  }
  if (errorInfoIndices.length === 1) {
    const idx = errorInfoIndices[0]!
    const lifted = tryLiftErrorInfoBytes(base64ToBytes(details[idx]!.value))
    if (lifted !== undefined) {
      info = lifted
      details.splice(idx, 1)
    }
  }
  if (details.length > MAX_DETAILS) {
    throw new RangeError(`google.rpc.Status.details exceeds maximum count (${MAX_DETAILS})`)
  }

  let name: string | undefined
  let originalCode: string | number | undefined = originalRpcCode
  let cause: ErrorCause | undefined
  let errors: GErrorJSON[] | undefined

  if (errorContext !== undefined) {
    if (errorContext.name !== undefined) {
      name = errorContext.name
    }
    if (originalCode === undefined) {
      if (errorContext.originalRpcCode !== undefined) {
        originalCode = errorContext.originalRpcCode
      } else if (errorContext.originalErrorCode !== undefined) {
        originalCode = errorContext.originalErrorCode
      }
    }

    if (errorContext.cause.case === 'errorCause') {
      cause = {
        kind: 'error',
        error: decodeStatusNode(errorContext.cause.value, depth + 1, budget),
      }
    } else if (errorContext.cause.case === 'valueCause') {
      cause = {
        kind: 'value',
        value: protoValueToJson(errorContext.cause.value, depth + 1, budget, budget.maxDepth),
      }
    } else if (errorContext.cause.case === 'omittedCause') {
      const mapped = PROTO_TO_REASON[errorContext.cause.value.reason] ?? 'unsupported-value'
      cause = { kind: 'omitted', reason: mapped }
    }

    if (errorContext.errors.length > 0) {
      if (errorContext.errors.length > MAX_ERRORS) {
        throw new RangeError(`ErrorContext.errors exceeds maximum count (${MAX_ERRORS})`)
      }
      errors = errorContext.errors.map((member) => decodeStatusNode(member, depth + 1, budget))
    }
  }

  const diagnostics: ErrorDiagnostics | undefined =
    name !== undefined || stackFromDebugInfo !== undefined || originalCode !== undefined
      ? {
          ...(name !== undefined ? { name } : {}),
          ...(stackFromDebugInfo !== undefined ? { stack: stackFromDebugInfo } : {}),
          ...(originalCode !== undefined ? { originalCode } : {}),
        }
      : undefined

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
 * @throws {TypeError} When `status.code` is `0` (`OK`) or `ErrorContext` is duplicated.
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
  let data = GError.prototype.toJSON.call(gerror, effectiveOptions)
  if (effectiveOptions.detailPolicy !== undefined) {
    data = applyDetailPolicyToInfo(data, effectiveOptions.detailPolicy)
  }
  const budget = createStatusBudget(effectiveOptions)
  try {
    if (effectiveOptions.detailPolicy !== undefined) {
      try {
        GError.fromJSON(data, effectiveOptions)
      } catch (err) {
        if (err instanceof RangeError) {
          throwStatusBudgetError(budget, err.message)
        }
        throw err
      }
    }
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
