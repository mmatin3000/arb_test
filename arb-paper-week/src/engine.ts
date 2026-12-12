import { Interface, formatUnits, keccak256, parseUnits } from "ethers";
import { loadConfig, tokenOf } from "./config.js";
import { buildLegs, enumerateCycles } from "./cycles.js";
import { FLASH_LOAN_FEE_BPS, Quoter } from "./quote.js";
import type { Candidate, ChainCfg, Cycle, Leg, TokenCfg } from "./types.js";

/**
 * Gas is a real cost and used to be missing from `netProfit` entirely, which made the
 * scanner report positive edges that a 400k-gas execution would eat. One round trip at
 * 520k gas is ~0.01 ETH at 20 gwei — roughly 100 bps on a 1 WETH trade.
 *
 * Deliberately conservative defaults: if gas cannot be priced, assume it costs nothing
 * rather than inventing a charge. The contract's profit gate is the final authority.
 */
export interface GasModel {
  /** Native-token cost of one execution, in the base token's units. */
  costInBase: bigint;
  /** Price of the native token quoted in the base token, scaled by 1e18. */
  nativePriceInBase: bigint;
}

export const EXECUTOR_ABI = new Interface([
  "function execute((address base,uint256 amount,uint256 minProfit,uint256 deadline,(uint8 kind,address target,address tokenIn,address tokenOut,uint24 fee,uint256 minOut,bytes extra)[] hops) plan)",
  "error InsufficientProfit(uint256 profit,uint256 minProfit)",
  "error NotOwner()",
  "error NotAavePool()",
  "error NotSelfInitiated()",
  "error Reentrancy()",
  "error IsPaused()",
  "error Expired()",
  "error RouterNotAllowed(address router)",
  "error EmptyRoute()",
  "error RouteMismatch()",
  "error AmountMismatch()",
  "error ZeroAmount()",
  "error TransferFailed()",
  "error ApproveFailed()",
  // Without these, Ethers cannot name the revert and the UI shows "execution reverted",
  // which is exactly the case an operator needs to tell apart.
  "error DirtyBalance(address token,uint256 actual,uint256 expected)",
  "error InsufficientOut(uint256 got,uint256 want)",
  "error BadExtraData(uint256 length)",
  "error ZeroAddress()",
  "error UnsupportedHopKind(uint8 kind)",
]);

export const KIND = { v2: 0, v3: 1, balancer: 2, curve: 3, "v3-02": 4, aerodrome: 5 } as const;

/** User-editable settings. Everything here can be changed from the UI without a restart. */
export type Mode = "scan" | "paper" | "live";

export interface Settings {
  configPath: string;
  /**
   * scan   — report only (default)
   * paper  — simulate every candidate that clears the floor and book the result in a ledger
   * live   — sign and send; still gated by PRIVATE_KEY + CONFIRM_LIVE + the signer
   */
  mode: Mode;
  amountIn: string;
  minProfitBps: number;
  maxHops: number;
  slippageBps: number;
  batchSize: number;
  batchConcurrency: number;
  /** false forces one call per leg instead of multicall; undefined keeps the batched default. */
  batched?: boolean;
  /** Empty string = use the config file value. */
  rpcUrl: string;
  wsUrl: string;
  intervalMs: number;
  trigger: "auto" | "ws" | "poll";
}

export interface CandidateView {
  rank: number;
  netBps: number;
  netProfit: string;
  out: string;
  route: string;
  /** Stable hash of (base, amount, hops). No deadline, so it survives re-scan. */
  planId: string;
  /** Exactly what the operator must type to execute this plan. */
  confirm: string;
}

export interface ScanRound {
  at: string;
  seconds: number;
  rpcCalls: number;
  legs: number;
  cycles: number;
  routable: number;
  cleared: number;
  candidates: CandidateView[];
  /** Gas cost subtracted from every candidate, when it could be priced. */
  gasCost?: string;
}

export interface SimResult {
  ok: boolean;
  error?: string;
  gas?: string;
  planData: string;
  /**
   * Why no verdict was produced. `setup` means the attempt could not be tested at all (no executor
   * deployed, no code at that address, RPC unreachable) - a gap in the installation, not a market
   * answer. `revert` means the chain was asked and said no, which is a real market answer.
   */
  reason?: "setup" | "revert";
}

const DEFAULT_AMOUNT = "1.0";

/** Matches the default in scan.ts and server.ts; kept here so the readout has an honest fallback. */
export const DEFAULT_INTERVAL_MS = 15_000;

/** Conservative upper bound for one flash-loan round trip (estimate on a fork: ~520k). */
export const DEFAULT_GAS_UNITS = 520_000n;

export class Engine {
  readonly cfg: ChainCfg;
  readonly quoter: Quoter;
  readonly baseToken: TokenCfg;
  readonly amountIn: bigint;
  /** Resolved per-engine, not read from `cfg.defaults`, so the UI actually controls them. */
  readonly slippageBps: number;
  readonly minProfitBps: number;
  readonly maxHops: number;
  /** scan | paper | live — what this engine was built for. */
  readonly mode: Mode;
  /**
   * Watch-loop settings the caller asked for. The loop lives outside the engine (scan.ts and
   * server.ts own it), so these are recorded rather than acted on — but recording them stops
   * settingsView from inventing values the engine was never given.
   */
  loop: { intervalMs?: number; trigger?: "auto" | "ws" | "poll" } = {};

  private lastCandidates: Candidate[] = [];

  private constructor(
    cfg: ChainCfg,
    quoter: Quoter,
    baseToken: TokenCfg,
    amountIn: bigint,
    resolved: { slippageBps: number; minProfitBps: number; maxHops: number; mode: Mode }
  ) {
    this.cfg = cfg;
    this.quoter = quoter;
    this.baseToken = baseToken;
    this.amountIn = amountIn;
    this.slippageBps = resolved.slippageBps;
    this.minProfitBps = resolved.minProfitBps;
    this.maxHops = resolved.maxHops;
    this.mode = resolved.mode;
  }

  /** Loads the config, applies the settings on top, and builds a quoter. */
  static create(configPath: string, settings?: Partial<Settings>): Engine {
    // Work on a copy: create() must not mutate the config object the caller handed us.
    const cfg: ChainCfg = { ...loadConfig(configPath) };

    if (settings?.rpcUrl) cfg.rpcUrl = settings.rpcUrl;
    if (settings?.wsUrl) cfg.wsUrl = settings.wsUrl;

    // Resolve every tunable once. These used to be read straight off cfg.defaults at use
    // sites, which silently ignored the settings object (and therefore the dashboard).
    const resolved = {
      slippageBps: settings?.slippageBps ?? cfg.defaults.slippageBps,
      minProfitBps: settings?.minProfitBps ?? cfg.defaults.minProfitBps,
      maxHops: settings?.maxHops ?? cfg.defaults.maxHops,
      mode: settings?.mode ?? ("scan" as Mode),
    };

    const amountIn = settings?.amountIn ?? cfg.defaults.amountIn ?? DEFAULT_AMOUNT;
    const baseToken = cfg.tokens.find((t) => t.symbol === cfg.baseToken) ?? cfg.tokens[0];
    if (!baseToken) throw new Error(`config ${cfg.name}: no tokens`);

    const realAmount = parseUnits(amountIn, baseToken.decimals);

    const quoter = Quoter.create(cfg, {
      batchSize: settings?.batchSize,
      batchConcurrency: settings?.batchConcurrency,
      batched: settings?.batched ?? true,
    });

    const engine = new Engine(cfg, quoter, baseToken, realAmount, resolved);
    // intervalMs and trigger describe the watch loop, not the engine. Keep them here so the
    // readout reports what the caller actually asked for instead of a hardcoded guess.
    engine.loop = { intervalMs: settings?.intervalMs, trigger: settings?.trigger };
    return engine;
  }

  /**
   * The effective settings this engine was built with. Used by tests and by anything that needs
   * to report configuration from the engine itself rather than from the raw runtime file.
   */
  get settingsView(): Settings {
    return {
      configPath: this.cfg.name,
      mode: this.mode,
      amountIn: formatUnits(this.amountIn, this.baseToken.decimals),
      minProfitBps: this.minProfitBps,
      maxHops: this.maxHops,
      slippageBps: this.slippageBps,
      batchSize: this.quoter.batchSizeOrDefault,
      batchConcurrency: this.quoter.batchConcurrencyOrDefault,
      rpcUrl: this.cfg.rpcUrl,
      wsUrl: this.cfg.wsUrl ?? "",
      // 15_000 / "auto" used to be hardcoded here, so the readout reported loop settings the
      // engine was never given. These now reflect what create() was actually called with.
      intervalMs: this.loop.intervalMs ?? DEFAULT_INTERVAL_MS,
      trigger: this.loop.trigger ?? "auto",
    };
  }

  /**
   * Prices one execution in base-token units: gas units x gas price, converted through
   * the native token's price in the base token. Returns null when it cannot be priced,
   * so the caller can report "gas not included" instead of a wrong number.
   */
  async gasModel(gasUnits = DEFAULT_GAS_UNITS): Promise<GasModel | null> {
    const cfg = this.cfg;
    const wrapped = cfg.tokens.find((t) => t.symbol === cfg.nativeToken);
    if (!wrapped) return null;

    if (wrapped.decimals > 18) return null; // avoid an overflow-prone decimal path

    try {
      const price = await this.quoter.provider.getFeeData();
      // Prefer the node's current price: maxFeePerGas is a wallet-set ceiling (often ~2x
      // base fee) and would hide real edges. The on-chain profit gate covers a gas spike.
      const gasPrice = price.gasPrice ?? price.maxFeePerGas;
      if (!gasPrice || gasPrice <= 0n) return null;

      const nativeCost = gasPrice * BigInt(gasUnits);

      // Native token already is the base token (BSC: WBNB, Tron: WTRX).
      if (wrapped.symbol === this.baseToken.symbol) {
        return { costInBase: nativeCost, nativePriceInBase: 10n ** 18n };
      }

      // Otherwise price it through a leg we already trust: base -> native.
      const legs = buildLegs(cfg);
      const leg = legs.find(
        (l) => l.tokenIn === this.baseToken.address && l.tokenOut === wrapped.address
      );
      if (!leg) return null;

      const probe = 10n ** BigInt(this.baseToken.decimals);
      const nativeOut = await this.quoter.quote(leg, probe);
      if (!nativeOut || nativeOut <= 0n) return null;

      const costInBase = (nativeCost * probe) / nativeOut;
      return { costInBase, nativePriceInBase: nativeOut };
    } catch {
      return null;
    }
  }

  /*//////////////////////////////////////////////////////////////
                                  SCAN
    //////////////////////////////////////////////////////////////*/

  async scan(maxHops?: number, minBps?: number): Promise<ScanRound> {
    const started = Date.now();
    const callsBefore = this.quoter.rpcCalls;
    const hops = maxHops ?? this.maxHops;
    const minBpsResolved = minBps ?? this.minProfitBps;

    const cycles = enumerateCycles(this.cfg, buildLegs(this.cfg), hops);

    // Level-by-level: every cycle's first hop shares the same amountIn, so one
    // Multicall3 batch prices the whole first level, one batch prices the second, etc.
    interface Path {
      cycle: Cycle;
      amounts: bigint[];
      index: number;
    }

    let paths: Path[] = cycles.map((cycle) => ({ cycle, amounts: [this.amountIn], index: 0 }));

    while (paths.length > 0) {
      const active = paths.filter((path) => path.index < path.cycle.legs.length);
      if (active.length === 0) break;

      const requests = active.map((path) => ({
        leg: path.cycle.legs[path.index] as Leg,
        amountIn: path.amounts[path.amounts.length - 1] as bigint,
      }));

      const results = await this.quoter.quoteMany(requests);
      const survivors: Path[] = [];

      for (let i = 0; i < active.length; i++) {
        const path = active[i];
        const out = results[i];
        if (!path || out === null || out === undefined || out === 0n) continue;
        path.amounts.push(out);
        path.index++;
        survivors.push(path);
      }

      paths = survivors;
    }

    const gas = await this.gasModel();
    const gasCost = gas?.costInBase ?? 0n;

    const all = paths
      .map((path) => {
        const final = path.amounts[path.amounts.length - 1] ?? 0n;
        const grossProfit = final - this.amountIn;
        const flashFee = (this.amountIn * FLASH_LOAN_FEE_BPS) / 10_000n;
        // Net means net: loan premium plus one execution's gas.
        const netProfit = grossProfit - flashFee - gasCost;
        const netBps = Number((netProfit * 10_000n) / this.amountIn);
        return {
          cycle: path.cycle,
          amounts: path.amounts,
          grossProfit,
          flashFee,
          netProfit,
          netBps,
        } satisfies Candidate;
      })
      .sort((a, b) => b.netBps - a.netBps);

    this.lastCandidates = all;
    const hits = all.filter((c) => c.netBps >= minBpsResolved);

    return {
      at: new Date().toISOString(),
      seconds: (Date.now() - started) / 1000,
      rpcCalls: this.quoter.rpcCalls - callsBefore,
      legs: buildLegs(this.cfg).length,
      cycles: cycles.length,
      routable: all.length,
      cleared: hits.length,
      gasCost: gas ? this.formatBase(gas.costInBase) : undefined,
      candidates: all.slice(0, 10).map((c, i): CandidateView => ({
        rank: i + 1,
        netBps: c.netBps,
        netProfit: this.formatBase(c.netProfit),
        out: this.formatBase(c.amounts[c.amounts.length - 1] ?? 0n),
        route: this.describe(c.cycle),
        planId: this.planIdOf(c),
        confirm: this.confirmText(this.planIdOf(c)),
      })),
    };
  }

  /*//////////////////////////////////////////////////////////////
                             PLANS / SIMULATION
    //////////////////////////////////////////////////////////////*/

  candidateAt(index: number): Candidate | null {
    return this.lastCandidates[index] ?? null;
  }

  /** Hops for a candidate, with per-hop slippage floors. */
  private hopsFor(candidate: Candidate): {
    kind: number;
    target: string;
    tokenIn: string;
    tokenOut: string;
    fee: number;
    minOut: bigint;
    extra: string;
  }[] {
    const slippage = BigInt(this.slippageBps);
    return candidate.cycle.legs.map((leg, i) => {
      const expectedOut = candidate.amounts[i + 1] ?? 0n;
      return {
        kind: KIND[leg.dex],
        target: leg.router,
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        fee: leg.fee,
        minOut: (expectedOut * (10_000n - slippage)) / 10_000n,
        extra: leg.extra,
      };
    });
  }

  /**
   * Identity of a plan: hash of (base, amount, hops) with a zero deadline and zero
   * floor, so the same route keeps the same id across rescans and clock ticks.
   * The operator types this plus the size to authorise execution.
   */
  planIdOf(candidate: Candidate): string {
    const encoded = EXECUTOR_ABI.encodeFunctionData("execute", [
      {
        base: tokenOf(this.cfg, this.cfg.baseToken).address,
        amount: this.amountIn,
        minProfit: 0n,
        deadline: 0n,
        hops: this.hopsFor(candidate),
      },
    ]);
    return keccak256(encoded).slice(0, 10);
  }

  /** The exact phrase a human must type before anything is signed. */
  confirmText(planId: string): string {
    return `${this.formatBase(this.amountIn)} | ${planId.slice(2)}`;
  }

  findCandidateByPlanId(planId: string): { candidate: Candidate; index: number } | null {
    for (let i = 0; i < this.lastCandidates.length; i++) {
      const candidate = this.lastCandidates[i];
      if (candidate && this.planIdOf(candidate) === planId) return { candidate, index: i };
    }
    return null;
  }

  /** Encodes the plan for candidate #index. minProfit is 90% of the quoted net. */
  planData(index: number, minProfitOverride?: bigint): { data: string; minProfit: bigint } | null {
    const candidate = this.candidateAt(index);
    if (!candidate) return null;

    const hops = this.hopsFor(candidate);

    // Negative candidates exist in the table too; a negative minProfit cannot be
    // encoded as uint256. Clamp to zero so the call reverts honestly instead of throwing.
    const computed = (candidate.netProfit * 9n) / 10n;
    const minProfit = minProfitOverride ?? (computed > 0n ? computed : 0n);
    const data = EXECUTOR_ABI.encodeFunctionData("execute", [
      {
        base: tokenOf(this.cfg, this.cfg.baseToken).address,
        amount: this.amountIn,
        minProfit,
        deadline: Math.floor(Date.now() / 1000) + 120,
        hops,
      },
    ]);

    return { data, minProfit };
  }

  /** Read-only: eth_call the plan from the owner. Never sends a transaction. */
  async simulate(index: number, minProfitOverride?: bigint): Promise<SimResult> {
    const plan = this.planData(index, minProfitOverride);
    if (!plan) return { ok: false, error: "no candidate at that index", planData: "0x" };

    const executor = this.cfg.executor;
    const owner = this.cfg.owner;
    if (!executor || !owner) {
      return {
        ok: false,
        error: "config has no executor/owner (deploy first)",
        planData: plan.data,
        reason: "setup",
      };
    }

    // An eth_call to an address with no code succeeds and returns nothing — which looks
    // exactly like a winning trade. Refuse to simulate against a non-contract.
    const code = await this.quoter.provider.getCode(executor);
    if (code === "0x" || code.length <= 2) {
      return { ok: false, error: `no contract code at ${executor}`, planData: plan.data, reason: "setup" };
    }

    try {
      await this.quoter.provider.call({ to: executor, from: owner, data: plan.data });
    } catch (error) {
      // An RPC that dies mid-simulation also lands here. A transport failure is not the chain
      // saying no, so it must not be booked as a market verdict.
      const message = (error as { code?: string; message?: string }).code ?? "";
      const setup =
        message === "NETWORK_ERROR" || message === "TIMEOUT" || message === "SERVER_ERROR";
      return {
        ok: false,
        error: decodeRevert(error),
        planData: plan.data,
        reason: setup ? "setup" : "revert",
      };
    }

    let gas: string | undefined;
    try {
      const estimate = await this.quoter.provider.estimateGas({ to: executor, from: owner, data: plan.data });
      gas = estimate.toString();
    } catch {
      /* owner may hold no gas funds on a bare fork */
    }

    return { ok: true, gas, planData: plan.data };
  }

  /*//////////////////////////////////////////////////////////////
                                FORMATTING
    //////////////////////////////////////////////////////////////*/

  formatBase(amount: bigint): string {
    return `${formatUnits(amount, this.baseToken.decimals)} ${this.baseToken.symbol}`;
  }

  describe(cycle: Cycle): string {
    return cycle.legs
      .map((leg) => {
        const inSym = tokenOf(this.cfg, leg.tokenIn).symbol;
        const outSym = tokenOf(this.cfg, leg.tokenOut).symbol;
        const fee = leg.dex === "v3" || leg.dex === "v3-02" ? ` ${leg.fee / 10_000}%` : "";
        return `${inSym}->${outSym} [${leg.venueId}${fee}]`;
      })
      .join("  ");
  }
}

/** Turns a provider revert into `ErrorName(args...)` when it is one of ours. */
export function decodeRevert(error: unknown): string {
  const data = (error as { data?: unknown }).data;
  if (typeof data === "string" && data.startsWith("0x")) {
    try {
      const parsed = EXECUTOR_ABI.parseError(data);
      if (parsed) return `${parsed.name}(${parsed.args.map((a) => a.toString()).join(", ")})`;
    } catch {
      /* not ours */
    }
  }
  const message = (error as Error).message ?? "reverted";
  return message.split("\n")[0]?.slice(0, 200) ?? "reverted";
}
