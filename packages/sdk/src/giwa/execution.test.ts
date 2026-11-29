import { describe, expect, it } from 'vitest';
import { decodeFunctionData, getAddress, hashTypedData, zeroAddress, type Hex, type SignedAuthorization } from 'viem';
import { leviosaDelegateAbi } from './abi.js';
import { loadDeployment, requireAddress, assertGiwaSepolia, DeploymentError } from './addresses.js';
import { assertAuthorization, batchTypedData, encodeExecute, ExecutionError, stepUpTypedData } from './execution.js';
import type { ExecutionPlan } from './planner.js';

const ACCOUNT = getAddress('0x1111111111111111111111111111111111111111');
const DELEGATE = getAddress('0x00000000000000000000000000000000000000a5');
const KRW = getAddress('0x00000000000000000000000000000000000000a3');

const MANIFEST = {
  chainId: 91342,
  krwOracle: '0x00000000000000000000000000000000000000a1',
  dojang: '0x00000000000000000000000000000000000000a2',
  krw: KRW,
  policyRegistry: '0x00000000000000000000000000000000000000a4',
  delegate: DELEGATE,
  uniswapV3Factory: '0x00000000000000000000000000000000000000a6',
  miniV3Manager: '0x00000000000000000000000000000000000000a7',
  weth9: '0x4200000000000000000000000000000000000006',
  poolFee: 3000,
  krwWethPool: '0x00000000000000000000000000000000000000a9',
  mweth: '0x00000000000000000000000000000000000000aa',
  mwbtc: '0x00000000000000000000000000000000000000ab',
  krwMwethPool: '0x00000000000000000000000000000000000000ac',
  krwMwbtcPool: '0x00000000000000000000000000000000000000ad',
};

const PLAN: ExecutionPlan = {
  planId: 'p',
  action: 'transfer',
  summary: '송금',
  steps: [{ label: '전송', to: KRW, value: 0n, data: '0xdeadbeef' }],
  assets: [KRW],
  maxOutflowKrw: 5_600n * 10n ** 18n,
  requires2fa: false,
  nonce: 3n,
  deadline: 1_800_000_000n,
};

describe('loadDeployment', () => {
  it('checksums every address', () => {
    const d = loadDeployment(MANIFEST);
    expect(d.weth9).toBe(getAddress('0x4200000000000000000000000000000000000006'));
    expect(d.chainId).toBe(91342);
    expect(d.poolFee).toBe(3000);
  });

  it('names the offending key when an address is malformed', () => {
    expect(() => loadDeployment({ ...MANIFEST, krw: 'not-an-address' })).toThrow(/krw/);
  });

  it('rejects a manifest with no chainId', () => {
    const { chainId, ...rest } = MANIFEST;
    void chainId;
    expect(() => loadDeployment(rest)).toThrow(DeploymentError);
  });

  it('rejects a non-object', () => {
    expect(() => loadDeployment(null)).toThrow(DeploymentError);
  });
});

describe('requireAddress', () => {
  it('names the contract that has not been deployed yet', () => {
    const d = loadDeployment({ ...MANIFEST, miniV3Manager: zeroAddress });
    expect(() => requireAddress(d, 'miniV3Manager')).toThrow(/miniV3Manager/);
  });

  it('returns a real address unchanged', () => {
    expect(requireAddress(loadDeployment(MANIFEST), 'krw')).toBe(KRW);
  });
});

describe('assertGiwaSepolia', () => {
  it('rejects a manifest from another chain', () => {
    expect(() => assertGiwaSepolia(loadDeployment({ ...MANIFEST, chainId: 8453 }))).toThrow(/91342/);
  });
});

describe('assertAuthorization', () => {
  const auth = (over: Partial<SignedAuthorization> = {}): SignedAuthorization =>
    ({
      chainId: 91342,
      address: DELEGATE,
      nonce: 0,
      r: '0x0',
      s: '0x0',
      yParity: 0,
      ...over,
    }) as SignedAuthorization;

  it('accepts an authorization scoped to GIWA and the right delegate', () => {
    expect(() => assertAuthorization(auth(), DELEGATE)).not.toThrow();
  });

  // chainId 0 is valid on every chain, which is exactly why it is refused.
  it('refuses a chain-agnostic authorization', () => {
    expect(() => assertAuthorization(auth({ chainId: 0 }), DELEGATE)).toThrow(ExecutionError);
    expect(() => assertAuthorization(auth({ chainId: 0 }), DELEGATE)).toThrow(/replayable/);
  });

  it('refuses an authorization pointing at some other contract', () => {
    const hostile = getAddress('0x0000000000000000000000000000000000000bad');
    expect(() => assertAuthorization(auth({ address: hostile }), DELEGATE)).toThrow(/expected/);
  });
});

describe('encodeExecute', () => {
  it('round-trips through the delegate ABI', () => {
    const data = encodeExecute(PLAN, '0xabcd');
    const decoded = decodeFunctionData({ abi: leviosaDelegateAbi, data });

    expect(decoded.functionName).toBe('execute');
    expect(decoded.args?.[0]).toEqual([{ to: KRW, value: 0n, data: '0xdeadbeef' }]);
    expect(decoded.args?.[1]).toEqual([KRW]);
    expect(decoded.args?.[2]).toBe(PLAN.maxOutflowKrw);
    expect(decoded.args?.[3]).toBe(3n);
    expect(decoded.args?.[4]).toBe(1_800_000_000n);
    expect(decoded.args?.[5]).toBe('0xabcd');
  });
});

describe('batchTypedData', () => {
  // Under 7702 the delegate's code runs with address(this) == the EOA, so its
  // domain separator resolves to the EOA, not the implementation.
  it('binds the domain to the user EOA, not the delegate implementation', () => {
    const typed = batchTypedData({ account: ACCOUNT, plan: PLAN });
    expect(typed.domain.verifyingContract).toBe(ACCOUNT);
    expect(typed.domain.chainId).toBe(91342);
    expect(typed.domain.name).toBe('LeviosaDelegate');
    expect(typed.primaryType).toBe('Batch');
  });

  it('signs the outflow ceiling along with the calls', () => {
    const typed = batchTypedData({ account: ACCOUNT, plan: PLAN });
    expect(typed.message.maxOutflowKrw).toBe(PLAN.maxOutflowKrw);
    expect(typed.types.Batch.map((f) => f.name)).toEqual([
      'calls',
      'assets',
      'maxOutflowKrw',
      'nonce',
      'deadline',
    ]);
  });
});

describe('stepUpTypedData', () => {
  it('is bound to the account domain and one digest', () => {
    const digest = `0x${'77'.repeat(32)}` as Hex;
    const a = hashTypedData(stepUpTypedData({ account: ACCOUNT, digest }));
    expect(hashTypedData(stepUpTypedData({ account: DELEGATE, digest }))).not.toBe(a);
    expect(hashTypedData(stepUpTypedData({ account: ACCOUNT, digest: `0x${'78'.repeat(32)}` }))).not.toBe(a);
  });
});
