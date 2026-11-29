export type LeviosaErrorCode =
  /** The request needs a wallet and none is set (`setSigner`). */
  | 'NO_SIGNER'
  /** The signer lacks a capability this action needs (e.g. EIP-7702 authorization). */
  | 'SIGNER_UNSUPPORTED'
  /** Sign-in (nonce → signature → verify) failed. */
  | 'AUTH_FAILED'
  /** The partner key (`apiKey`) is missing, unknown or revoked. A configuration error — not the user's. */
  | 'INVALID_API_KEY'
  /** The partner key is not allowed from this origin / app id. A configuration error. */
  | 'ORIGIN_NOT_ALLOWED'
  /** Too many requests. `details.retryAfterSec` says when to try again. */
  | 'RATE_LIMITED'
  /** The backend could not be reached or answered with a non-JSON error. */
  | 'NETWORK'
  /** The backend declined to quote — insufficient balance, below minimum, etc. The message is user-facing. */
  | 'QUOTE_FAILED'
  /** Submission or on-chain execution failed. */
  | 'EXECUTION_FAILED'
  /** The wallet rejected the signature request. Nothing was executed. */
  | 'USER_REJECTED'
  /** The confirm callback returned false. Nothing was signed. */
  | 'NOT_CONFIRMED'
  /** Blocked by the client-side policy passed to `new Leviosa({ policy })`. */
  | 'POLICY_BLOCKED'
  /** The reply has no executable action (an answer, or an unsupported card). */
  | 'NOT_EXECUTABLE'
  /**
   * The backend asked for a signature the wallet refuses on principle: an
   * EIP-7702 delegate, deposit target or claim contract outside the allowlist.
   * Nothing was signed. Treat it as a security event.
   */
  | 'UNSAFE_REQUEST'
  /** Status polling ran past its timeout; the SuperTx may still land. */
  | 'TIMEOUT'
  /** One API request took longer than `timeoutMs`. Nothing is implied about whether it ran — see `SUBMIT_UNKNOWN`. */
  | 'REQUEST_TIMEOUT'
  /** The API answered 5xx. `details.status` has the HTTP status. Safe to retry reads. */
  | 'SERVER_ERROR'
  /**
   * A submission was sent but no answer came back, even after retrying with
   * the same idempotency key. It may have gone through: do NOT re-run the
   * action — check `waitForSupertx`/the explorer, or retry `execute` with the
   * same action, which reuses the key and cannot submit twice.
   */
  | 'SUBMIT_UNKNOWN'
  /** The wallet failed for a reason other than the user rejecting (locked, disconnected, unsupported method). */
  | 'SIGNER_ERROR'
  /** The SDK was configured wrongly (bad `apiUrl`, a secret key in a client, …). A developer error. */
  | 'CONFIG'
  /** The call was cancelled through its `AbortSignal`. */
  | 'ABORTED';

export class LeviosaError extends Error {
  override readonly name = 'LeviosaError';
  constructor(
    readonly code: LeviosaErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function isLeviosaError(e: unknown, code?: LeviosaErrorCode): e is LeviosaError {
  return e instanceof LeviosaError && (code === undefined || e.code === code);
}

/**
 * Wallet libraries phrase a user rejection a dozen ways; this catches the
 * common ones. Deliberately narrow: a real wallet failure that merely mentions
 * "cancel" must not be reported as the user changing their mind.
 */
export function isUserRejection(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (code === 4001 || code === 'ACTION_REJECTED' || code === 'UserRejectedRequestError') return true;
  const name = (e as { name?: unknown })?.name;
  if (name === 'UserRejectedRequestError' || name === 'NotAllowedError') return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /\buser (rejected|denied|cancel(l)?ed)\b|rejected (the|this) (request|signature|transaction)|request (was )?(rejected|cancel(l)?ed) by (the )?user|cancel(l)?ed by (the )?user/i.test(msg);
}
