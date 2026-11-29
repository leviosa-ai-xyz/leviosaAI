// Regenerates src/giwa/abi.ts from the Foundry artifacts.
//
//   cd packages/contracts && forge build && cd ../sdk && node scripts/generate-abi.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../../contracts/out/', import.meta.url));
const TARGET = fileURLToPath(new URL('../src/giwa/abi.ts', import.meta.url));

/**
 * [export name, Solidity file, contract]. Order is the order in the file.
 * Foundry writes `out/<file>/<contract>.json` by file name alone, so the
 * contracts under `legacy/` (MiniV3Manager, LeviosaSavingsVault,
 * DojangTierAdapter, MockDojang) land here too: the tests and scripts that
 * import them are what get them compiled.
 */
const CONTRACTS = [
  ['leviosaDelegateAbi', 'LeviosaDelegate.sol', 'LeviosaDelegate'],
  ['mockKrwAbi', 'MockKRW.sol', 'MockKRW'],
  ['mockDojangAbi', 'MockDojang.sol', 'MockDojang'],
  ['policyRegistryAbi', 'PolicyRegistry.sol', 'PolicyRegistry'],
  ['krwOracleAbi', 'KrwOracle.sol', 'KrwOracle'],
  ['miniV3ManagerAbi', 'MiniV3Manager.sol', 'MiniV3Manager'],
  ['leviosaSavingsVaultAbi', 'LeviosaSavingsVault.sol', 'LeviosaSavingsVault'],
  ['dojangTierAdapterAbi', 'DojangTierAdapter.sol', 'DojangTierAdapter'],
  ['leviosaLaunchRouterAbi', 'LeviosaLaunchRouter.sol', 'LeviosaLaunchRouter'],
  ['leviosaFeeVaultAbi', 'LeviosaFeeVault.sol', 'LeviosaFeeVault'],
  ['sessionScopeAbi', 'SessionScope.sol', 'SessionScope'],
];

let src = `// GENERATED — do not edit by hand.
// Source: packages/contracts/out/**, regenerate after changing the contracts
// with \`node packages/sdk/scripts/generate-abi.mjs\`.
//
// These are checked in as \`as const\` literals rather than imported from the
// Foundry artifacts at runtime, so viem can infer argument and return types
// and so the SDK has no dependency on the contracts package being built.
`;
for (const [name, file, contract] of CONTRACTS) {
  const { abi } = JSON.parse(readFileSync(`${OUT}${file}/${contract}.json`, 'utf8'));
  src += `\n/** ABI for \`${contract}\`. */\nexport const ${name} = ${JSON.stringify(abi, null, 2)} as const;\n`;
}
writeFileSync(TARGET, src);
console.log(`wrote ${CONTRACTS.length} ABIs to src/giwa/abi.ts`);
