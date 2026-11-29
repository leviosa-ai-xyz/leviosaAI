import { isHex, stringToHex } from 'viem';
import type { LocalAccount } from 'viem/accounts';
import type { Address, AuthorizationRequest, Hex, SignedAuthorization, TypedDataPayload } from './types.js';

/**
 * What Leviosa needs from a wallet. Keys never leave it — the client only ever
 * asks for signatures.
 *
 * - `signMessage` — sign-in (SIWE) and SuperTx hashes. A hex string is signed
 *   as raw bytes, anything else as UTF-8 text (`personal_sign` semantics).
 * - `signTypedData` — EIP-712 SuperTx payloads.
 * - `signAuthorization` — EIP-7702 delegation, needed the first time an account
 *   executes on a chain. Without it, first-time SuperTx execution fails with
 *   `SIGNER_UNSUPPORTED`.
 * - `signHash` — a raw secp256k1 signature over a 32-byte digest. Hyperliquid
 *   recovers the signer from this; without it, perp actions fall back to
 *   `signTypedData`, which works for most wallets but not for Privy embedded
 *   wallets.
 * - `sendTransaction` — a plain transaction, for the few steps that cannot go
 *   through a SuperTx: a deposit from HyperEVM (no EIP-7702 there) and Merkl
 *   claims. Returns the transaction hash.
 */
export interface LeviosaSigner {
  readonly address: Address;
  signMessage(message: string): Promise<Hex>;
  signTypedData(typed: TypedDataPayload): Promise<Hex>;
  signAuthorization?(request: AuthorizationRequest): Promise<SignedAuthorization>;
  signHash?(hash: Hex): Promise<Hex>;
  sendTransaction?(tx: TransactionRequest): Promise<Hex>;
}

export interface TransactionRequest {
  chainId: number;
  to: Address;
  data: Hex;
  value?: bigint;
}

function withoutDomainType(types: TypedDataPayload['types']) {
  // viem derives EIP712Domain from `domain` and rejects it when passed explicitly.
  const { EIP712Domain: _domain, ...rest } = types;
  void _domain;
  return rest;
}

/**
 * A viem `LocalAccount` (e.g. `privateKeyToAccount`) — servers, scripts, tests
 * and custodial backends.
 */
export function fromViemAccount(account: LocalAccount, options: { sendTransaction?: (tx: TransactionRequest) => Promise<Hex> } = {}): LeviosaSigner {
  return {
    sendTransaction: options.sendTransaction,
    address: account.address,
    signMessage: (message) => account.signMessage({ message: isHex(message) ? { raw: message } : message }),
    signTypedData: (typed) =>
      account.signTypedData({
        domain: typed.domain,
        types: withoutDomainType(typed.types),
        primaryType: typed.primaryType,
        message: typed.message,
      } as Parameters<LocalAccount['signTypedData']>[0]),
    signAuthorization: account.signAuthorization
      ? async (req) => {
          const signed = await account.signAuthorization!({ address: req.address, chainId: req.chainId, nonce: req.nonce });
          return { ...req, r: signed.r, s: signed.s, yParity: signed.yParity ?? 0, v: signed.v != null ? String(signed.v) : undefined };
        }
      : undefined,
    signHash: account.sign ? (hash) => account.sign!({ hash }) : undefined,
  };
}

/** Minimal EIP-1193 surface. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface Eip1193SignerOptions {
  /**
   * EIP-7702 authorization signing. Not part of EIP-1193 — wallets expose it
   * through their own SDK (Privy: `useSign7702Authorization`).
   */
  signAuthorization?: (request: AuthorizationRequest) => Promise<{ r: Hex; s: Hex; yParity: number | bigint; v?: number | bigint | string }>;
  /**
   * The RPC method that signs a raw digest, if the wallet has one. Privy
   * embedded wallets support `secp256k1_sign`. Leave unset for wallets that
   * don't; perp actions then use `eth_signTypedData_v4`.
   */
  rawSignMethod?: string;
}

/**
 * Any EIP-1193 provider — browser extensions, WalletConnect, and embedded
 * wallets such as Privy's (`await wallet.getEthereumProvider()`).
 */
export function fromEip1193(provider: Eip1193Provider, address: Address, options: Eip1193SignerOptions = {}): LeviosaSigner {
  const { signAuthorization, rawSignMethod } = options;
  return {
    address,
    signMessage: async (message) =>
      (await provider.request({ method: 'personal_sign', params: [isHex(message) ? message : stringToHex(message), address] })) as Hex,
    signTypedData: async (typed) =>
      (await provider.request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(typed)] })) as Hex,
    signAuthorization: signAuthorization
      ? async (req) => {
          const s = await signAuthorization(req);
          return { ...req, r: s.r, s: s.s, yParity: Number(s.yParity), v: s.v != null ? String(s.v) : undefined };
        }
      : undefined,
    signHash: rawSignMethod ? async (hash) => (await provider.request({ method: rawSignMethod, params: [hash] })) as Hex : undefined,
    sendTransaction: async (tx) => {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${tx.chainId.toString(16)}` }] });
      return (await provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: address, to: tx.to, data: tx.data, value: `0x${(tx.value ?? 0n).toString(16)}` }],
      })) as Hex;
    },
  };
}
