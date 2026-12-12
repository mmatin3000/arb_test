import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Paper-trading ledger and P&L.
 *
 * Paper mode assumes every attempt fills at the price it was quoted. That assumption is stated,
 * not hidden, and it is what makes the number a *band* rather than a single claim:
 *
 *   upper   every attempt fills at its quoted net (no adverse slippage, no missed bundle)
 *   observed what actually happened in simulation: filled attempts book the quoted net,
 *            reverted attempts book the gas they would have burned
 *   lower   every attempt reverts, paying gas only
 *
 * The upper figure is the best case this strategy could produce at quoted prices; live results
 * sit at or below it because execution is only ever worse than a quote, never better. Reading it
 * as "money earned" is the mistake — reading it as a ceiling is correct.
 *
 * Per-row verdict:
 *   fill         - simulated clean, books the quoted net (already net of loan fee and gas)
 *   revert       - simulated and did not fill; books the gas alone, plus the reason
 *   missed       - known but untaken; excluded from every total ("no trade" != "a trade that lost")
 *   unverifiable - the attempt was never simulated at all (no executor deployed, no code at the
 *                  executor address, RPC unreachable). This books NOTHING: a missing deploy is a
 *                  gap in the setup, not evidence about the market. Booking it as a revert would
 *                  put a gas loss and a "market said no" into the band for a market that was
 *                  never asked.
 */

export type Verdict = "fill" | "revert" | "missed" | "unverifiable";

export interface TradeRecord {
  at: string;
  mode: "paper" | "live";
  chain: string;
  chainId: number;
  base: string;
  decimals: number;
  /** Borrowed size, in base-token base units. */
  amountRaw: string;
  route: string;
  netBps: number;
  /**
   * What the quote implied for this attempt, in base units — always recorded, including on a
   * revert. This is what the upper band is built from; without it a revert loses the very
   * number that makes the band computable.
   */
  quotedNetRaw?: string;
  /** What the paper model books for this attempt: quoted net on fill, -gas on revert. */
  netProfitRaw: string;
  gasCostRaw?: string;
  verdict: Verdict;
  planId?: string;
  note?: string;
}

export interface LedgerSummary {
  trades: number;
  fills: number;
  reverts: number;
  /** Rows that were never simulated (no executor, no code, RPC down). Not part of `trades`. */
  unverifiable: number;

  /** Everything below is in base-token base units unless the name says otherwise. */

  /** Observed: fills at quoted net, reverts at -gas. */
  observedRaw: string;
  /** Alias kept for callers that predate the band; equals observedRaw. */
  realizedRaw: string;
  observed: string;
  realized: string;

  /** Upper band: every attempted trade fills at its quoted net. */
  upperRaw: string;
  upper: string;
  /** Lower band: every attempted trade reverts, paying gas only. */
  lowerRaw: string;
  lower: string;

  /** Observed over the total borrowed size. */
  observedBps: number;
  /** Alias for observedBps. */
  realizedBps: number;
  upperBps: number;
  lowerBps: number;

  gasSpentRaw: string;
  gasSpent: string;
  /** Share of attempts whose simulation passed, 0..1. */
  successRate: number;
  best?: TradeRecord;
  worst?: TradeRecord;
  /** Cumulative observed, oldest first. */
  equity: string[];
  /** Largest peak-to-trough fall in the observed curve, as a positive magnitude. */
  maxDrawdownRaw: string;
  maxDrawdown: string;
}

const INTEGER_RE = /^-?\d+$/;

/** Formats base units as a decimal string without pulling in ethers. */
export function formatUnits(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = abs % scale;
  const padded = fraction.toString().padStart(decimals, "0").replace(/0+$/, "");
  const body = padded.length > 0 ? `${whole}.${padded}` : whole.toString();
  return negative && body !== "0" ? `-${body}` : body;
}

/**
 * Classifies a row as written by an older build. Before the `unverifiable` verdict existed, a
 * failed simulation was booked as `revert` whatever the cause, so a week with no deployed
 * executor read as "the market refused every trade" — 37 rows of gas losses from a deployment gap.
 * The note text is the only evidence those rows carry, so the reclassification is done here, at
 * read time, where it also repairs data already on disk.
 */
const SETUP_FAILURE_RE = /no executor\/owner|no contract code at|deploy first/i;

export function isSetupFailure(record: TradeRecord): boolean {
  if (record.verdict === "unverifiable") return true;
  if (record.verdict !== "revert") return false;
  return SETUP_FAILURE_RE.test(record.note ?? "");
}

function parse(raw: string | undefined, label: string, fallback = 0n): bigint {
  if (raw === undefined) return fallback;
  if (!INTEGER_RE.test(raw)) {
    throw new Error(`ledger: ${label} must be an integer string, got "${raw}"`);
  }
  return BigInt(raw);
}

/**
 * Summarises records. Pure, so the numbers can be tested without touching a file.
 * All arithmetic stays in integer base units; formatting happens at the end.
 */
export function summarize(records: TradeRecord[], decimals: number): LedgerSummary {
  let observed = 0n;
  let upper = 0n;
  let lower = 0n;
  let gasSpent = 0n;
  let borrowed = 0n;
  let fills = 0;
  let reverts = 0;
  let unverifiable = 0;
  let best: TradeRecord | undefined;
  let worst: TradeRecord | undefined;
  let peak = 0n;
  let maxDrawdown = 0n;
  const equity: string[] = [];

  for (const record of records) {
    // Neither of these is a trade. `missed` was never attempted; `unverifiable` was attempted but
    // never simulated, so it carries no information about execution.
    if (record.verdict === "missed") continue;

    // An unverifiable row still carries a real quote. Quotes need no executor, so the upper band
    // stays computable — but nothing else does: no gas was spent, no simulation ran, and counting
    // it as a trade would invent a market verdict from a deployment gap.
    if (isSetupFailure(record)) {
      unverifiable += 1;
      upper += parse(record.quotedNetRaw, "quotedNetRaw");
      // Include the size in the denominator too, or the upper ratio silently shrinks: `upper` is
      // defined as "every attempt filled at its quote", so each attempt contributes both its
      // quoted profit and the size it would have borrowed.
      const quotedAmount = parse(record.amountRaw, "amountRaw");
      if (quotedAmount > 0n) borrowed += quotedAmount;
      continue;
    }

    const booked = parse(record.netProfitRaw, "netProfitRaw");
    const gas = parse(record.gasCostRaw, "gasCostRaw");
    // Old rows predate quotedNetRaw: for a fill the booked value *is* the quote; for a revert
    // the quote is unknown, so fall back to the booked value rather than inventing one.
    const quoted = parse(record.quotedNetRaw, "quotedNetRaw", booked);

    gasSpent += gas;
    observed += booked;
    upper += quoted;
    lower += -gas;

    if (record.verdict === "fill") fills += 1;
    else reverts += 1;

    const amount = parse(record.amountRaw, "amountRaw");
    if (amount > 0n) borrowed += amount;

    peak = observed > peak ? observed : peak;
    const drawdown = peak - observed;
    if (drawdown > maxDrawdown) maxDrawdown = drawdown;

    equity.push(formatUnits(observed, decimals));
    if (!best || booked > parse(best.netProfitRaw, "netProfitRaw")) best = record;
    if (!worst || booked < parse(worst.netProfitRaw, "netProfitRaw")) worst = record;
  }

  const attempts = fills + reverts;
  const ratioBps = (value: bigint): number => (borrowed > 0n ? Number((value * 10_000n) / borrowed) : 0);

  return {
    trades: attempts,
    fills,
    reverts,
    unverifiable,
    observedRaw: observed.toString(),
    realizedRaw: observed.toString(),
    observed: formatUnits(observed, decimals),
    realized: formatUnits(observed, decimals),
    upperRaw: upper.toString(),
    upper: formatUnits(upper, decimals),
    lowerRaw: lower.toString(),
    lower: formatUnits(lower, decimals),
    observedBps: ratioBps(observed),
    realizedBps: ratioBps(observed),
    upperBps: ratioBps(upper),
    lowerBps: ratioBps(lower),
    gasSpentRaw: gasSpent.toString(),
    gasSpent: formatUnits(gasSpent, decimals),
    successRate: attempts > 0 ? fills / attempts : 0,
    best,
    worst,
    equity,
    maxDrawdownRaw: maxDrawdown.toString(),
    maxDrawdown: formatUnits(maxDrawdown, decimals),
  };
}

/**
 * Append-only JSONL ledger. A corrupt line is skipped rather than throwing: losing the ledger
 * must never stop the trading loop, and a half-written last line is the normal failure mode.
 */export class PaperLedger {
  readonly path: string;
  readonly decimals: number;
  /** Chain this ledger was opened for; used to notice a config switch. */
  readonly chain: string;
  private records: TradeRecord[] = [];

  constructor(path: string, decimals: number, chain = "") {
    this.path = path;
    this.decimals = decimals;
    this.chain = chain;
    mkdirSync(dirname(path), { recursive: true });
    this.replay();
    // Create the file even when nothing gets booked. A session that runs for an hour and finds
    // no opportunity must still leave evidence: otherwise "ran and found nothing" is
    // indistinguishable from "never ran", and the report cannot tell you which happened.
    if (!existsSync(path)) writeFileSync(path, "", "utf8");
  }

  /** True when this ledger still describes the given engine's chain and base token. */
  matches(chain: string, decimals: number): boolean {
    return this.chain === chain && this.decimals === decimals;
  }

  private replay(): void {
    if (!existsSync(this.path)) return;
    const text = readFileSync(this.path, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as TradeRecord;
        // Skip anything that would make the summary throw: one bad line must not be able to
        // take down /api/state. The loop keeps running on the rows that do parse.
        if (typeof parsed.verdict !== "string") continue;
        if (typeof parsed.netProfitRaw !== "string" || !INTEGER_RE.test(parsed.netProfitRaw)) continue;
        if (parsed.quotedNetRaw !== undefined && !INTEGER_RE.test(String(parsed.quotedNetRaw))) continue;
        this.records.push(parsed);
      } catch {
        /* truncated last line after a crash — ignore */
      }
    }
  }

  book(record: TradeRecord): void {
    this.records.push(record);
    try {
      appendFileSync(this.path, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      /* a full disk must not break the loop; the in-memory record still counts */
    }
  }

  get all(): TradeRecord[] {
    return [...this.records];
  }

  summary(): LedgerSummary {
    return summarize(this.records, this.decimals);
  }
}
