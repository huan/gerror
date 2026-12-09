/**
 * Migration helper for `GErrorJSON` written before core gained `info`.
 *
 * Owns `upgradeJSON()`, which moves identity carried as a lone
 * `google.rpc.ErrorInfo` detail into `info`, node by node (`cause.error` and
 * `errors[]` included). It lives here, not in core, because recognizing a
 * valid `ErrorInfo` means decoding protobuf bytes, and core never does that.
 * The lifting rule itself is `liftErrorInfo()` in `details.ts`, shared with
 * `fromStatus()` so stored JSON and wire Status upgrade identically.
 */

import type { ErrorCause, GErrorJSON } from 'gerror'
import { HARD_CAP_MAX_DEPTH, HARD_CAP_MAX_NODES } from 'gerror/limits'

import { decodeErrorInfoDetail, liftErrorInfo } from './details.ts'

interface UpgradeBudget {
  remainingNodes: number
}

function upgradeNode(node: GErrorJSON, depth: number, budget: UpgradeBudget): GErrorJSON {
  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    throw new RangeError(`GErrorJSON exceeds maximum node budget (${HARD_CAP_MAX_NODES})`)
  }
  if (depth > HARD_CAP_MAX_DEPTH) {
    throw new RangeError(`GErrorJSON exceeds maximum depth (${HARD_CAP_MAX_DEPTH})`)
  }

  // A node that already has `info` is canonical; core rejects a second
  // identity in `details`, so leave it for `GError.fromJSON()` to report.
  const lifted =
    node.info === undefined
      ? liftErrorInfo(node.details, decodeErrorInfoDetail)
      : { details: node.details, info: node.info }

  let cause: ErrorCause | undefined = node.cause
  if (cause?.kind === 'error') {
    cause = { kind: 'error', error: upgradeNode(cause.error, depth + 1, budget) }
  }
  const errors = node.errors?.map((member) => upgradeNode(member, depth + 1, budget))

  return {
    ...node,
    details: [...lifted.details],
    ...(lifted.info !== undefined ? { info: lifted.info } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(errors !== undefined ? { errors } : {}),
  }
}

/**
 * Returns a copy of `json` in which every node without `info` whose `details`
 * hold exactly one valid `google.rpc.ErrorInfo` has that entry moved into
 * `info`. Nodes with zero or several `ErrorInfo` entries, or one that does
 * not decode or exceeds core's `info` limits, are copied unchanged. The input
 * is never mutated.
 *
 * Use it on `GErrorJSON` stored or received from a pre-`info` producer before
 * `GError.fromJSON()`, so callers can read `err.info` uniformly. It does not
 * validate `json` otherwise: `GError.fromJSON()` still does that.
 *
 * @throws {RangeError} When the tree exceeds the hard depth or node caps.
 */
export function upgradeJSON(json: GErrorJSON): GErrorJSON {
  return upgradeNode(json, 0, { remainingNodes: HARD_CAP_MAX_NODES })
}
