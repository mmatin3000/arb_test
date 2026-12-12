export type DexKind = "v2" | "v3" | "v3-02" | "balancer" | "curve" | "aerodrome";

export interface TokenCfg {
  symbol: string;
  address: string;
  decimals: number;
}

export interface BalancerPoolCfg {
  /** "WETH/USDC" — both symbols must exist in tokens[]. */
  pair: string;
  /** 32-byte Balancer V2 pool id (not the pool address). */
  poolId: string;
}

export interface VenueCfg {
  id: string;
  dex: DexKind;
  label: string;
  /** Execution target: router, SwapRouter, Balancer Vault, or Curve pool. */
  router: string;
  /** v3 only. */
  quoter?: string;
  /** v3 only. */
  feeTiers?: number[];
  /** balancer only: the pools this venue may route through. */
  pools?: BalancerPoolCfg[];
  /** curve only: coin order defines the i/j indices. */
  coins?: string[];
  /** curve only: use exchange_underlying instead of exchange. */
  underlying?: boolean;
  /** aerodrome only: Solidly pool factory used to resolve the pair. */
  factory?: string;
  /** aerodrome only: pairs ("USDC/DAI") that should also be tried as stable pools. */
  stablePairs?: string[];
  /** aerodrome only: pairs that get a volatile leg; omit for "all pairs", [] for none. */
  volatilePairs?: string[];
}

export interface PairCfg {
  a: string;
  b: string;
}

export interface DefaultsCfg {
  amountIn: string;
  minProfitBps: number;
  maxHops: number;
  slippageBps: number;
  /** Calls per Multicall3 batch (default 50). */
  batchSize?: number;
  /** Multicall batches in flight at once (default 1). */
  batchConcurrency?: number;
}

export interface ChainCfg {
  name: string;
  chainId: number;
  /** Supports ${ENV_VAR} substitution. */
  rpcUrl: string;
  /** Optional wss:// endpoint for newHeads. When absent, watch mode polls. */
  wsUrl?: string;
  baseToken: string;
  /** Wrapped native token symbol (WETH/WBNB/WTRX); used to price gas. */
  nativeToken?: string;
  /** Executor/owner/gas nuance per chain is why this lives in the config, not the code. */
  aavePool: string;
  executor?: string;
  owner?: string;
  /** Flashbots-compatible relay used by --relay. */
  relayUrl?: string;
  /**
   * Free-text note about the relay (auth caveats, verification date). Surfaced when the relay is
   * actually used, so an operator sees the caveat instead of it sitting unread in the config.
   */
  relayNote?: string;
  tokens: TokenCfg[];
  venues: VenueCfg[];
  pairs: PairCfg[];
  defaults: DefaultsCfg;
}

export interface Leg {
  venueId: string;
  dex: DexKind;
  router: string;
  quoter?: string;
  tokenIn: string;
  tokenOut: string;
  /** v3 fee tier; 0 otherwise. */
  fee: number;
  /** Hex-encoded kind-specific payload (Balancer poolId, Curve indices). */
  extra: string;
  label: string;
}

export interface Cycle {
  id: string;
  legs: Leg[];
}

export interface Candidate {
  cycle: Cycle;
  amounts: bigint[];
  grossProfit: bigint;
  flashFee: bigint;
  netProfit: bigint;
  netBps: number;
}
