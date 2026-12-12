import { readFileSync } from "node:fs";
import { isAddress, getAddress } from "ethers";
import type { ChainCfg, TokenCfg } from "./types.js";

const POOL_ID_RE = /^0x[0-9a-fA-F]{64}$/;

/** Load a chain config, substituting ${ENV_VAR} in the RPC URL so no key is ever committed. */
export function loadConfig(path: string): ChainCfg {
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const json = JSON.parse(raw) as ChainCfg;

  json.rpcUrl = json.rpcUrl.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const value = process.env[name];
    if (!value) {
      throw new Error(
        `RPC URL needs environment variable ${name}. Example:\n` +
          `  PowerShell:  $env:${name}="https://..."\n` +
          `  bash:        export ${name}="https://..."`
      );
    }
    return value;
  });

  validate(json);
  return json;
}

function validate(cfg: ChainCfg): void {
  const name = cfg.name ?? "<unnamed>";
  function fail(msg: string): never {
    throw new Error(`config ${name}: ${msg}`);
  }

  if (!cfg.chainId) fail("chainId is required");
  if (!cfg.tokens?.length) fail("tokens[] is required");
  if (!cfg.venues?.length) fail("venues[] is required");
  if (!cfg.pairs?.length) fail("pairs[] is required");

  const symbols = new Set<string>();
  const addresses = new Set<string>();

  for (const token of cfg.tokens) {
    if (!isAddress(token.address)) fail(`token ${token.symbol}: bad address`);
    token.address = getAddress(token.address);
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
      fail(`token ${token.symbol}: bad decimals`);
    }
    if (symbols.has(token.symbol)) fail(`duplicate token symbol ${token.symbol}`);
    if (addresses.has(token.address)) fail(`duplicate token address ${token.address}`);
    symbols.add(token.symbol);
    addresses.add(token.address);
  }

  const resolve = (symbol: string, opts?: { optional?: boolean }): TokenCfg => {
    const token = cfg.tokens.find((t) => t.symbol === symbol);
    if (!token) {
      if (opts?.optional) return { symbol, address: "", decimals: 0 };
      return fail(`unknown token symbol "${symbol}"`);
    }
    return token;
  };

  for (const pair of cfg.pairs) {
    resolve(pair.a);
    resolve(pair.b);
    if (pair.a === pair.b) fail(`pair ${pair.a}/${pair.b} is degenerate`);
  }

  resolve(cfg.baseToken);

  for (const venue of cfg.venues) {
    if (!isAddress(venue.router)) fail(`venue ${venue.id}: bad target address`);
    venue.router = getAddress(venue.router);

    if (venue.dex === "v3" || venue.dex === "v3-02") {
      const quoter = venue.quoter;
      if (!quoter || !isAddress(quoter)) fail(`venue ${venue.id}: ${venue.dex} needs a valid quoter`);
      venue.quoter = getAddress(quoter);
      if (!venue.feeTiers?.length) fail(`venue ${venue.id}: ${venue.dex} needs feeTiers[]`);
      if (venue.pools || venue.coins) fail(`venue ${venue.id}: pools/coins are not valid for v3`);
    }

    if (venue.dex === "aerodrome") {
      const factory = venue.factory;
      if (!factory || !isAddress(factory)) fail(`venue ${venue.id}: aerodrome needs a factory address`);
      venue.factory = getAddress(factory);
      for (const stablePair of venue.stablePairs ?? []) {
        const [x, y] = stablePair.split("/");
        const known = cfg.pairs.some(
          (p) => (p.a === x && p.b === y) || (p.a === y && p.b === x)
        );
        if (!known) fail(`venue ${venue.id}: stablePairs entry "${stablePair}" is not in pairs[]`);
      }
      for (const volatilePair of venue.volatilePairs ?? []) {
        const [x, y] = volatilePair.split("/");
        const known = cfg.pairs.some(
          (p) => (p.a === x && p.b === y) || (p.a === y && p.b === x)
        );
        if (!known) fail(`venue ${venue.id}: volatilePairs entry "${volatilePair}" is not in pairs[]`);
      }
      if (venue.feeTiers || venue.pools || venue.coins) {
        fail(`venue ${venue.id}: feeTiers/pools/coins are not valid for aerodrome`);
      }
    }

    if (venue.dex === "balancer") {
      const pools = venue.pools ?? [];
      if (pools.length === 0) fail(`venue ${venue.id}: balancer needs pools[]`);
      for (const pool of pools) {
        if (!POOL_ID_RE.test(pool.poolId)) {
          fail(`venue ${venue.id}: poolId ${pool.poolId} must be 32 bytes (pool id, not pool address)`);
        }
        const parts = pool.pair.split("/");
        const symA = parts[0];
        const symB = parts[1];
        if (!symA || !symB) fail(`venue ${venue.id}: pair "${pool.pair}" must look like SYMBOL/SYMBOL`);
        resolve(symA);
        resolve(symB);
      }
      if (venue.feeTiers || venue.coins) fail(`venue ${venue.id}: feeTiers/coins are not valid for balancer`);
    }

    if (venue.dex === "curve") {
      const coins = venue.coins ?? [];
      if (coins.length < 2) fail(`venue ${venue.id}: curve needs coins[] (>=2)`);
      for (const symbol of coins) resolve(symbol);
      if (venue.underlying === undefined) venue.underlying = false;
      if (venue.feeTiers || venue.pools) fail(`venue ${venue.id}: feeTiers/pools are not valid for curve`);
    }

    if (venue.dex === "v2" && (venue.feeTiers || venue.pools || venue.coins || venue.factory)) {
      fail(`venue ${venue.id}: v2 takes neither feeTiers, pools, coins nor factory`);
    }
  }

  if (!isAddress(cfg.aavePool)) fail("aavePool: bad address");
  cfg.aavePool = getAddress(cfg.aavePool);

  for (const key of ["executor", "owner"] as const) {
    const value = cfg[key];
    if (value) {
      if (!isAddress(value)) fail(`${key}: bad address`);
      cfg[key] = getAddress(value);
    }
  }

  const d = cfg.defaults;
  if (!d) fail("defaults{} is required");
  if (!(d.maxHops >= 2 && d.maxHops <= 3)) fail("defaults.maxHops must be 2 or 3");
  if (!(d.minProfitBps >= 0 && d.minProfitBps < 10_000)) fail("defaults.minProfitBps out of range");
  if (!(d.slippageBps >= 0 && d.slippageBps < 10_000)) fail("defaults.slippageBps out of range");
  // nativeToken is optional: when the token universe does not include the wrapped native
  // (e.g. a stables-only config), gas simply cannot be priced and is reported as omitted.
  if (cfg.nativeToken !== undefined) {
    resolve(cfg.nativeToken, { optional: true });
  }
  if (d.batchSize !== undefined && !(d.batchSize >= 1 && d.batchSize <= 500)) {
    fail("defaults.batchSize must be 1..500");
  }
  if (d.batchConcurrency !== undefined && !(d.batchConcurrency >= 1 && d.batchConcurrency <= 8)) {
    fail("defaults.batchConcurrency must be 1..8");
  }
  if (!/^\d+(\.\d+)?$/.test(d.amountIn)) fail("defaults.amountIn must be a decimal string");
}

export function tokenBySymbol(cfg: ChainCfg, symbol: string): TokenCfg {
  const token = cfg.tokens.find((t) => t.symbol === symbol);
  if (!token) throw new Error(`unknown token ${symbol}`);
  return token;
}

/** Accepts either a symbol ("WETH") or an address; handy for CLI + plan building. */
export function tokenOf(cfg: ChainCfg, symbolOrAddress: string): TokenCfg {
  const needle = symbolOrAddress.toLowerCase();
  const token = cfg.tokens.find(
    (t) => t.symbol.toLowerCase() === needle || t.address.toLowerCase() === needle
  );
  if (!token) throw new Error(`token ${symbolOrAddress} is not in config`);
  return token;
}

