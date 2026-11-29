/**
 * `@leviosasdk/sdk/wallet` — self-custodial key handling: 2-of-3 Shamir key
 * shares (device / auth / password-encrypted recovery) and wallet binding.
 *
 * @experimental Unaudited. May change in any minor release.
 */
export {
  SHARE_COUNT,
  SHARE_THRESHOLD,
  MIN_RECOVERY_PASSWORD_LENGTH,
  RECOVERY_KDF_ITERATIONS,
  MIN_RECOVERY_KDF_ITERATIONS,
  MAX_RECOVERY_KDF_ITERATIONS,
  KeyShareError,
  createWallet,
  splitKey,
  combineShares,
  assertRecoveryPassword,
  encryptRecoveryShare,
  decryptRecoveryShare,
  walletBindingTypedData,
  isShare,
  type KeyShares,
  type RecoveryBlob,
} from './keyShares.js';
