# Leviosa

Leviosa is an AI trading wallet for [GIWA](https://docs.giwa.io). Users buy, sell and set automated orders across GIWA's launchpads and DEXes by saying what they want, in Korean or English, by text or voice. The AI only fills a typed intent; moving funds is controlled on-chain by an EIP-7702 policy wallet with KRW limits, a venue allowlist and the user's signature.

- Live app: [leviosaai.com](https://leviosaai.com)
- Whitepaper: [leviosaai.com/paper](https://leviosaai.com/paper)
- Security review: [leviosaai.com/audit](https://leviosaai.com/audit)
- Developer docs: [leviosaai.com/developers](https://leviosaai.com/developers)
- npm: [`@leviosasdk/sdk`](https://www.npmjs.com/package/@leviosasdk/sdk), installed with `npm i @leviosasdk/sdk viem`

This repository holds the smart contracts and the TypeScript SDK. The Leviosa server and apps are not part of it.

## Layout

| Path | What it is |
|---|---|
| [`packages/contracts`](packages/contracts) | Solidity contracts (Foundry): the EIP-7702 policy wallet, the venue-allowlisted launch router, the fee vault, the policy contracts and the venue adapters, with unit and fork tests |
| [`packages/sdk`](packages/sdk) | `@leviosasdk/sdk`: launchpad markets, quotes and orders, the GIWA intent and policy types, key shares for self-custody, and React hooks. See its [README](packages/sdk/README.md) |

## How a trade is enforced

```
user sentence ──▶ AI fills a typed intent (one of 23 actions)
                    │  addresses, calldata and minimum output come from code and on-chain reads
                    ▼
               user signs once
                    ▼
  LeviosaDelegate (EIP-7702 on the user's EOA)
    · KRW per-trade and daily limits (PolicyRegistry + KrwOracle)
    · session keys, at most 30 days, with their own limits (SessionScope)
    · TOTP step-up above a threshold
                    ▼
  LeviosaLaunchRouter
    · only allowlisted venues and functions, recipient arguments checked on-chain
    · platform fee taken in the same transaction, hard-capped at 3% (0.03% today)
    · minimum output checked in the wallet
                    ▼
  18 GIWA launchpads and DEXes (bonding curves, V2/V3/V4 pools; two adapters)
```

Fees go to `LeviosaFeeVault`, which pays referral shares through server-signed running totals with a capped payout window.

## Deployed contracts (GIWA Sepolia, chain ID 91342)

All are source-verified on the [GIWA Sepolia explorer](https://sepolia-explorer.giwa.io).

| Contract | Address |
|---|---|
| LeviosaDelegate | [`0x3b091A05Ce72EF813f1d2C4EcbA98b4C77deD611`](https://sepolia-explorer.giwa.io/address/0x3b091A05Ce72EF813f1d2C4EcbA98b4C77deD611) |
| LeviosaLaunchRouter | [`0x1bca49D0bf659042bBc7Cd708910bf1BF6261482`](https://sepolia-explorer.giwa.io/address/0x1bca49D0bf659042bBc7Cd708910bf1BF6261482) |
| LeviosaFeeVault | [`0x982731EABa07Dc52e8F691F7bab4F89eD5B2F4FA`](https://sepolia-explorer.giwa.io/address/0x982731EABa07Dc52e8F691F7bab4F89eD5B2F4FA) |
| PolicyRegistry | [`0x16f48e259861cA5a47E98B9f2D547778C6e32E91`](https://sepolia-explorer.giwa.io/address/0x16f48e259861cA5a47E98B9f2D547778C6e32E91) |
| KrwOracle | [`0x98E17589cF6ddD383F8841DE5571DcC2c009bb43`](https://sepolia-explorer.giwa.io/address/0x98E17589cF6ddD383F8841DE5571DcC2c009bb43) |
| SessionScope | [`0x74A8f72CC652f84F5273969cD87c2a2307cCac72`](https://sepolia-explorer.giwa.io/address/0x74A8f72CC652f84F5273969cD87c2a2307cCac72) |
| LeviosaInfinityAdapter | [`0x44c71EEEfEF234499145D29A529328FC5c58195d`](https://sepolia-explorer.giwa.io/address/0x44c71EEEfEF234499145D29A529328FC5c58195d) |
| LeviosaAmmoraAdapter | [`0xB7a16F10C99Ed3f8C443D2127661B7558C23F477`](https://sepolia-explorer.giwa.io/address/0xB7a16F10C99Ed3f8C443D2127661B7558C23F477) |
| DojangTierAdapter | [`0x1accBF3AE505b1d4BD72C7ee57765bE585A9c2F5`](https://sepolia-explorer.giwa.io/address/0x1accBF3AE505b1d4BD72C7ee57765bE585A9c2F5) |
| LeviosaSavingsVault (earlier module, not used by the app) | [`0x32578Fb0Bed706D62FC619A08a01F4B1df6e05e2`](https://sepolia-explorer.giwa.io/address/0x32578Fb0Bed706D62FC619A08a01F4B1df6e05e2) |

Every address, including each launchpad's contracts, is in [`packages/contracts/deployments`](packages/contracts/deployments).

## Build and test

Contracts need [Foundry](https://book.getfoundry.sh):

```sh
git clone --recurse-submodules https://github.com/leviosa-ai-xyz/leviosaAI.git
cd leviosaAI/packages/contracts
forge build
forge test            # unit tests; fork tests skip unless forked
```

Fork tests run against the live launchpads. Copy `.env.example` to `.env`, set `GIWA_RPC_URL`, then:

```sh
forge test --match-path 'test/fork/*' --fork-url "$GIWA_RPC_URL"
```

The SDK needs Node 20+:

```sh
cd packages/sdk
npm install
npm run typecheck
npm test
npm run build
```

## Security

The contracts have had an AI-assisted security review (0 critical, 0 high, 2 medium, 7 low, all fixed and redeployed); they have not yet been audited by a firm. They run on GIWA Sepolia testnet only. See [leviosaai.com/audit](https://leviosaai.com/audit) and the stated limitations in the [whitepaper](https://leviosaai.com/paper).

To report a vulnerability, email leviosaai1993@gmail.com rather than opening a public issue.

## License

[MIT](LICENSE)
