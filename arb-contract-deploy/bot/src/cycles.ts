import { AbiCoder } from "ethers";
import { tokenBySymbol } from "./config.js";
import type { ChainCfg, Cycle, Leg } from "./types.js";

const coder = AbiCoder.defaultAbiCoder();

const balancerExtra = (poolId: string): string => coder.encode(["bytes32"], [poolId]);
const curveExtra = (i: number, j: number, underlying: boolean): string =>
  coder.encode(["int128", "int128", "bool"], [i, j, underlying]);
const aeroExtra = (stable: boolean, factory: string): string => coder.encode(["bool", "address"], [stable, factory]);

/** Every directed, per-venue leg implied by the configured venues. */
export function buildLegs(cfg: ChainCfg): Leg[] {
  const legs: Leg[] = [];

  for (const venue of cfg.venues) {
    /* ---------------------------------------------------------- v2 / v3 */
    if (venue.dex === "v2" || venue.dex === "v3" || venue.dex === "v3-02") {
      for (const pair of cfg.pairs) {
        const a = tokenBySymbol(cfg, pair.a);
        const b = tokenBySymbol(cfg, pair.b);

        for (const [tokenIn, tokenOut] of [
          [a, b],
          [b, a],
        ] as const) {
          if (venue.dex === "v2") {
            legs.push({
              venueId: venue.id,
              dex: "v2",
              router: venue.router,
              tokenIn: tokenIn.address,
              tokenOut: tokenOut.address,
              fee: 0,
              extra: "0x",
              label: `${venue.label} ${tokenIn.symbol}->${tokenOut.symbol}`,
            });
          } else {
            for (const fee of venue.feeTiers ?? []) {
              legs.push({
                venueId: venue.id,
                dex: venue.dex,
                router: venue.router,
                quoter: venue.quoter,
                tokenIn: tokenIn.address,
                tokenOut: tokenOut.address,
                fee,
                extra: "0x",
                label: `${venue.label} ${tokenIn.symbol}->${tokenOut.symbol} (${fee / 10000}%)`,
              });
            }
          }
        }
      }
      continue;
    }

    /* ---------------------------------------------------------- Aerodrome */
    if (venue.dex === "aerodrome") {
      const factory = venue.factory as string;
      const stablePairs = new Set(venue.stablePairs ?? []);
      const volatilePairs = venue.volatilePairs ? new Set(venue.volatilePairs) : null;

      for (const pair of cfg.pairs) {
        const a = tokenBySymbol(cfg, pair.a);
        const b = tokenBySymbol(cfg, pair.b);
        const forward = `${pair.a}/${pair.b}`;
        const reverse = `${pair.b}/${pair.a}`;

        const modes: boolean[] = [];
        if (!volatilePairs || volatilePairs.has(forward) || volatilePairs.has(reverse)) modes.push(false);
        if (stablePairs.has(forward) || stablePairs.has(reverse)) modes.push(true);
        if (modes.length === 0) continue;

        for (const stable of modes) {
          for (const [tokenIn, tokenOut] of [
            [a, b],
            [b, a],
          ] as const) {
            legs.push({
              venueId: venue.id,
              dex: "aerodrome",
              router: venue.router,
              tokenIn: tokenIn.address,
              tokenOut: tokenOut.address,
              fee: 0,
              extra: aeroExtra(stable, factory),
              label: `${venue.label} ${tokenIn.symbol}->${tokenOut.symbol}${stable ? " (stable)" : ""}`,
            });
          }
        }
      }
      continue;
    }

    /* ---------------------------------------------------------- Balancer */
    if (venue.dex === "balancer") {
      for (const pool of venue.pools ?? []) {
        const [symA, symB] = pool.pair.split("/") as [string, string];
        const a = tokenBySymbol(cfg, symA);
        const b = tokenBySymbol(cfg, symB);

        for (const [tokenIn, tokenOut] of [
          [a, b],
          [b, a],
        ] as const) {
          legs.push({
            venueId: venue.id,
            dex: "balancer",
            router: venue.router,
            tokenIn: tokenIn.address,
            tokenOut: tokenOut.address,
            fee: 0,
            extra: balancerExtra(pool.poolId),
            label: `${venue.label} ${tokenIn.symbol}->${tokenOut.symbol}`,
          });
        }
      }
      continue;
    }

    /* ------------------------------------------------------------- Curve */
    const coins = (venue.coins ?? []).map((symbol) => tokenBySymbol(cfg, symbol));
    for (let i = 0; i < coins.length; i++) {
      for (let j = 0; j < coins.length; j++) {
        if (i === j) continue;
        const tokenIn = coins[i];
        const tokenOut = coins[j];
        if (!tokenIn || !tokenOut) continue;

        legs.push({
          venueId: venue.id,
          dex: "curve",
          router: venue.router,
          tokenIn: tokenIn.address,
          tokenOut: tokenOut.address,
          fee: 0,
          extra: curveExtra(i, j, venue.underlying ?? false),
          label: `${venue.label} ${tokenIn.symbol}->${tokenOut.symbol} (i=${i},j=${j})`,
        });
      }
    }
  }

  return legs;
}

/**
 * Enumerate simple cycles that start and end on the base token.
 * A cycle visits distinct intermediate tokens, so no hop is wasted on a no-op.
 */
export function enumerateCycles(cfg: ChainCfg, legs: Leg[], maxHops: number): Cycle[] {
  const base = tokenBySymbol(cfg, cfg.baseToken).address;
  const byToken = new Map<string, Leg[]>();

  for (const leg of legs) {
    const list = byToken.get(leg.tokenIn);
    if (list) list.push(leg);
    else byToken.set(leg.tokenIn, [leg]);
  }

  const cycles: Cycle[] = [];
  const seen = new Set<string>();

  const walk = (current: string, path: Leg[], visited: Set<string>): void => {
    const outgoing = byToken.get(current) ?? [];
    for (const leg of outgoing) {
      const next = leg.tokenOut;

      if (next === base) {
        if (path.length + 1 < 2) continue; // a "cycle" must actually trade
        const full = [...path, leg];
        const id = full
          .map((l) => `${l.venueId}:${l.tokenIn.slice(0, 6)}>${l.tokenOut.slice(0, 6)}:${l.fee}:${l.extra.slice(0, 10)}`)
          .join("|");
        if (!seen.has(id)) {
          seen.add(id);
          cycles.push({ id, legs: full });
        }
        continue;
      }

      if (path.length + 1 >= maxHops) continue;
      if (visited.has(next)) continue;

      visited.add(next);
      walk(next, [...path, leg], visited);
      visited.delete(next);
    }
  };

  walk(base, [], new Set([base]));
  return cycles;
}
