/**
 * Public entry point for `gerror-connect`.
 *
 * Exports `toConnectError` and `fromConnectError` for ConnectRPC v2
 * interoperability without coupling `gerror` core to ConnectRPC.
 */

export {
  type ConnectErrorOptions,
  type FromConnectErrorOptions,
  fromConnectError,
  toConnectError,
} from './connect-error.ts'
