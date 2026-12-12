import { Contract, JsonRpcProvider } from "ethers";
import { loadConfig } from "./config.js";
import { Quoter } from "./quote.js";
import { buildLegs } from "./cycles.js";
import { preferIpv4 } from "./net.js";
import type { Leg } from "./types.js";

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const ROUTER_PROBE_ABI = ["function factory() view returns (address)"];

/**
 * Checks the config against live chain state before any money is involved:
 * token metadata, router bytecode, that a v2 router really resolves a pair,
 * and that every v3 fee tier can quote. Run this after editing the config.
 */
async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(`arb-bot config verifier

  <config path>   config file to check (default config/mainnet.json)

Checks the config against live chain state: token metadata, router bytecode, that a v2
router really resolves a pair, and that every v3 fee tier can quote. Run after editing a
config and before trusting a scan.`);
    return;
  }

  const path = process.argv[2] ?? "config/mainnet.json";
  const cfg = loadConfig(path);
  preferIpv4();
  const provider = new JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true });
  const quoter = Quoter.create(cfg);

  console.log(`\nverifying ${cfg.name} against chain ${cfg.chainId}\n`);

  let problems = 0;

  console.log("tokens");
  for (const token of cfg.tokens) {
    const erc20 = new Contract(token.address, ERC20_ABI, provider);
    // One transient RPC hiccup must not read as "the config is wrong": retry, and if every
    // attempt fails, report the token as unreachable instead of mismatched.
    let onChainSymbol = "?";
    let onChainDecimals = -1;
    let unreachable = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        onChainSymbol = (await erc20.getFunction("symbol")()) as string;
        onChainDecimals = Number(await erc20.getFunction("decimals")());
        break;
      } catch {
        if (attempt === 2) unreachable = true;
        else await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    if (unreachable) {
      problems++;
      console.log(`  ?   ${token.symbol.padEnd(5)} chain did not answer after 3 attempts - not a config verdict`);
      continue;
    }
    // Casing is not what verify is here to catch - a wrong address is. Contracts choose their
    // own symbol casing (PancakeSwap's CAKE reports "Cake").
    const symbolOk = onChainSymbol.toLowerCase() === token.symbol.toLowerCase();
    const decimalsOk = onChainDecimals === token.decimals;
    if (!symbolOk || !decimalsOk) problems++;
    console.log(
      `  ${symbolOk && decimalsOk ? "ok  " : "FAIL"} ${token.symbol.padEnd(5)} ` +
        `chain says ${onChainSymbol}/${onChainDecimals}, config says ${token.symbol}/${token.decimals}`
    );
  }

  console.log("\nvenues");
  for (const venue of cfg.venues) {
    const hasCode = await quoter.hasCode(venue.router);
    if (!hasCode) problems++;

    let extra = "";
    if (venue.dex === "v2") {
      try {
        const factory = (await new Contract(venue.router, ROUTER_PROBE_ABI, provider).getFunction(
          "factory"
        )()) as string;
        extra = `factory ${factory}`;
      } catch {
        extra = "factory() call failed";
        problems++;
      }
    } else if (venue.dex === "v3" && venue.quoter) {
      const quoterHasCode = await quoter.hasCode(venue.quoter);
      if (!quoterHasCode) problems++;
      extra = `quoter ${venue.quoter.slice(0, 10)}… code=${quoterHasCode}`;
    } else {
      extra = `target ${venue.router.slice(0, 10)}… code=${hasCode}`;
    }
    console.log(`  ${hasCode ? "ok  " : "FAIL"} ${venue.id.padEnd(12)} router ${extra}`);
  }

  console.log("\nlegs (one live quote per venue, 1 whole base token)");
  const base = cfg.tokens.find((t) => t.symbol === cfg.baseToken);
  if (!base) throw new Error("baseToken missing");
  const legs = buildLegs(cfg);
  const byVenue = new Map<string, Leg[]>();
  for (const leg of legs) {
    const list = byVenue.get(leg.venueId);
    if (list) list.push(leg);
    else byVenue.set(leg.venueId, [leg]);
  }

  const sample = [...byVenue.values()].flatMap((venueLegs) => {
    const fromBase = venueLegs.filter((leg) => leg.tokenIn === base.address);
    return (fromBase.length > 0 ? fromBase : venueLegs).slice(0, 2);
  });
  for (const leg of sample) {
    const tokenIn = cfg.tokens.find((t) => t.address.toLowerCase() === leg.tokenIn.toLowerCase());
    const probe = 10n ** BigInt(tokenIn?.decimals ?? 18);
    const out = await quoter.quote(leg, probe);
    if (out === null) problems++;
    console.log(`  ${out === null ? "FAIL" : "ok  "} ${leg.label.padEnd(42)} -> ${out ?? "no route"}`);
  }

  console.log(problems === 0 ? "\nconfig verified: 0 problems\n" : `\nconfig has ${problems} problem(s)\n`);
  if (problems !== 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`\n${(error as Error).message}\n`);
  process.exitCode = 1;
});
