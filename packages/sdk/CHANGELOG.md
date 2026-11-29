# Changelog

`@leviosasdk/sdk` follows semantic versioning. While the version is `0.x`, a minor
release (0.**y**.0) may contain breaking changes and says so here; patch
releases never do. `@leviosasdk/sdk/giwa` and `@leviosasdk/sdk/wallet` are marked
experimental (testnet, unaudited) and may change in any minor release.

## 0.2.1 — 2026-11-29

- README leads with GIWA: the launchpad quick start comes first, the API client second.
- First public release on npm as `@leviosasdk/sdk`, under MIT. Tests are no longer shipped in the package.

## 0.2.0

### Added

- `@leviosasdk/sdk/launchpad`: market reads, quotes, batches and discovery for every
  GIWA launchpad, with the platform fee taken through `LeviosaLaunchRouter`.
- `@leviosasdk/sdk/giwa`: the `launch_buy`, `launch_sell`, `launch_analyze` and
  `launch_discover` intents, the `token`, `launchpad` and `percent` slots, and
  `ExecutionPlan.launch`.
- `readLaunchBatch` and `batchMatchesTrade`: read a launch batch back from its
  calldata, so a wallet can refuse one that disagrees with the numbers it shows.

### Removed

- `@leviosasdk/sdk/giwa`: the ERC-4337 path. `LeviosaDelegate` no longer has
  `validateUserOp`, `executeUserOp` or `ENTRY_POINT`, and `LeviosaPaymaster` is
  gone, so `leviosaPaymasterAbi`, `ENTRY_POINT_V08`, `EIP7702_INIT_CODE`,
  `DEFAULT_USEROP_GAS`, `buildUserOp`, `encodeUserOpCallData`, `packUint128Pair`,
  `paymasterDataPrefix`, `paymasterHash`, `userOpTypedData`, `userOpHash`,
  `isEip7702InitCode`, `combineSignatures`, `serializeUserOp`,
  `deserializeUserOp`, `PackedUserOperation`, `UserOpGas` and the manifest's
  `entryPoint` / `paymaster` keys are removed. `stepUpTypedData` stays, exported
  from the relayer helpers.
- `policyRegistryAbi`: `attestation` and `setAttestation` are replaced by a tier
  map, `setTier(account, tier)` and `TierSet`. `tierOf` reads the same.

### Fixed

- `createIntentParser({ provider: 'claude' })` failed on every request to
  `claude-opus-5-5`, its default model, which rejects `thinking: disabled` and a
  forced `tool_choice` with a 400. The parser fell back without a visible error.
  It now uses structured outputs and opts into server-side fallback.

## 0.2.0 — 2026-10-09

### Breaking

- `apiUrl` is now an **origin** and optional: it defaults to
  `LEVIOSA_API_URL` (`https://sdk-api.leviosaai.com`). A URL ending in `/api`,
  or one that is not http(s), throws `CONFIG`.
- `apiKey` must be a publishable key (`pk_live_…` / `pk_test_…`); anything
  else throws `CONFIG` (previously only a leading `sk_` was refused, as `AUTH_FAILED`).
- A wallet failure that is not a user rejection is now `SIGNER_ERROR` instead
  of being rethrown raw; HTTP 5xx is `SERVER_ERROR` instead of being returned as data.
- `ActionStatus` gains `'unknown'` (see `SUBMIT_UNKNOWN`).
- `@leviosasdk/sdk/giwa`: `createIntentParser` throws `BrowserKeyError` in a
  browser unless `dangerouslyAllowBrowser` is set; `LeviosaDelegate.execute`
  takes a step-up co-signature (`encodeExecute(plan, sig, stepUpSig?)`).

### Added

- Idempotent submissions: every fund-moving submission carries an
  `Idempotency-Key` per action; lost answers are retried with the same key and
  a final miss is `SUBMIT_UNKNOWN` (re-running the action is safe).
- `timeoutMs` (default 30 s) and `retries` (default 2, backoff honouring
  `Retry-After`, including HTTP-date values) on every client.
- `AbortSignal` support for sign-in, quotes, submissions, polling and reads
  (`balances`, `positions`, `merklClaimable` take `{ signal }`).
- Error codes `CONFIG`, `SIGNER_ERROR`, `SERVER_ERROR`, `REQUEST_TIMEOUT`, `SUBMIT_UNKNOWN`.
- `Conversation.dispose()`; the React hook calls it on unmount.
- `useLeviosaClient` recreates the client when `apiUrl`, `apiKey`, `policy`… change,
  and applies `locale` in place.
- `@leviosasdk/sdk/giwa`: ERC-4337 v0.8 user operations (`userOpTypedData`,
  `paymasterHash`, `stepUpTypedData`…), exchange deposits, savings, Upbit
  deposit-address registration; default Claude model `claude-opus-5-5`;
  `MissingKeyError` exported; Gemini key sent in a header instead of the URL.
- `@leviosasdk/sdk/wallet`: 2-of-3 Shamir key shares, password-encrypted
  recovery (PBKDF2-SHA256, iteration count bounded on decrypt), wallet binding.

### Fixed

- `isUserRejection` no longer treats any message containing "cancel" as a rejection.
- `merklClaimable` no longer returns an error body as data.

## 0.1.0

Initial release.
