import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  KeyShareError,
  combineShares,
  createWallet,
  decryptRecoveryShare,
  encryptRecoveryShare,
  MIN_RECOVERY_KDF_ITERATIONS,
  isShare,
  splitKey,
  walletBindingTypedData,
} from './keyShares.js';

// Fewer PBKDF2 rounds in tests; the production default is 600k.
/** The lowest count the module accepts — keeps the suite fast. */
const FAST = MIN_RECOVERY_KDF_ITERATIONS;

describe('key shares (2-of-3)', () => {
  it('any two of the three shares rebuild the key', async () => {
    const { privateKey, address, shares } = await createWallet();
    for (const [a, b] of [
      [shares.device, shares.auth],
      [shares.auth, shares.recovery],
      [shares.device, shares.recovery],
    ] as const) {
      expect(await combineShares(a, b, address)).toBe(privateKey);
    }
    expect([shares.device, shares.auth, shares.recovery].every(isShare)).toBe(true);
  });

  it('one share alone reveals nothing usable: combining it with itself fails', async () => {
    const { address, shares } = await createWallet();
    await expect(combineShares(shares.auth, shares.auth, address)).rejects.toBeInstanceOf(KeyShareError);
  });

  it('shares from different splits never combine into the account — the address check catches it', async () => {
    const { privateKey, address, shares } = await createWallet();
    const resplit = await splitKey(privateKey);
    expect(resplit.device).not.toBe(shares.device);
    // The lost device's old share + the new auth share: must not silently yield a key.
    await expect(combineShares(shares.device, resplit.auth, address)).rejects.toMatchObject({ code: 'ADDRESS_MISMATCH' });
    // The new pair works.
    expect(await combineShares(resplit.device, resplit.auth, address)).toBe(privateKey);
  });

  it('rejects the right shares for the wrong account', async () => {
    const one = await createWallet();
    const other = await createWallet();
    await expect(combineShares(one.shares.device, one.shares.auth, other.address)).rejects.toMatchObject({ code: 'ADDRESS_MISMATCH' });
  });
});

describe('recovery share encryption', () => {
  it('round-trips under the password, bound to the address', async () => {
    const { address, shares } = await createWallet();
    const blob = await encryptRecoveryShare(shares.recovery, 'correct horse', address, FAST);
    expect(JSON.stringify(blob)).not.toContain(shares.recovery);
    expect(await decryptRecoveryShare(blob, 'correct horse', address)).toBe(shares.recovery);
  });

  it('a wrong password or a blob moved to another account fails', async () => {
    const { address, shares } = await createWallet();
    const other = (await createWallet()).address;
    const blob = await encryptRecoveryShare(shares.recovery, 'correct horse', address, FAST);
    await expect(decryptRecoveryShare(blob, 'wrong horse!', address)).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    await expect(decryptRecoveryShare(blob, 'correct horse', other)).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
  });

  it('refuses a short password', async () => {
    const { address, shares } = await createWallet();
    await expect(encryptRecoveryShare(shares.recovery, '1234567', address, FAST)).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
  });

  it('refuses a recovery blob whose KDF cost was tampered with', async () => {
    const { address, shares } = await createWallet();
    const blob = await encryptRecoveryShare(shares.recovery, 'correct horse', address, FAST);
    await expect(decryptRecoveryShare({ ...blob, iterations: 1 }, 'correct horse', address)).rejects.toMatchObject({ code: 'BAD_SHARE' });
    await expect(decryptRecoveryShare({ ...blob, iterations: 1e9 }, 'correct horse', address)).rejects.toMatchObject({ code: 'BAD_SHARE' });
  });
});

describe('wallet binding', () => {
  it('is signed by the new key and recovers to its address', async () => {
    const { privateKey, address } = await createWallet();
    const typed = walletBindingTypedData({ subject: 'kakao:abc', address, action: 'create', shareVersion: 0, issuedAt: 1, chainId: 91342 });
    const signature = await privateKeyToAccount(privateKey).signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(address);
  });
});
