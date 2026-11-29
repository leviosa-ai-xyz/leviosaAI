import { combine, split } from 'shamir-secret-sharing';
import { bytesToHex, hexToBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

/**
 * A self-custodial wallet whose key is never stored whole — anywhere.
 *
 * The same shape Privy uses: the private key is generated on the user's device,
 * split with Shamir's Secret Sharing into three shares, any two of which
 * reconstruct it:
 *
 *   ① device   — stays in the browser (IndexedDB, wrapped by a non-extractable key)
 *   ② auth     — held by the Leviosa server, released only to a session that
 *                passed Kakao login
 *   ③ recovery — encrypted *on the device* with a password only the user knows;
 *                the server stores the ciphertext and cannot open it
 *
 * Normal login is ① + ②. A new or lost device is ② + ③ (the password), after
 * which the key is re-split so the lost device share stops counting. The server
 * alone holds ② and a ciphertext of ③, so it can never rebuild the key; a
 * stolen device alone holds only ①.
 *
 * Splitting uses Privy's audited, zero-dependency `shamir-secret-sharing`.
 */

export const SHARE_COUNT = 3;
export const SHARE_THRESHOLD = 2;
/** Below this, an offline guess against a leaked recovery ciphertext gets cheap. */
export const MIN_RECOVERY_PASSWORD_LENGTH = 8;
/** OWASP (2023) figure for PBKDF2-HMAC-SHA256. */
export const RECOVERY_KDF_ITERATIONS = 600_000;
/** Accepted range on decrypt: the blob comes back from the server and must not weaken or stall the KDF. */
export const MIN_RECOVERY_KDF_ITERATIONS = 100_000;
export const MAX_RECOVERY_KDF_ITERATIONS = 5_000_000;

export interface KeyShares {
  device: string;
  auth: string;
  recovery: string;
}

export class KeyShareError extends Error {
  readonly code: 'WRONG_PASSWORD' | 'WEAK_PASSWORD' | 'BAD_SHARE' | 'ADDRESS_MISMATCH';
  constructor(code: KeyShareError['code'], message: string) {
    super(message);
    this.name = 'KeyShareError';
    this.code = code;
  }
}

// btoa/atob rather than Buffer: this runs in the browser as well as in Node.
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** A fresh key, split. The caller keeps `privateKey` in memory only. */
export async function createWallet(): Promise<{ privateKey: Hex; address: Address; shares: KeyShares }> {
  const privateKey = generatePrivateKey();
  return { privateKey, address: privateKeyToAccount(privateKey).address, shares: await splitKey(privateKey) };
}

/** Three shares of `privateKey`, any two of which rebuild it. Each call yields unrelated shares. */
export async function splitKey(privateKey: Hex): Promise<KeyShares> {
  const [device, auth, recovery] = await split(hexToBytes(privateKey), SHARE_COUNT, SHARE_THRESHOLD);
  return { device: b64(device!), auth: b64(auth!), recovery: b64(recovery!) };
}

/**
 * Rebuilds the key from two shares and checks it against the account it must
 * belong to. Shamir has no integrity of its own — two shares from different
 * splits combine into a valid-looking wrong key — so the address check is what
 * turns a stale or tampered share into an error instead of a stranger's wallet.
 */
export async function combineShares(a: string, b: string, expected: Address): Promise<Hex> {
  let secret: Uint8Array;
  try {
    secret = await combine([unb64(a), unb64(b)]);
  } catch {
    throw new KeyShareError('BAD_SHARE', 'the key shares could not be combined');
  }
  if (secret.length !== 32) throw new KeyShareError('BAD_SHARE', 'the key shares do not form a private key');
  const privateKey = bytesToHex(secret);
  let address: Address;
  try {
    address = privateKeyToAccount(privateKey).address;
  } catch {
    throw new KeyShareError('BAD_SHARE', 'the key shares do not form a private key');
  } finally {
    secret.fill(0);
  }
  if (address.toLowerCase() !== expected.toLowerCase()) {
    throw new KeyShareError('ADDRESS_MISMATCH', 'the key shares belong to a different account');
  }
  return privateKey;
}

// --- recovery share, encrypted under the user's password ---------------------------

export interface RecoveryBlob {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  /** base64 */
  salt: string;
  /** base64 */
  iv: string;
  /** base64, AES-256-GCM, bound to the wallet address as associated data. */
  ciphertext: string;
}

async function passwordKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function assertRecoveryPassword(password: string): void {
  if (password.normalize('NFKC').length < MIN_RECOVERY_PASSWORD_LENGTH) {
    throw new KeyShareError('WEAK_PASSWORD', `the recovery password needs at least ${MIN_RECOVERY_PASSWORD_LENGTH} characters`);
  }
}

/** Encrypts the recovery share on the device. The password never leaves it. */
export async function encryptRecoveryShare(
  share: string,
  password: string,
  address: Address,
  iterations = RECOVERY_KDF_ITERATIONS,
): Promise<RecoveryBlob> {
  assertRecoveryPassword(password);
  if (!Number.isInteger(iterations) || iterations < MIN_RECOVERY_KDF_ITERATIONS || iterations > MAX_RECOVERY_KDF_ITERATIONS) {
    throw new KeyShareError('BAD_SHARE', `KDF iterations must be between ${MIN_RECOVERY_KDF_ITERATIONS} and ${MAX_RECOVERY_KDF_ITERATIONS}`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordKey(password, salt, iterations);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(address.toLowerCase()) },
    key,
    new TextEncoder().encode(share),
  );
  return { v: 1, kdf: 'PBKDF2-SHA256', iterations, salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) };
}

export async function decryptRecoveryShare(blob: RecoveryBlob, password: string, address: Address): Promise<string> {
  if (blob.v !== 1 || blob.kdf !== 'PBKDF2-SHA256') throw new KeyShareError('BAD_SHARE', 'unknown recovery format');
  // The iteration count comes back from the server: bound it, so a hostile or
  // corrupted value can neither weaken the KDF nor freeze the device.
  if (!Number.isInteger(blob.iterations) || blob.iterations < MIN_RECOVERY_KDF_ITERATIONS || blob.iterations > MAX_RECOVERY_KDF_ITERATIONS) {
    throw new KeyShareError('BAD_SHARE', 'recovery data has an out-of-range KDF setting');
  }
  const key = await passwordKey(password, unb64(blob.salt), blob.iterations);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(blob.iv), additionalData: new TextEncoder().encode(address.toLowerCase()) },
      key,
      unb64(blob.ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new KeyShareError('WRONG_PASSWORD', 'the recovery password is not correct');
  }
}

// --- binding a wallet to a login ---------------------------------------------------

/**
 * What the new key signs when its shares are registered or rotated: proof the
 * client holds the key for `address`, bound to the login (`subject`), the share
 * version it replaces, and a fresh timestamp.
 */
export function walletBindingTypedData(args: {
  subject: string;
  address: Address;
  /** `backup`: the recovery share is uploaded later, once the user sets a password. */
  action: 'create' | 'rotate' | 'backup';
  shareVersion: number;
  issuedAt: number;
  chainId: number;
}) {
  return {
    domain: { name: 'Leviosa Wallet', version: '1', chainId: args.chainId },
    types: {
      WalletBinding: [
        { name: 'subject', type: 'string' },
        { name: 'account', type: 'address' },
        { name: 'action', type: 'string' },
        { name: 'shareVersion', type: 'uint256' },
        { name: 'issuedAt', type: 'uint256' },
      ],
    },
    primaryType: 'WalletBinding',
    message: {
      subject: args.subject,
      account: args.address,
      action: args.action,
      shareVersion: BigInt(args.shareVersion),
      issuedAt: BigInt(args.issuedAt),
    },
  } as const;
}

/** A share of a 32-byte key is 33 bytes: exactly 44 base64 characters, no padding. */
export function isShare(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9+/]{44}$/.test(value);
}
