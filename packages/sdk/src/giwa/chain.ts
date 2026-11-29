import { defineChain } from 'viem';

/**
 * GIWA Sepolia — Dunamu's OP Stack L2, testnet only. The public mainnet is not
 * live, so this is the single chain the SDK targets.
 *
 * The chain runs a Prague-era EVM (its block headers carry `requestsHash`),
 * which is what makes the EIP-7702 execution path in {@link Eip7702RelayAdapter}
 * possible at all.
 */
export const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: ['https://sepolia-rpc.giwa.io'] },
  },
  blockExplorers: {
    default: {
      name: 'GIWA Sepolia Explorer',
      url: 'https://sepolia-explorer.giwa.io',
    },
  },
  contracts: {
    multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' },
  },
  testnet: true,
});

/**
 * Preconfirmation endpoint. Returns a receipt in ~200ms instead of waiting for
 * the 1s block, which is the difference between a chat that feels instant and
 * one that visibly stalls. It is a *preconfirmation*, not a finalised block —
 * only read from it, never treat its receipt as settled.
 */
export const GIWA_FLASHBLOCKS_RPC_URL = 'https://sepolia-rpc-flashblocks.giwa.io';

export const GIWA_SEPOLIA_CHAIN_ID = 91342 as const;

/** Canonical explorer deep links, so no caller has to string-concat a URL. */
export const explorer = {
  tx: (hash: string) => `${giwaSepolia.blockExplorers.default.url}/tx/${hash}`,
  address: (address: string) => `${giwaSepolia.blockExplorers.default.url}/address/${address}`,
  block: (block: bigint | number) => `${giwaSepolia.blockExplorers.default.url}/block/${block}`,
} as const;
