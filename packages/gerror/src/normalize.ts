/**
 * Defensive normalization of arbitrary thrown values into `GError` instances.
 *
 * Owns safe property inspection, primitive/object classification, and bounded
 * cycle-safe traversal for `GError.from()`. Never infers canonical RPC codes
 * from Node error codes or arbitrary `.code` fields, and never executes remote
 * constructors, and calls `toJSON` once on native errors that have one (the
 * result is used only if it validates as `GErrorJSON`). Wraps non-aggregate
 * native `Error`s with `cause: original` and preserves `AggregateError` members
 * and plain-object diagnostics in private metadata.
 */

import { Code } from './code.ts'
import type { ErrorDiagnostics, GErrorJSON, GErrorOptions } from './data.ts'
import { deserializeGError } from './deserialize.ts'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_ERRORS, DEFAULT_MAX_NODES } from './limits.ts'
import { type GErrorMetadata, setGErrorMetadata } from './metadata.ts'

const MAX_FALLBACK_MESSAGE_CHARS = 512

/**
 * Factory signature used by `normalizeToGError` to construct `GError` without
 * creating a circular runtime import between `gerror.ts` and `normalize.ts`.
 */
export type GErrorConstructorFn<T extends Error> = (message: string, options?: GErrorOptions) => T

/**
 * Reads an own or prototype property defensively without crashing on throwing
 * getters or hostile Proxy traps.
 */
function safeReadProperty(
  target: object,
  key: PropertyKey,
): { readonly present: boolean; readonly value: unknown } {
  try {
    const ownDesc = Object.getOwnPropertyDescriptor(target, key)
    if (ownDesc !== undefined) {
      if ('value' in ownDesc) {
        return { present: true, value: ownDesc.value }
      }
      if (ownDesc.get !== undefined) {
        return { present: true, value: ownDesc.get.call(target) }
      }
      return { present: false, value: undefined }
    }
    if (!(key in target)) {
      return { present: false, value: undefined }
    }
    return {
      present: true,
      value: (target as Record<PropertyKey, unknown>)[key],
    }
  } catch {
    return { present: false, value: undefined }
  }
}

/**
 * Truncates a string to a safe bounded character length for fallback messages.
 */
function boundFallbackText(text: string): string {
  if (text.length <= MAX_FALLBACK_MESSAGE_CHARS) {
    return text
  }
  return `${text.slice(0, MAX_FALLBACK_MESSAGE_CHARS)}...`
}

/**
 * Converts an arbitrary non-object primitive (or function) into a bounded
 * human-readable message string.
 */
function primitiveToMessage(value: unknown): string {
  if (value === null) {
    return 'Unknown error (null)'
  }
  if (value === undefined) {
    return 'Unknown error (undefined)'
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'bigint') {
    return boundFallbackText(`Unknown error (bigint: ${value.toString()})`)
  }
  if (typeof value === 'symbol') {
    return boundFallbackText(`Unknown error (${value.toString()})`)
  }
  if (typeof value === 'function') {
    const fnName = value.name ? `: ${value.name}` : ''
    return boundFallbackText(`Unknown error (function${fnName})`)
  }
  return 'Unknown error'
}

function extractDiagnostics(target: object): ErrorDiagnostics | undefined {
  const nameProp = safeReadProperty(target, 'name')
  const stackProp = safeReadProperty(target, 'stack')
  const codeProp = safeReadProperty(target, 'code')

  const name =
    nameProp.present && typeof nameProp.value === 'string' && nameProp.value.length > 0
      ? nameProp.value
      : undefined
  const stack =
    stackProp.present && typeof stackProp.value === 'string' && stackProp.value.length > 0
      ? stackProp.value
      : undefined
  const originalCode =
    codeProp.present &&
    (typeof codeProp.value === 'string' ||
      (typeof codeProp.value === 'number' && Number.isFinite(codeProp.value)))
      ? codeProp.value
      : undefined

  if (name === undefined && stack === undefined && originalCode === undefined) {
    return undefined
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(originalCode !== undefined ? { originalCode } : {}),
  }
}

/**
 * Normalizes any `unknown` thrown value into a `GError` instance.
 *
 * - Existing `GError` instances are returned as-is (idempotent).
 * - Non-aggregate `Error` instances are wrapped directly via `cause: original`
 *   to preserve `instanceof` and throw-site stacks.
 * - `AggregateError`s and plain objects extract `message`, `cause`, aggregate
 *   members, and original diagnostics defensively without inferring `Code` from
 *   arbitrary `.code` values.
 * - Primitives, `null`, `undefined`, `symbol`, `bigint`, and `function`
 *   produce bounded `Unknown` `GError` instances.
 * - Cyclic references in `cause` chains are bounded with `activePath` tracking.
 */
/**
 * Normalizes up to `DEFAULT_MAX_ERRORS + 1` members from an iterable under a
 * shared node budget, stopping early (and closing iterators via `break`) and
 * marking primitive members with empty origin diagnostics (`{}`).
 */
export function normalizeAggregateMembers<T extends Error>(
  iterable: Iterable<unknown>,
  isGError: (candidate: unknown) => candidate is T,
  createGError: GErrorConstructorFn<T>,
  activePath: WeakSet<object> = new WeakSet(),
  depth = 0,
  budget: { remainingNodes: number } = { remainingNodes: DEFAULT_MAX_NODES },
): T[] | undefined {
  const aggregateErrors: T[] = []
  const maxMembers = DEFAULT_MAX_ERRORS + 1
  for (const member of iterable) {
    if (budget.remainingNodes <= 0) {
      break
    }
    if (typeof member === 'object' && member !== null && activePath.has(member)) {
      const cyclicMember = createGError('Unknown error (cyclic cause)', {
        code: Code.Unknown,
      })
      setGErrorMetadata(cyclicMember, { diagnostics: {} })
      aggregateErrors.push(cyclicMember)
    } else {
      const normalizedMember = normalizeToGError(
        member,
        isGError,
        createGError,
        activePath,
        depth + 1,
        budget,
      )
      if (typeof member !== 'object' || member === null) {
        setGErrorMetadata(normalizedMember, { diagnostics: {} })
      }
      aggregateErrors.push(normalizedMember)
    }
    if (aggregateErrors.length >= maxMembers || budget.remainingNodes <= 0) {
      break
    }
  }
  return aggregateErrors.length > 0 ? aggregateErrors : undefined
}

export function countValueNodes(value: unknown): number {
  if (value === null || typeof value !== 'object') {
    return 1
  }
  let count = 1
  if (Array.isArray(value)) {
    for (const item of value) {
      count += countValueNodes(item)
    }
  } else {
    for (const val of Object.values(value)) {
      count += countValueNodes(val)
    }
  }
  return count
}

function countGErrorJsonNodes(json: GErrorJSON): number {
  let count = 1
  if (json.cause !== undefined) {
    if (json.cause.kind === 'error') {
      count += countGErrorJsonNodes(json.cause.error)
    } else if (json.cause.kind === 'value') {
      count += countValueNodes(json.cause.value)
    } else {
      count += 1
    }
  }
  if (json.errors !== undefined) {
    for (const member of json.errors) {
      count += countGErrorJsonNodes(member)
    }
  }
  return count
}

export function isNativeError(value: unknown): value is Error {
  try {
    return typeof Error.isError === 'function' ? Error.isError(value) : value instanceof Error
  } catch {
    return false
  }
}

function isAggregateErrorInstance(value: unknown): value is AggregateError {
  try {
    return value instanceof AggregateError
  } catch {
    return false
  }
}

export function normalizeToGError<T extends Error>(
  value: unknown,
  isGError: (candidate: unknown) => candidate is T,
  createGError: GErrorConstructorFn<T>,
  activePath: WeakSet<object> = new WeakSet(),
  depth = 0,
  budget: { remainingNodes: number } = { remainingNodes: DEFAULT_MAX_NODES },
): T {
  if (isGError(value)) {
    return value
  }

  if (typeof value !== 'object' || value === null) {
    return createGError(primitiveToMessage(value), { code: Code.Unknown })
  }

  if (activePath.has(value)) {
    return createGError('Unknown error (cyclic cause)', { code: Code.Unknown })
  }

  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    return createGError('Unknown error (size-limit)', { code: Code.Unknown })
  }
  if (depth > DEFAULT_MAX_DEPTH) {
    return createGError('Unknown error (depth-limit)', { code: Code.Unknown })
  }

  activePath.add(value)
  try {
    const msgProp = safeReadProperty(value, 'message')
    let message: string
    if (msgProp.present && typeof msgProp.value === 'string') {
      message = msgProp.value
    } else if (msgProp.present && msgProp.value !== undefined) {
      message = primitiveToMessage(msgProp.value)
    } else if (isNativeError(value)) {
      const nameProp = safeReadProperty(value, 'name')
      message =
        nameProp.present && typeof nameProp.value === 'string' && nameProp.value.length > 0
          ? nameProp.value
          : 'Error'
    } else {
      message = 'Unknown error (object)'
    }

    if (isNativeError(value) && !isAggregateErrorInstance(value)) {
      const toJsonProp = safeReadProperty(value, 'toJSON')
      if (toJsonProp.present && typeof toJsonProp.value === 'function') {
        try {
          const rawSnapshot = toJsonProp.value.call(value, {
            diagnostics: 'include',
            overflow: 'throw',
          })
          const plainSnapshot = JSON.parse(JSON.stringify(rawSnapshot))
          const remainingBudget = budget.remainingNodes + 1
          const remainingDepth = Math.max(1, DEFAULT_MAX_DEPTH - depth)
          const bridged = deserializeGError(plainSnapshot, createGError, {
            maxNodes: remainingBudget,
            maxDepth: remainingDepth,
          })
          if (
            depth >= DEFAULT_MAX_DEPTH &&
            (plainSnapshot.cause !== undefined || plainSnapshot.errors !== undefined)
          ) {
            throw new RangeError('Bridged GError exceeds depth budget')
          }
          budget.remainingNodes -= Math.max(0, countGErrorJsonNodes(plainSnapshot) - 1)
          return bridged
        } catch {
          // Fall through to standard native-Error wrapping so GError.from() stays total
        }
      }
      const nameProp = safeReadProperty(value, 'name')
      let code: Code = Code.Unknown
      if (nameProp.present) {
        if (nameProp.value === 'AbortError') {
          code = Code.Cancelled
        } else if (nameProp.value === 'TimeoutError') {
          code = Code.DeadlineExceeded
        }
      }
      return createGError(message, { code, cause: value })
    }

    const diagnostics = extractDiagnostics(value)

    let hasCause = false
    let normalizedCause: unknown
    let omittedCause: GErrorMetadata['omittedCause']

    const causeProp = safeReadProperty(value, 'cause')
    if (causeProp.present) {
      hasCause = true
      if (
        typeof causeProp.value === 'object' &&
        causeProp.value !== null &&
        activePath.has(causeProp.value)
      ) {
        normalizedCause = createGError('Unknown error (cyclic cause)', { code: Code.Unknown })
        omittedCause = { kind: 'omitted', reason: 'cycle' }
      } else {
        normalizedCause = causeProp.value
      }
    }

    let aggregateErrors: T[] | undefined
    if (isAggregateErrorInstance(value)) {
      const errorsProp = safeReadProperty(value, 'errors')
      if (errorsProp.present && Array.isArray(errorsProp.value) && errorsProp.value.length > 0) {
        aggregateErrors = normalizeAggregateMembers(
          Array.prototype.values.call(errorsProp.value),
          isGError,
          createGError,
          activePath,
          depth,
          budget,
        )
      }
    }

    const gerror = createGError(
      message,
      hasCause ? { code: Code.Unknown, cause: normalizedCause } : { code: Code.Unknown },
    )

    if (diagnostics !== undefined || aggregateErrors !== undefined || omittedCause !== undefined) {
      setGErrorMetadata(gerror, {
        ...(diagnostics !== undefined ? { diagnostics } : {}),
        ...(aggregateErrors !== undefined ? { errors: aggregateErrors } : {}),
        ...(omittedCause !== undefined ? { omittedCause } : {}),
      })
    }

    return gerror
  } finally {
    activePath.delete(value)
  }
}
