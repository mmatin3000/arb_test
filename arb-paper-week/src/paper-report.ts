/**
 * Reads paper ledgers and reports the band side by side across chains.
 *
 * The question this answers is not "how much did it make" but "can this strategy clear its own
 * costs on any chain at all". So it prints the upper band next to the break-even line the config
 * implies: if upper never clears break-even, no execution improvement will save the strategy,
 * and that is worth knowing before anyone buys a paid RPC endpoint.
 *
 * Every ledger in a directory is pooled per chain. A 7-day session interrupted by a reboot
 * leaves several segment files; reading only the newest would silently drop days 1-6 and report
 * "day 7 says dead" from day-7 evidence alone. Pooling makes a week split across runs report as
 * one week, and the report says how many segments it pooled.
 *
 *   npx tsx src/paper-report.ts                      # pool every ledger per chain in logs/paper
 *   npx tsx src/paper-report.ts logs/paper           # a specific directory
 *   npx tsx src/paper-report.ts logs/paper --json     # machine-readable
 *   npx tsx src/paper-report.ts --ledger logs/a.jsonl # one ledger only, no pooling
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { summarize, type TradeRecord, type LedgerSummary } from "./paper.js";
// The near-miss threshold is the cost a route must overcome to break even, so it is derived from the
// flash premium rather than written as -5. Hardcoding it duplicated FLASH_LOAN_FEE_BPS: identical
// today, silently wrong the moment a 0-fee source (Balancer) or a different pool is used - and the
// report would then call a genuine near miss "far" or vice versa.
import { FLASH_LOAN_FEE_BPS } from "./quote.js";

const here = dirname(fileURLToPath(import.meta.url));
const botRoot = join(here, "..");

interface Session {
  chainKey: string;
  chainId: number;
  base: string;
  decimals: number;
  paths: string[];
  records: TradeRecord[];
  summary: LedgerSummary;
  emptySegments: number;
  rounds?: RoundTelemetry;
  error?: string;
}

/**
 * What the per-round NDJSON says. This is the only evidence that separates "the market was quiet"
 * from "the scanner was blind": an empty ledger looks identical in both cases, and a week that
 * cannot tell them apart answers nothing.
 */
interface RoundTelemetry {
  rounds: number;
  routable: number;
  cleared: number;
  blind: number;
  rpcCalls: number;
  seconds: number;
  firstAt: string;
  lastAt: string;
  largestBlindStreak: number;
  /** Best candidate edge per round. How close the universe actually got. */
  bestBpsMin: number | null;
  bestBpsMax: number | null;
  bestBpsMedian: number | null;
  /** Rounds whose best candidate was within the flash premium of breaking even - near misses. */
  nearMisses: number;
  /** Distinct near-miss events: consecutive near-miss rounds collapsed into one. */
  nearEpisodes: number;
  /** How many rounds carried edge data at all. A conclusion needs more than a handful. */
  bestBpsSamples: number;
  /** Timestamp of the last round that carried edge data, so the observation span can be judged. */
  lastEdgeAt: string;
  /** Timestamp of the FIRST round that carried edge data. Not the same as firstAt: a run resumed
   * after a build change has old rounds with no edge field, and using firstAt measured back to them. */
  firstEdgeAt: string;
  /** The single best route seen across the whole run, with its edge. */
  topBps: number | null;
  topRoute: string | null;
  /** Lines in the round log that were not valid JSON (a crash can leave a partial last line). */
  badLines: number;
}

interface RoundRow {
  type?: string;
  at?: string;
  routable?: number;
  cleared?: number;
  rpcCalls?: number;
  seconds?: number;
  bestBps?: number | null;
  bestRoute?: string | null;
}

/** File-name prefixes that can carry a chain's round log; the file name is not the chain id. */
function fileStems(chainKey: string): string[] {
  switch (chainKey) {
    case "1":
      return ["mainnet", "ethereum"];
    case "8453":
      return ["base"];
    case "56":
      return ["bsc"];
    default:
      return [chainKey.toLowerCase()];
  }
}

/** Reads every <chain>-*.rounds.jsonl next to the ledgers and folds them into one block. */
function readRounds(dir: string, chainKey: string): RoundTelemetry | undefined {
  const stems = fileStems(chainKey);
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".rounds.jsonl") && stems.includes(f.split("-")[0]!.toLowerCase())
  );
  if (files.length === 0) return undefined;

  let rounds = 0;
  let routable = 0;
  let cleared = 0;
  let blind = 0;
  let rpcCalls = 0;
  let seconds = 0;
  let firstAt = "";
  let lastAt = "";
  let streak = 0;
  let largestBlindStreak = 0;
  const bestList: number[] = [];
  let nearMisses = 0;
  let nearEpisodes = 0;
  let lastNearAt: string | null = null;
  let topBps: number | null = null;
  let topRoute: string | null = null;
  let lastEdgeAt = "";
  let firstEdgeAt = "";
  let badLines = 0;

  for (const file of files.sort()) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), "utf8").replace(/^\uFEFF/, "");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: RoundRow;
      try {
        row = JSON.parse(trimmed) as RoundRow;
      } catch {
        badLines++;
        continue;
      }
      if (row.type !== "round") continue;
      rounds++;
      routable += row.routable ?? 0;
      cleared += row.cleared ?? 0;
      rpcCalls += row.rpcCalls ?? 0;
      seconds += row.seconds ?? 0;
      if (row.at) {
        if (!firstAt) firstAt = row.at;
        lastAt = row.at;
      }
      if ((row.routable ?? 0) === 0) {
        blind++;
        streak++;
        if (streak > largestBlindStreak) largestBlindStreak = streak;
      } else {
        streak = 0;
      }

      // Only rounds from builds that recorded the edge can contribute; older rows have no field.
      if (typeof row.bestBps === "number") {
        bestList.push(row.bestBps);
        if (row.at) {
          lastEdgeAt = row.at;
          // Only set once: this is the start of the edge observation, not of the whole run.
          if (!firstEdgeAt) firstEdgeAt = row.at;
        }        // "Close" means the best candidate was indistinguishable from the floor: within the flash
        // premium of breaking even. Those are the rounds a slightly better universe could have
        // flipped. Derived, not hardcoded - see the import note.
        if (row.bestBps >= -Number(FLASH_LOAN_FEE_BPS)) {
          nearMisses++;
          // Consecutive near-miss rounds are ONE event, not N. Two rounds 60 s apart at -2 bps is a
          // blip that a single re-quote would chase; the same count split across hours is a market
          // condition. The count alone cannot tell them apart, so track the clusters too.
          if (lastNearAt && row.at !== undefined) {
            const gapMin =
              (Date.parse(row.at) - Date.parse(lastNearAt)) / 60_000;
            if (gapMin > 10) nearEpisodes++;
          } else {
            nearEpisodes++;
          }
          if (row.at) lastNearAt = row.at;
        }
        if (topBps === null || row.bestBps > topBps) {
          topBps = row.bestBps;
          topRoute = row.bestRoute ?? null;
        }
      }
    }
  }

  if (rounds === 0) return undefined;
  bestList.sort((a, b) => a - b);
  return {
    rounds,
    routable,
    cleared,
    blind,
    rpcCalls,
    seconds,
    firstAt,
    lastAt,
    largestBlindStreak,
    bestBpsMin: bestList[0] ?? null,
    bestBpsMax: bestList[bestList.length - 1] ?? null,
    bestBpsMedian: bestList.length > 0 ? bestList[Math.floor(bestList.length / 2)]! : null,
    nearMisses,
    nearEpisodes,
    bestBpsSamples: bestList.length,
    lastEdgeAt,
    firstEdgeAt,
    topBps,
    topRoute,
    badLines,
  };
}

/** Parses one ledger file's rows. Kept single-purpose; pooling happens in loadDir. */
function parseRows(path: string): { records: TradeRecord[]; error?: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    return { records: [], error: (error as Error).message };
  }
  const records: TradeRecord[] = [];
  let bad = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as TradeRecord;
      if (row && typeof row.chainId === "number" && row.verdict) records.push(row);
    } catch {
      bad++;
    }
  }
  return { records, error: bad > 0 ? `${bad} unreadable line(s) skipped` : undefined };
}

/** Human label for a chain id; the report is read by a person, not a script. */
function chainLabel(chainId: number): string {
  switch (chainId) {
    case 1:
      return "ethereum";
    case 8453:
      return "base";
    case 56:
      return "bsc";
    default:
      return `chain ${chainId}`;
  }
}

/** Minutes between two ISO timestamps; 0 when either is missing or unparseable. */
function minutesBetween(from: string, to: string): number {
  if (!from || !to) return 0;
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, (b - a) / 60_000);
}

/** Infinity-safe bps for a band value; the summary already guards the divide. */
function pct(bps: number): string {
  const sign = bps > 0 ? "+" : "";
  return `${sign}${bps.toFixed(1)} bps`;
}

export function loadDir(dir: string, only?: string): Session[] {
  // Per-round telemetry files also end in .jsonl, and they are NOT ledger segments: readRounds()
  // reads them. Including them here made "10 segment(s) pooled, 7 empty" out of 5 ledgers (the
  // five .rounds.jsonl files each parsed to zero TradeRecords and were counted as empty segments),
  // so the report overstated how many ledger segments were pooled.
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".rounds.jsonl"));
  const byChain = new Map<string, string[]>();

  /** An empty ledger has no rows to identify it, so fall back to the name the runner gave it. */
  const chainOfFile = (file: string): string => {
    const stem = basename(file).split("-")[0]!.toLowerCase();
    if (stem === "mainnet" || stem === "ethereum") return "1";
    if (stem === "base") return "8453";
    if (stem === "bsc") return "56";
    return "unknown";
  };

  // Parse once, group by chain, then pool. Identity comes from the rows when they exist, so a
  // renamed file cannot make BSC look like Ethereum; an empty ledger falls back to its filename.
  const parsed = new Map<string, { records: TradeRecord[]; error?: string }>();
  for (const file of files) {
    const path = join(dir, file);
    parsed.set(path, parseRows(path));
    const { records } = parsed.get(path)!;
    const first = records[0];
    const key = first ? `${first.chainId}` : chainOfFile(file);
    if (only && key !== only) continue;
    const segments = byChain.get(key);
    if (segments) segments.push(path);
    else byChain.set(key, [path]);
  }

  const sessions: Session[] = [];
  for (const [key, paths] of byChain) {
    // Pool every segment. summarize() sums quoted/booked/gas linearly over records, so pooling
    // the records before summarising is exact aggregation - a week in pieces reads as one week.
    const pooled: TradeRecord[] = [];
    const parseErrors: string[] = [];
    let emptySegments = 0;
    let chainId = Number(key);
    let base = "";
    let decimals: number | undefined;
    for (const path of paths) {
      const { records, error } = parsed.get(path)!;
      if (error) parseErrors.push(`${basename(path)}: ${error}`);
      const first = records[0];
      if (!first) {
        emptySegments++;
        continue;
      }
      chainId = first.chainId;
      base = base || first.base;
      decimals = decimals ?? first.decimals;
      pooled.push(...records);
    }
    const dec = decimals ?? 18;
    const error =
      parseErrors.length > 0
        ? parseErrors.join("; ")
        : emptySegments > 0
          ? `${paths.length} segment(s) pooled, ${emptySegments} empty (ran, nothing booked)`
          : paths.length > 1
            ? `${paths.length} segments pooled`
            : undefined;
    sessions.push({
      chainKey: key,
      chainId: Number.isFinite(chainId) ? chainId : 0,
      base: base || chainLabel(Number.isFinite(chainId) ? chainId : 0),
      decimals: dec,
      paths,
      records: pooled,
      summary: summarize(pooled, dec),
      emptySegments,
      rounds: readRounds(dir, key),
      error,
    });
  }
  return sessions.sort((a, b) => a.chainId - b.chainId);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`arb-bot paper report

  [dir]              directory of ledgers (default logs/paper)
  --ledger <path>    read one specific ledger instead of a directory
  --json             machine-readable output

The report shows the upper/observed/lower band per chain next to the break-even line the
config implies. Every ledger in the directory is pooled per chain - a week interrupted by a
reboot produces several segments, and they report as one week. upper is a ceiling, not a
return. If no chain clears break-even, the verdict says so - no amount of extra hardware
changes that.`);
    return;
  }

  const wantJson = argv.includes("--json");
  const ledgerFlag = argv.indexOf("--ledger");
  const explicit = ledgerFlag >= 0 ? argv[ledgerFlag + 1] : undefined;
  const positional = argv.filter((a) => !a.startsWith("--") && a !== explicit)[0];
  // A single .jsonl path is a file, not a directory. Accept it the same way --ledger does, so
  // "report this one session" does not require knowing which flag to reach for.
  const rawFile = explicit ?? (positional && positional.endsWith(".jsonl") ? positional : undefined);
  const oneFile = rawFile ? (isAbsolute(rawFile) ? rawFile : resolve(process.cwd(), rawFile)) : undefined;

  let sessions: Session[];
  if (oneFile) {
    const { records, error } = parseRows(oneFile);
    const first = records[0];
    sessions = [
      {
        chainKey: first ? String(first.chainId) : "unknown",
        chainId: first?.chainId ?? 0,
        base: first?.base ?? "?",
        decimals: first?.decimals ?? 18,
        paths: [oneFile],
        records,
        summary: summarize(records, first?.decimals ?? 18),
        emptySegments: 0,
        error,
      },
    ];
  } else {
    // A path given by the reader is relative to where they are standing; only the default is
    // relative to the bot directory. Resolving a user's path against the repo silently pointed
    // the report at a different file than the one they named.
    const dir = positional ? (isAbsolute(positional) ? positional : resolve(process.cwd(), positional)) : join(botRoot, "logs/paper");
    if (!existsSync(dir)) {
      console.error(`no such directory: ${dir}\nRun a session first: npx tsx src/paper-run.ts --minutes 60`);
      process.exit(2);
    }
    sessions = loadDir(dir);
    if (sessions.length === 0) {
      console.error(`no ledgers in ${dir}\nRun a session first: npx tsx src/paper-run.ts --minutes 60`);
      process.exit(2);
    }
  }

  if (wantJson) {
    const payload = sessions.map((s) => ({
      chain: s.chainKey,
      chainId: s.chainId,
      base: s.base,
      ledgers: s.paths,
      trades: s.summary.trades,
      fills: s.summary.fills,
      reverts: s.summary.reverts,
      unverifiable: s.summary.unverifiable,
      upperBps: s.summary.upperBps,
      observedBps: s.summary.observedBps,
      lowerBps: s.summary.lowerBps,
      successRate: s.summary.successRate,
      gasSpent: s.summary.gasSpent,
      rounds: s.rounds ?? null,
      error: s.error,
    }));
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const segmentCount = sessions.reduce((sum, s) => sum + s.paths.length, 0);
  console.log(`\npaper band report — ${sessions.length} chain(s), ${segmentCount} ledger segment(s) pooled\n`);
  console.log(
    "chain".padEnd(10) +
      "base".padEnd(6) +
      "trades".padStart(6) +
      "fills".padStart(7) +
      "reverts".padStart(9) +
      "upper".padStart(12) +
      "observed".padStart(12) +
      "lower".padStart(12) +
      "  verdict"
  );
  console.log("-".repeat(88));

  let anyPositiveUpper = false;
  let totalTrades = 0;
  let totalUnverifiable = 0;
  for (const s of sessions) {
    const sm = s.summary;
    totalTrades += sm.trades;
    totalUnverifiable += sm.unverifiable;
    const negativeUpper = sm.upperBps <= 0;
    // A ceiling below zero means the strategy loses money even when every attempt fills.
    // "no attempts" was wrong when attempts exist but could not be simulated: the row would say
    // "no attempts" while the line right under it reports rows that were attempted.
    const verdict =
      sm.trades === 0
        ? sm.unverifiable > 0
          ? "not simulated"
          : "no attempts"
        : negativeUpper
          ? "dead"
          : "worth watching";
    if (!negativeUpper && sm.trades > 0) anyPositiveUpper = true;
    console.log(
      `${chainLabel(s.chainId).padEnd(10)}` +
        `${s.base.padEnd(6)}` +
        `${sm.trades}`.padStart(6) +
      `${sm.fills}`.padStart(7) +
        `${sm.reverts}`.padStart(9) +
        `${pct(sm.upperBps)}`.padStart(12) +
        `${pct(sm.observedBps)}`.padStart(12) +
        `${pct(sm.lowerBps)}`.padStart(12) +
        `  ${verdict}`
    );
    if (s.error) console.log(`  ! ${s.error}`);
    if (sm.unverifiable > 0) {
      // The most important line in the report when it appears: these rows were never simulated,
      // so every "the market said no" drawn from them would be fiction.
      // They DO still contribute to `upper`: the quote needs no executor, only the simulation does.
      // Saying "excluded from every band" contradicted the upper figure printed right above it.
      console.log(
        `  ! ${sm.unverifiable} row(s) could not be simulated (no executor / no contract code / RPC down).` +
          ` They are not trades: excluded from fills, gas and the observed/lower bands. Their quoted` +
          ` edge still counts in upper, because quoting needs no executor. Deploy the executor and re-run.`
      );
    }
    if (s.rounds) {
      const r = s.rounds;
      // The line that makes silence honest: rounds scanned and routable quotes prove the scanner
      // was alive. Without it an empty chain and a broken RPC endpoint print the same row.
      console.log(
        `  · ${r.rounds} round(s), ${r.routable} routable quote(s), ${r.cleared} cleared, ` +
          `${r.blind} blind, ${r.rpcCalls} rpc call(s)`
      );
      // A rounded line can be left by a crash mid-write; rounding loss is tiny but silent. Say it.
      if (r.badLines > 0) {
        console.log(`  ! ${r.badLines} unreadable line(s) in the round telemetry were skipped`);
      }
      if (r.largestBlindStreak >= 3) {
        console.log(`  ! longest blind streak: ${r.largestBlindStreak} round(s) — suspect the endpoint, not the market`);
      }
      // How close did it get? This is the number that decides what to try next, and until now it
      // was computed every round and discarded.
      // How close did it get? This is the number that decides what to try next, and until now it
      // was computed every round and discarded.
      //
      // A count threshold is the wrong test: 20 rounds of a rock-stable value is one finding, not
      // twenty, and an arbitrary "<20" made BSC (20 samples) print a conclusion while mainnet (19)
      // printed "too few" - the same evidence, opposite verdicts. What actually matters is whether
      // the observation SPANS time and is not a single sample.
      const edgeSamples = r.bestBpsSamples;
      if (r.topBps !== null && r.cleared === 0) {
        const median = r.bestBpsMedian ?? 0;
        console.log(
          `  ~ best edge seen: ${pct(r.topBps)}  (median best ${pct(median)}, worst ${pct(r.bestBpsMin ?? 0)})`
        );
        console.log(`    ${r.topRoute ?? "?"}`);

        const spanMinutes = minutesBetween(r.firstEdgeAt, r.lastEdgeAt);
        const spread = (r.bestBpsMax ?? 0) - (r.bestBpsMin ?? 0);
        // 30 minutes of a stable spread is not a week. The recommendation that follows ("widen the
        // token set") is a multi-day judgement, so demand hours before making it - the same rule the
        // runbook applies to the verdict itself: one good hour is noise, not an edge.
        if (spanMinutes < 180) {
          console.log(
            `    only ${spanMinutes.toFixed(0)} min of edge data across ${edgeSamples} round(s) — too` +
              ` short to recommend anything. Let it run for a few hours first.`
          );
        } else if (r.nearMisses > 0) {
          // A handful of near misses in hundreds of rounds is noise, not a signal. Reporting "1 of
          // 307 came within 5 bps" as "a floor/size question" overstates it: 0.3% of rounds is what
          // a random walk produces, and acting on it would be reading tea leaves.
          const rate = r.nearMisses / edgeSamples;
          // 3 in 15869 is 0.02%, which toFixed(1) printed as "0.0%" — read as "none at all".
          const rateText = rate < 0.001 ? "<0.1" : (rate * 100).toFixed(1);
          const verdictWord =
            rate >= 0.05
              ? `a floor/size question, not a universe question`
              : `too rare to act on (${rateText}% of rounds) — treat as noise, not a signal`;
          console.log(
            `    ${r.nearMisses} of ${edgeSamples} round(s) came within ${Number(FLASH_LOAN_FEE_BPS)} bps of breaking even over` +
              ` ${spanMinutes.toFixed(0)} min — ${verdictWord}`
          );
          // Rounds are not events. Two adjacent rounds at -2 bps is one blip; the same two an hour
          // apart are two chances. Printing only the round count hides which one you have.
          if (r.nearEpisodes !== r.nearMisses) {
            console.log(
              `    (those rounds collapse to ${r.nearEpisodes} distinct event(s) — near misses less than` +
                ` 10 min apart are one episode)`
            );
          }
          if (rate < 0.05) {
            console.log(
              `    the best over the whole run was ${pct(r.bestBpsMax ?? 0)} against a median of` +
                ` ${pct(r.bestBpsMedian ?? 0)} — judge the run by the median, not the outliers`
            );
          }
        } else {
          console.log(
            `    none of ${edgeSamples} round(s) over ${spanMinutes.toFixed(0)} min came within ${Number(FLASH_LOAN_FEE_BPS)} bps` +
              ` (best ${pct(r.bestBpsMax ?? 0)}, spread ${spread.toFixed(0)} bps): at this size the` +
              ` universe has no near edge. Widening the token set is the lever; more hardware is not`
          );
        }
      } else if (r.topBps === null) {
        // Silence here used to mean "the field was absent" and looked identical to "nothing to
        // report". A session started before the field existed writes rows without it, and only a
        // process restart changes that - so say so instead of printing nothing.
        console.log(
          `  · no edge data: this session's rounds were written by a build that did not record it.` +
            ` Restart the run (same ledger dir, it pools) to start recording the closest edge.`
        );
      }
    } else {
      console.log(`  · no round telemetry (start the runner with --log-rounds to record it)`);
    }
  }

  // Break-even: gas + Aave premium, measured per attempt and averaged. Using the first row's
  // raw gas against its own amount understated nothing but produced 0.0 bps when the row had no
  // gasCostRaw, which read as "gas is free".
  const priced = sessions.flatMap((s) =>
    s.records.filter((r) => r.verdict !== "missed" && r.gasCostRaw && r.amountRaw)
  );
  const gasBps =
    priced.length > 0
      ? priced.reduce((sum, r) => {
          const gas = BigInt(r.gasCostRaw!);
          const amount = BigInt(r.amountRaw) || 1n;
          return sum + Number((gas * 10_000n) / amount);
        }, 0) / priced.length
      : 0;
  const premiumBps = 5;
  const breakEven = gasBps + premiumBps;

  console.log("");
  if (priced.length === 0) {
    // netBps already subtracts the flash premium AND gas - that is what "net" means in this code
    // (engine.netProfit = gross - flashFee - gasCost). So a small negative best edge is far closer
    // to viable than a raw "break-even" framing suggests. Saying "gas is usually 10-16 bps" here was
    // wrong twice over: it implied break-even is 15-21 bps, when the printed edge is already net of
    // measured gas, and it ignored that gas is currently ~0.0 bps.
    console.log(`break-even: the printed edges are ALREADY net of flash fee + measured gas.`);
    console.log(`A best edge of -2 bps means a route 2 bps short of paying for itself, not 20.`);
  } else {
    console.log(`break-even at this size: ~${breakEven.toFixed(1)} bps (gas ${gasBps.toFixed(1)} + flash ${premiumBps})`);
  }
  console.log("upper is a ceiling, not a return: execution can only land at or below it.");
  console.log("");

  if (totalTrades === 0) {
    // No attempt was ever simulated, so there is no observed band to read. Saying "upper never
    // clears zero" here would be the report inventing a verdict from an empty file - and it did: a
    // run with 1,592 rounds and 198,952 routable quotes printed "the edge is not there" while the
    // ledger held nothing at all. The honest answer is that this session produced no evidence yet.
    console.log("VERDICT: no verdict — nothing was ever simulated, so there is no observed band to read.");
    console.log("");
    if (totalUnverifiable > 0) {
      // Candidates DID clear the floor and WERE booked; only the simulation failed because there
      // is no executor. Their quotes define `upper` (quoting needs no executor) - and printing
      // "no band to read" without that fact buried a +58 bps ceiling under a no-verdict line for
      // a whole week of paper running.
      const quoted = sessions.filter((s) => s.summary.unverifiable > 0);
      console.log(`${totalUnverifiable} attempt(s) cleared the floor but could not be simulated:`);
      console.log("no executor/owner in the config (or no contract at the address), so there is");
      console.log("nothing to execute against. Their quotes are real - quoting needs no executor -");
      console.log("so the ceiling is known:");
      for (const s of quoted) {
        console.log(
          `  ${chainLabel(s.chainId).padEnd(10)} ${String(s.summary.unverifiable).padStart(3)} quoted attempt(s)  upper ${pct(s.summary.upperBps)}`
        );
      }
      console.log("");
      console.log("That ceiling is QUOTES ONLY: nothing was filled, no gas was spent, and `observed`");
      console.log("stays empty until a simulation runs. Deploy the executor (arb-contract-deploy),");
      console.log("set executor/owner in the config, then re-run - otherwise `observed` can never be filled.");
    } else {
      console.log("The scanner ran: the round telemetry above shows it quoting every round.");
      console.log("The ledger is empty because no candidate cleared the floor and got simulated,");
      console.log("or because a simulation could not run (no executor deployed).");
    }
    console.log("");
    console.log("What you CAN read from this run: the round telemetry. Rounds with routable > 0");
    console.log("prove the scanner sees live prices; cleared counts tell you whether anything was");
    console.log("ever worth attempting. If cleared is 0 across every round, the universe at this");
    console.log("size produces no edge above the floor - that IS a result, just not a band.");
  } else if (!anyPositiveUpper) {
    console.log("VERDICT: upper never clears zero on any chain.");
    console.log("Every attempt would have to fill at the quoted price just to break even on cost,");
    console.log("and nothing is left over. More hardware, a paid RPC or a faster loop will not fix");
    console.log("this - the edge is not there at this size and universe. Options: widen the token");
    // Gas at 1 WETH measures ~0.0 bps, so "increase size so gas amortises" is dead advice: the
    // binding cost is the 5 bps flash premium, which is a flat RATE and does not shrink with size.
    // Sizing up only helps against a fixed cost, and there is none left to shrink.
    console.log("and pair set, or stop. Sizing up will not help: the binding cost is the 5 bps flash");
    console.log("premium, which is a rate and scales with size, while measured gas is already ~0.0 bps.");
  } else {
    const best = [...sessions].sort((a, b) => b.summary.upperBps - a.summary.upperBps)[0]!;
    console.log(`VERDICT: ${chainLabel(best.chainId)} (${best.base}) shows a positive upper band (${pct(best.summary.upperBps)}).`);
    console.log(`Before spending anything, confirm observed is also positive (${pct(best.summary.observedBps)})`);
    console.log("and that it survives a full week: one good hour is noise, not an edge.");
  }
  console.log("");
}

/** Run main only when invoked as a script; tests import loadDir and must not trigger output. */
const invokedDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href;
  } catch {
    return false;
  }
})();
if (invokedDirectly) main();
