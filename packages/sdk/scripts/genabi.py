import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "..", "contracts", "out"))
DEST = os.path.normpath(os.path.join(HERE, "..", "src", "giwa", "abi.ts"))

# (export name, artifact path, keep-predicate)
SPECS = [
    ("leviosaDelegateAbi", "LeviosaDelegate.sol/LeviosaDelegate.json", None),
    ("mockKrwAbi", "MockKRW.sol/MockKRW.json", {
        "function": {"name","symbol","decimals","totalSupply","balanceOf","allowance",
                     "approve","transfer","transferFrom","faucet","mint",
                     "FAUCET_AMOUNT","FAUCET_COOLDOWN","lastFaucetAt","nonces","permit"},
        "event": {"Transfer","Approval","FaucetDrip"},
        "error": None,
    }),
    ("mockDojangAbi", "MockDojang.sol/MockDojang.json", {
        "function": {"attest","revoke","tierOf","attestationOf","setIssuer","issuers",
                     "TIER_NONE","TIER_BASIC","TIER_VERIFIED","TIER_ENHANCED","owner"},
        "event": {"Attested","Revoked","IssuerSet"},
        "error": None,
    }),
    ("policyRegistryAbi", "PolicyRegistry.sol/PolicyRegistry.json", {
        "function": {"tierLimits","limitsOf","tierOf","valueInKrw","blacklisted",
                     "verifiedRecipient","allowedTarget","allowedSpender","targetAssets",
                     "attestation","oracle","MAX_OBSERVED_ASSETS","NATIVE"},
        "event": set(),
        "error": None,
    }),
    ("krwOracleAbi", "KrwOracle.sol/KrwOracle.json", {
        "function": {"valueInKrw","hasFeed","feeds","maxStaleness","setFeed","setFeeds"},
        "event": set(),
        "error": None,
    }),
    ("miniV3ManagerAbi", "MiniV3Manager.sol/MiniV3Manager.json", {
        "function": {"exactInputSingle","quoteExactInputSingle","addFullRangeLiquidity",
                     "FACTORY","uniswapV3SwapCallback","uniswapV3MintCallback"},
        "event": {"Swapped","LiquidityAdded"},
        "error": None,
    }),
]


def keep(item, filt):
    if filt is None:
        return item["type"] in ("function", "event", "error")
    t = item["type"]
    if t not in filt:
        return False
    allowed = filt[t]
    if allowed is None:      # keep all of this kind
        return True
    return item.get("name") in allowed


def render(node, indent=2):
    """Emit JSON with TS-friendly formatting."""
    return json.dumps(node, indent=indent, ensure_ascii=False)


parts = [
    "// GENERATED — do not edit by hand.",
    "// Source: packages/contracts/out/**, regenerate after changing the contracts.",
    "//",
    "// These are checked in as `as const` literals rather than imported from the",
    "// Foundry artifacts at runtime, so viem can infer argument and return types",
    "// and so the SDK has no dependency on the contracts package being built.",
    "",
]

for export_name, path, filt in SPECS:
    art = json.load(open(os.path.join(OUT, path)))
    abi = [i for i in art["abi"] if keep(i, filt)]
    abi.sort(key=lambda i: (i["type"], i.get("name", "")))
    contract = path.split("/")[-1].replace(".json", "")
    parts.append(f"/** ABI for `{contract}`. */")
    parts.append(f"export const {export_name} = {render(abi)} as const;")
    parts.append("")

open(DEST, "w").write("\n".join(parts))
print("wrote abi.ts")
for export_name, path, filt in SPECS:
    art = json.load(open(os.path.join(OUT, path)))
    n = len([i for i in art["abi"] if keep(i, filt)])
    print(f"  {export_name}: {n} members")
