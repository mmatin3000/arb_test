import { AbiCoder, Interface, JsonRpcProvider, ZeroAddress, type Provider } from "ethers";
import type { ChainCfg, Leg } from "./types.js";
import { preferIpv4 } from "./net.js";

const coder = AbiCoder.defaultAbiCoder();

/** Same address on every major chain. */
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

const IFACE_V2 = new Interface([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
]);

const IFACE_V3Q = new Interface([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

const IFACE_BALANCER = new Interface([
  "function queryBatchSwap(uint8 kind, (bytes32 poolId,uint256 assetInIndex,uint256 assetOutIndex,uint256 amount,bytes userData)[] swaps, address[] assets, (address sender,bool fromInternalBalance,address recipient,bool toInternalBalance) funds) returns (int256[] deltas)",
]);

const IFACE_CURVE = new Interface([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function get_dy_underlying(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);

const IFACE_AERO = new Interface([
  "function getAmountsOut(uint256 amountIn, (address from,address to,bool stable,address factory)[] routes) view returns (uint256[] amounts)",
]);

const IFACE_MULTICALL = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])",
]);

/** Aave V3 charges 0.05% on flash loans (5 bps). */
export const FLASH_LOAN_FEE_BPS = 5n;

export interface QuoteRequest {
  leg: Leg;
  amountIn: bigint;
}

export class Quoter {
  readonly provider: Provider;
  private readonly batchSize: number;
  private readonly batchConcurrency: number;
  private readonly batched: boolean;
  private readonly cache = new Map<string, bigint | null>();
  /** Number of RPC requests issued (each multicall batch counts once). */
  rpcCalls = 0;

  constructor(provider: Provider, batchSize = 50, batchConcurrency = 1, batched = true) {
    this.provider = provider;
    this.batchSize = Math.max(1, batchSize);
    this.batchConcurrency = Math.max(1, batchConcurrency);
    this.batched = batched;
  }

  /** Settled values, so callers report what is actually used rather than the config default. */
  get batchSizeOrDefault(): number {
    return this.batchSize;
  }

  get batchConcurrencyOrDefault(): number {
    return this.batchConcurrency;
  }

  /** Whether legs are quoted through multicall. Exposed so --no-batch is verifiable. */
  get batchedOrDefault(): boolean {
    return this.batched;
  }

  static create(cfg: ChainCfg, overrides?: { batched?: boolean; batchSize?: number; batchConcurrency?: number }): Quoter {
    preferIpv4();
    return new Quoter(
      new JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true }),
      overrides?.batchSize ?? cfg.defaults.batchSize ?? 50,
      overrides?.batchConcurrency ?? cfg.defaults.batchConcurrency ?? 1,
      overrides?.batched ?? true
    );
  }

  /** Drops cached quotes. Call once per scan round so a new block is priced fresh. */
  clearCache(): void {
    this.cache.clear();
  }

  private key(leg: Leg, amountIn: bigint): string {
    return `${leg.dex}|${leg.router}|${leg.tokenIn}|${leg.tokenOut}|${leg.fee}|${leg.extra}|${amountIn}`;
  }

  /** Returns null when the venue cannot serve the leg. Single call, no batching. */
  async quote(leg: Leg, amountIn: bigint): Promise<bigint | null> {
    if (amountIn <= 0n) return null;
    const key = this.key(leg, amountIn);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    let result: bigint | null;
    try {
      const { target, callData } = this.encodeCall(leg, amountIn);
      this.rpcCalls++;
      const data = await this.provider.call({ to: target, data: callData });
      result = this.decodeReturn(leg, data);
    } catch {
      result = null; // revert == route not available; treated as "no opportunity"
    }

    this.cache.set(key, result);
    return result;
  }

  /**
   * Quotes many legs in as few RPC round-trips as possible, via Multicall3.aggregate3.
   * aggregate3 uses `call` (not staticcall), so non-view quoters such as Uniswap's
   * QuoterV2 and Balancer's queryBatchSwap work inside it.
   *
   * If the multicall itself fails (node rejects the payload, contract missing), the
   * batch falls back to individual calls rather than dropping the round.
   */
  async quoteMany(requests: QuoteRequest[]): Promise<(bigint | null)[]> {
    const out: (bigint | null)[] = new Array(requests.length).fill(null);
    const pending: { index: number; leg: Leg; amountIn: bigint }[] = [];

    requests.forEach((request, index) => {
      if (request.amountIn <= 0n) return;
      const cached = this.cache.get(this.key(request.leg, request.amountIn));
      if (cached !== undefined) {
        out[index] = cached;
        return;
      }
      pending.push({ index, leg: request.leg, amountIn: request.amountIn });
    });

    // Escape hatch: the plain one-call-per-quote path, kept for comparison
    // and for endpoints that reject large multicall payloads.
    if (!this.batched) {
      await mapLimit(pending, this.batchConcurrency, async (item) => {
        out[item.index] = await this.quote(item.leg, item.amountIn);
      });
      return out;
    }

    const chunks: { index: number; leg: Leg; amountIn: bigint }[][] = [];
    for (let offset = 0; offset < pending.length; offset += this.batchSize) {
      chunks.push(pending.slice(offset, offset + this.batchSize));
    }

    await mapLimit(chunks, this.batchConcurrency, async (chunk) => {
      let results: { success: boolean; returnData: string }[] | null = null;
      this.rpcCalls++;
      try {
        const calls = chunk.map((item) => {
          const { target, callData } = this.encodeCall(item.leg, item.amountIn);
          return { target, allowFailure: true, callData };
        });
        const data = await this.provider.call({
          to: MULTICALL3,
          data: IFACE_MULTICALL.encodeFunctionData("aggregate3", [calls]),
        });
        const decoded = IFACE_MULTICALL.decodeFunctionResult("aggregate3", data)[0] as unknown as {
          success: boolean;
          returnData: string;
        }[];
        results = decoded.map((entry) => ({ success: entry.success, returnData: entry.returnData }));
      } catch {
        results = null;
      }

      for (let i = 0; i < chunk.length; i++) {
        const item = chunk[i];
        if (!item) continue;

        let value: bigint | null = null;

        if (results) {
          const entry = results[i];
          if (entry?.success) {
            try {
              value = this.decodeReturn(item.leg, entry.returnData);
            } catch {
              value = null;
            }
          }
        } else {
          // No multicall: price this leg on its own.
          value = await this.quote(item.leg, item.amountIn);
        }

        out[item.index] = value;
        this.cache.set(this.key(item.leg, item.amountIn), value);
      }
    });

    return out;
  }

  /*//////////////////////////////////////////////////////////////
                            ENCODE / DECODE
    //////////////////////////////////////////////////////////////*/

  private encodeCall(leg: Leg, amountIn: bigint): { target: string; callData: string } {
    if (leg.dex === "v2") {
      return {
        target: leg.router,
        callData: IFACE_V2.encodeFunctionData("getAmountsOut", [amountIn, [leg.tokenIn, leg.tokenOut]]),
      };
    }

    if (leg.dex === "v3" || leg.dex === "v3-02") {
      if (!leg.quoter) throw new Error("v3 leg without quoter");
      return {
        target: leg.quoter,
        callData: IFACE_V3Q.encodeFunctionData("quoteExactInputSingle", [
          {
            tokenIn: leg.tokenIn,
            tokenOut: leg.tokenOut,
            amountIn,
            fee: leg.fee,
            sqrtPriceLimitX96: 0n,
          },
        ]),
      };
    }

    if (leg.dex === "balancer") {
      return {
        target: leg.router,
        callData: IFACE_BALANCER.encodeFunctionData("queryBatchSwap", [
          0, // GIVEN_IN
          [
            {
              poolId: leg.extra,
              assetInIndex: 0,
              assetOutIndex: 1,
              amount: amountIn,
              userData: "0x",
            },
          ],
          [leg.tokenIn, leg.tokenOut],
          {
            sender: ZeroAddress,
            fromInternalBalance: false,
            recipient: ZeroAddress,
            toInternalBalance: false,
          },
        ]),
      };
    }

    if (leg.dex === "curve") {
      const [i, j, underlying] = coder.decode(["int128", "int128", "bool"], leg.extra) as unknown as [
        bigint,
        bigint,
        boolean,
      ];
      return {
        target: leg.router,
        callData: IFACE_CURVE.encodeFunctionData(underlying ? "get_dy_underlying" : "get_dy", [
          i,
          j,
          amountIn,
        ]),
      };
    }

    const [stable, factory] = coder.decode(["bool", "address"], leg.extra) as unknown as [boolean, string];
    return {
      target: leg.router,
      callData: IFACE_AERO.encodeFunctionData("getAmountsOut", [
        amountIn,
        [{ from: leg.tokenIn, to: leg.tokenOut, stable, factory }],
      ]),
    };
  }

  private decodeReturn(leg: Leg, data: string): bigint | null {
    if (!data || data === "0x") return null;

    if (leg.dex === "v2") {
      const amounts = IFACE_V2.decodeFunctionResult("getAmountsOut", data)[0] as unknown as bigint[];
      const last = amounts[amounts.length - 1];
      return last === undefined || last === 0n ? null : last;
    }

    if (leg.dex === "v3" || leg.dex === "v3-02") {
      const out = IFACE_V3Q.decodeFunctionResult("quoteExactInputSingle", data)[0] as unknown as bigint;
      return out === 0n ? null : out;
    }

    if (leg.dex === "balancer") {
      const deltas = IFACE_BALANCER.decodeFunctionResult("queryBatchSwap", data)[0] as unknown as bigint[];
      const deltaOut = deltas[1];
      if (deltaOut === undefined) return null;
      const out = -deltaOut;
      return out <= 0n ? null : out;
    }

    if (leg.dex === "curve") {
      const [, , underlying] = coder.decode(["int128", "int128", "bool"], leg.extra) as unknown as [
        bigint,
        bigint,
        boolean,
      ];
      const out = IFACE_CURVE.decodeFunctionResult(
        underlying ? "get_dy_underlying" : "get_dy",
        data
      )[0] as unknown as bigint;
      return out === 0n ? null : out;
    }

    const amounts = IFACE_AERO.decodeFunctionResult("getAmountsOut", data)[0] as unknown as bigint[];
    const last = amounts[amounts.length - 1];
    return last === undefined || last === 0n ? null : last;
  }

  /** True if the address actually has code on this chain. */
  async hasCode(address: string): Promise<boolean> {
    const code = await this.provider.getCode(address);
    return code !== "0x" && code.length > 2;
  }
}

/** Bounded-concurrency map; still used for per-call work such as tx submission. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}
