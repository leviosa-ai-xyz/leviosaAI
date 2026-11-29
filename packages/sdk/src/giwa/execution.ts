import {
  encodeFunctionData,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
  type WalletClient,
} from 'viem';
import { leviosaDelegateAbi } from './abi.js';
import { GIWA_SEPOLIA_CHAIN_ID } from './chain.js';
import { toCalls, type ExecutionPlan } from './planner.js';

/**
 * The 23-byte delegation designator EIP-7702 writes into a delegated EOA:
 * `0xef0100` followed by the implementation address.
 */
const DESIGNATOR_PREFIX = '0xef0100';

export interface SubmitResult {
  txHash: Hex;
}

export interface DelegationStatus {
  delegated: boolean;
  /** Implementation the EOA currently points at, if any. */
  current?: Address;
}

/**
 * How a signed batch reaches the chain through the relayer path
 * (`LeviosaDelegate.execute`, relayer pays gas).
 */
export interface ExecutionAdapter {
  /** Reads whether the EOA already points at the delegate. */
  delegationStatus(account: Address): Promise<DelegationStatus>;

  /**
   * Installs the delegation. `authorization` is signed by the *user's* wallet;
   * the adapter only relays it.
   */
  ensureDelegated(account: Address, authorization?: SignedAuthorization): Promise<SubmitResult | null>;

  /**
   * Submits a batch the user has already signed. `stepUpSignature` is the
   * step-up key's co-signature over the batch digest, for plans that need 2FA.
   */
  submitBatch(account: Address, plan: ExecutionPlan, signature: Hex, stepUpSignature?: Hex): Promise<SubmitResult>;
}

export interface Eip7702RelayAdapterConfig {
  publicClient: PublicClient;
  /** Relayer wallet. It pays gas; it never holds user funds or user keys. */
  walletClient: WalletClient;
  relayer: Account;
  delegate: Address;
}

/**
 * Submits batches as type-0x04 transactions, with the relayer paying gas.
 *
 * The user's EOA is the `to` of every transaction: under 7702 the EOA runs the
 * delegate's code, so calling `execute` on the user's own address is calling the
 * delegate in the user's storage. The relayer is just a `msg.sender` that pays —
 * the signature inside the batch is what authorises it, which is why a hostile
 * relayer can drop a batch but cannot alter one.
 */
export class Eip7702RelayAdapter implements ExecutionAdapter {
  readonly #config: Eip7702RelayAdapterConfig;

  constructor(config: Eip7702RelayAdapterConfig) {
    this.#config = config;
  }

  async delegationStatus(account: Address): Promise<DelegationStatus> {
    const code = await this.#config.publicClient.getCode({ address: account });
    if (!code || code === '0x') return { delegated: false };
    if (!code.toLowerCase().startsWith(DESIGNATOR_PREFIX)) return { delegated: false };

    const current = `0x${code.slice(DESIGNATOR_PREFIX.length)}` as Address;
    return {
      delegated: current.toLowerCase() === this.#config.delegate.toLowerCase(),
      current,
    };
  }

  async ensureDelegated(
    account: Address,
    authorization?: SignedAuthorization,
  ): Promise<SubmitResult | null> {
    const status = await this.delegationStatus(account);
    if (status.delegated) return null;

    if (!authorization) {
      throw new ExecutionError(
        'NEEDS_AUTHORIZATION',
        `${account} is not delegated yet and no signed authorization was supplied.`,
      );
    }
    assertAuthorization(authorization, this.#config.delegate);

    // A bare delegation-installing transaction: no calldata, the whole point is
    // the authorization list.
    const txHash = await this.#config.walletClient.sendTransaction({
      account: this.#config.relayer,
      chain: this.#config.walletClient.chain ?? null,
      to: account,
      value: 0n,
      data: '0x',
      authorizationList: [authorization],
    });

    return { txHash };
  }

  async submitBatch(
    account: Address,
    plan: ExecutionPlan,
    signature: Hex,
    stepUpSignature?: Hex,
  ): Promise<SubmitResult> {
    const data = encodeExecute(plan, signature, stepUpSignature);

    const txHash = await this.#config.walletClient.sendTransaction({
      account: this.#config.relayer,
      chain: this.#config.walletClient.chain ?? null,
      to: account,
      value: 0n,
      data,
    });

    return { txHash };
  }
}

/** Calldata for `LeviosaDelegate.execute`. `stepUpSignature` is empty unless the plan needs 2FA. */
export function encodeExecute(plan: ExecutionPlan, signature: Hex, stepUpSignature: Hex = '0x'): Hex {
  return encodeFunctionData({
    abi: leviosaDelegateAbi,
    functionName: 'execute',
    args: [toCalls(plan), plan.assets, plan.maxOutflowKrw, plan.nonce, plan.deadline, signature, stepUpSignature],
  });
}

export type ExecutionErrorCode = 'NEEDS_AUTHORIZATION' | 'WRONG_CHAIN' | 'WRONG_DELEGATE';

export class ExecutionError extends Error {
  readonly code: ExecutionErrorCode;
  constructor(code: ExecutionErrorCode, message: string) {
    super(message);
    this.name = 'ExecutionError';
    this.code = code;
  }
}

/**
 * Rejects an authorization that would be replayable or that points somewhere
 * unexpected.
 *
 * `chainId: 0` is valid on *every* chain by design. For a delegation that is a
 * standing invitation to replay the same authorization on any other chain the
 * user touches, so it is refused outright rather than treated as a convenience.
 */
export function assertAuthorization(auth: SignedAuthorization, expectedDelegate: Address): void {
  if (auth.chainId !== GIWA_SEPOLIA_CHAIN_ID) {
    throw new ExecutionError(
      'WRONG_CHAIN',
      `Authorization must be scoped to GIWA Sepolia (${GIWA_SEPOLIA_CHAIN_ID}); got ${auth.chainId}. ` +
        'chainId 0 is replayable across chains and is never accepted.',
    );
  }
  if (auth.address.toLowerCase() !== expectedDelegate.toLowerCase()) {
    throw new ExecutionError(
      'WRONG_DELEGATE',
      `Authorization points at ${auth.address}, expected the audited delegate ${expectedDelegate}.`,
    );
  }
}

/**
 * EIP-712 payload for a batch.
 *
 * `verifyingContract` is the user's own EOA, not the delegate implementation:
 * under 7702 the delegate's code runs with `address(this)` equal to the EOA, so
 * that is what its domain separator resolves to. Signing against the
 * implementation address would produce a digest the contract rejects.
 */
export function batchTypedData(args: {
  account: Address;
  plan: ExecutionPlan;
  chainId?: number;
}) {
  const { account, plan } = args;
  return {
    domain: {
      name: 'LeviosaDelegate',
      version: '1',
      chainId: args.chainId ?? GIWA_SEPOLIA_CHAIN_ID,
      verifyingContract: account,
    },
    types: {
      Call: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
      ],
      Batch: [
        { name: 'calls', type: 'Call[]' },
        { name: 'assets', type: 'address[]' },
        { name: 'maxOutflowKrw', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Batch',
    message: {
      calls: toCalls(plan),
      assets: plan.assets,
      maxOutflowKrw: plan.maxOutflowKrw,
      nonce: plan.nonce,
      deadline: plan.deadline,
    },
  } as const;
}

/**
 * What the step-up key signs to approve one batch: `StepUp(bytes32 digest)`
 * under the *account's* delegate domain (the EOA is `verifyingContract` under
 * 7702). `digest` is the batch digest, so an approval is good for exactly one
 * batch.
 */
export function stepUpTypedData(args: { account: Address; digest: Hex; chainId?: number }) {
  return {
    domain: {
      name: 'LeviosaDelegate',
      version: '1',
      chainId: args.chainId ?? GIWA_SEPOLIA_CHAIN_ID,
      verifyingContract: args.account,
    },
    types: { StepUp: [{ name: 'digest', type: 'bytes32' }] },
    primaryType: 'StepUp',
    message: { digest: args.digest },
  } as const;
}
