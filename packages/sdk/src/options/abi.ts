import { parseAbi } from 'viem';

export const positionManagerAbi = parseAbi([
  'function createOpenPosition(uint16 underlyingAssetIndex, uint8 length, bool[4] isBuys, bytes32[4] optionIds, bool[4] isCalls, uint256 minSize, address[] path, uint256 amountIn, uint256 minOutWhenSwap, address leadTrader) payable returns (bytes32)',
  'function createClosePosition(uint16 underlyingAssetIndex, uint256 optionTokenId, uint256 size, address[] path, uint256 minAmountOut, uint256 minOutWhenSwap, bool withdrawNAT) payable returns (bytes32)',
  'function executionFee() view returns (uint256)',
  'function openPositionRequests(bytes32 key) view returns (address account, uint16 underlyingAssetIndex, uint40 expiry, uint256 optionTokenId, uint256 minSize, uint256 amountIn, uint256 minOutWhenSwap, bool isDepositedInNAT, uint40 blockTime, uint8 status, uint256 sizeOut, uint256 executionPrice, uint40 processBlockTime, uint256 amountOut)',
  'function closePositionRequests(bytes32 key) view returns (address account, uint16 underlyingAssetIndex, uint40 expiry, uint256 optionTokenId, uint256 size, uint256 minAmountOut, uint256 minOutWhenSwap, bool withdrawNAT, uint40 blockTime, uint8 status, uint256 amountOut, uint256 executionPrice, uint40 processBlockTime)',
  'event GenerateRequestKey(address indexed account, bytes32 indexed key, bool indexed isOpen)',
]);

export const settleManagerAbi = parseAbi([
  'function settlePosition(address[] path, uint16 underlyingAssetIndex, uint256 optionTokenId, uint256 minOutWhenSwap, bool withdrawNAT)',
]);

export const optionsTokenAbi = parseAbi([
  'function tokensByAccount(address account) view returns (uint256[])',
  'function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])',
  'function isApprovedForAll(address account, address operator) view returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
]);

export const usdcFaucetAbi = parseAbi([
  'function claim()',
  'function dispenseAmount() view returns (uint256)',
  'function cooldown() view returns (uint256)',
  'function lastClaimAt(address account) view returns (uint256)',
]);
