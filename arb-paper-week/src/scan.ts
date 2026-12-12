import { Wallet, keccak256 } from "ethers";
import { Engine, type Settings } from "./engine.js";
import { submitWithResubmission } from "./relay.js";
import { PaperLedger } from "./paper.js";
import { Observer } from "./observe.js";
import { watchHeads, type HeadWatcher } from "./heads.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Options {
  config: string;
  mode: "scan" | "paper" | "live";
  paper: boolean;
  paperAll: boolean;
  paperTrades: number;
  paperLedger?: string;
  amount?: string;
  minBps?: number;
  maxHops?: number;
  top: number;
  simulate: boolean;
  explain: boolean;
  live: boolean;
  relay?: string;
  pick?: number;
  blocks: number;
  blockTimeoutMs: number;
  watch: boolean;
  intervalMs: number;
  maxTrades: number;
  watchMinutes: number;
  ws?: string;
  watchMode: "auto" | "ws" | "poll";
  rpc?: string;
  noBatch: boolean;
  batchSize?: number;
  batchConcurrency?: number;
  json: boolean;
  logFile?: string;
  webhook?: string;
  alertFailures?: number;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    config: "config/mainnet.json",
    mode: "scan",
    paper: false,
    paperAll: false,
    paperTrades: 1,
    top: 5,
    simulate: false,
    explain: false,
    live: false,
    blocks: 3,
    blockTimeoutMs: 15_000,
    watch: false,
    intervalMs: 15_000,
    maxTrades: 1,
    watchMinutes: 60,
    watchMode: "auto",
    noBatch: false,
    json: false,
    logFile: undefined,
    webhook: undefined,
    alertFailures: 3,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--config":
        opts.config = next();
        break;
      case "--amount":
        opts.amount = next();
        break;
      case "--min-bps":
        opts.minBps = Number(next());
        break;
      case "--max-hops":
        opts.maxHops = Number(next());
        break;
      case "--top":
        opts.top = Number(next());
        break;
      case "--simulate":
        opts.simulate = true;
        break;
      case "--paper":
        opts.paper = true;
        opts.mode = "paper";
        opts.simulate = true;
        break;
      case "--paper-all":
        opts.paperAll = true;
        break;
      case "--paper-trades":
        opts.paperTrades = Number(next());
        break;
      case "--ledger":
        opts.paperLedger = next();
        break;
      case "--explain":
        opts.explain = true;
        opts.simulate = true;
        break;
      case "--live":
        opts.live = true;
        opts.mode = "live";
        opts.simulate = true;
        break;
      case "--relay":
        opts.relay = next();
        opts.live = true;
        opts.simulate = true;
        break;
      case "--pick":
        opts.pick = Number(next());
        break;
      case "--blocks":
        opts.blocks = Number(next());
        break;
      case "--block-timeout":
        opts.blockTimeoutMs = Number(next()) * 1000;
        break;
      case "--watch":
        opts.watch = true;
        break;
      case "--interval":
        opts.intervalMs = Number(next()) * 1000;
        break;
      case "--max-trades":
        opts.maxTrades = Number(next());
        break;
      case "--minutes":
        opts.watchMinutes = Number(next());
        break;
      case "--ws":
        opts.ws = next();
        break;
      case "--rpc":
        opts.rpc = next();
        break;
      case "--batch-size":
        opts.batchSize = Number(next());
        break;
      case "--batch-concurrency":
        opts.batchConcurrency = Number(next());
        break;
      case "--no-batch":
        opts.noBatch = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--log-file":
        opts.logFile = next();
        break;
      case "--webhook":
        opts.webhook = next();
        break;
      case "--alert-failures":
        opts.alertFailures = Number(next());
        break;
      case "--watch-mode": {
        const value = next();
        if (value !== "auto" && value !== "ws" && value !== "poll") {
          throw new Error(`--watch-mode must be auto, ws or poll (got ${value})`);
        }
        opts.watchMode = value;
        break;
      }
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(`arb-bot scanner (read-only by default)

  npm run scan -- [options]

  --config <path>     chain config (default config/mainnet.json)
  --amount <decimal>  base-token amount to borrow
  --min-bps <n>       minimum net edge in bps
  --max-hops <2|3>    cycle length
  --top <n>           how many candidates to print (default 5)
  --simulate          eth_call the best plan against ArbExecutor
  --paper             simulate every attempt and book it in a ledger (no key, no tx)
  --paper-all         with --paper: attempt every candidate, not just the best
  --paper-trades <n>  max attempts booked per round (default 1)
  --ledger <path>     paper ledger JSONL (default logs/paper-<config>.jsonl)
  --explain           simulate even when nothing clears the bar
  --relay <url>       submit as a Flashbots bundle (implies --live)
  --blocks <n>        consecutive blocks to resubmit for (default 3)
  --block-timeout <s> seconds to wait per target block (default 15)
  --pick <n>          execute the n-th candidate instead of the best
  --rpc <url>         HTTP endpoint override (also reads RPC_URL)
  --ws <url>          wss:// endpoint for newHeads
  --no-batch          one eth_call per leg instead of Multicall3 batches
  --batch-size <n>    calls per batch
  --batch-concurrency <n>  batches in flight
  --json              emit newline-delimited JSON events instead of text
  --log-file <path>   append every round/event as NDJSON (watch default: logs/watch-<ts>.jsonl)
  --webhook <url>     POST {"content": text} alerts: opportunities, fills, blind streaks
  --alert-failures <n>  alert every n consecutive blind rounds (default 3)

  watch mode:
  --watch             loop until stopped or the trade cap is hit
  --interval <s>      pause between scans in poll mode (default 15)
  --max-trades <n>    stop after n fills (default 1)
  --minutes <n>       stop after n minutes (default 60)
  --watch-mode <m>    auto (default), ws, or poll

  --live              broadcast (needs PRIVATE_KEY and CONFIRM_LIVE=I_UNDERSTAND_LOSS_RISK)
`);
}

interface RoundOutcome {
  filled: boolean;
  cleared: number;
  blind?: boolean;
  /** Paper mode: attempts actually booked this round. */
  booked?: number;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  const settings: Partial<Settings> = {
    mode: opts.mode,
    amountIn: opts.amount,
    minProfitBps: opts.minBps,
    maxHops: opts.maxHops,
    rpcUrl: opts.rpc,
    wsUrl: opts.ws,
    intervalMs: opts.intervalMs,
    trigger: opts.watchMode,
    // These three were parsed from --batch-size / --batch-concurrency / --no-batch and then
    // never handed to the engine, so the flags were accepted and silently ignored.
    batchSize: opts.batchSize,
    batchConcurrency: opts.batchConcurrency,
    batched: opts.noBatch ? false : undefined,
  };

  const engine = Engine.create(opts.config, settings);
  const cfg = engine.cfg;

  // Paper trading never needs relay or key; --live does.
  const paper = new PaperLedger(
    opts.paperLedger ?? `logs/paper-${cfg.name}.jsonl`,
    engine.baseToken.decimals
  );
  const relayUrl = opts.relay ?? process.env.RELAY_URL ?? cfg.relayUrl;
  const json = opts.json;

  const emit = (event: Record<string, unknown>): void => {
    if (json) console.log(JSON.stringify(event));
  };
  const say = (line: string): void => {
    if (!json) console.log(line);
  };

  const observer = new Observer({
    logFile: opts.logFile ?? (opts.watch ? `logs/watch-${new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19)}.jsonl` : undefined),
    webhookUrl: opts.webhook ?? process.env.WEBHOOK_URL,
    failureThreshold: opts.alertFailures,
  });

  let wallet: Wallet | null = null;
  if (opts.live) {
    const pk = process.env.PRIVATE_KEY;
    const confirm = process.env.CONFIRM_LIVE;
    if (!pk || confirm !== "I_UNDERSTAND_LOSS_RISK") {
      throw new Error("live mode needs PRIVATE_KEY and CONFIRM_LIVE=I_UNDERSTAND_LOSS_RISK. Refusing to send.");
    }
    wallet = new Wallet(pk, engine.quoter.provider);
    if (cfg.owner && wallet.address.toLowerCase() !== cfg.owner.toLowerCase()) {
      throw new Error(`PRIVATE_KEY belongs to ${wallet.address}, but config.owner is ${cfg.owner}`);
    }
  }

  const submit = async (planData: string): Promise<boolean> => {
    const executor = cfg.executor as string;

    if (relayUrl && wallet) {
    // The config's own note about this relay carries the auth caveat; print it, don't leave it
    // sitting unread next to the URL it describes.
    if (!json && cfg.relayNote) console.log(`relay: ${cfg.relayNote}\n`);
      const tx = await wallet.populateTransaction({ to: executor, data: planData, gasLimit: 1_200_000n });
      const raw = await wallet.signTransaction(tx);
      const tracked = await submitWithResubmission({
        relayUrl,
        signer: wallet,
        rawTx: raw,
        txHash: keccak256(raw),
        maxBlocks: opts.blocks,
        blockTimeoutMs: opts.blockTimeoutMs,
        provider: engine.quoter.provider,
        log: (line) => say(`  ${line}`),
      });
      if (!tracked.included) {
        say(`  bundle not included after ${tracked.attempts} attempt(s).`);
        emit({ type: "submit", ok: false, reason: "not-included", attempts: tracked.attempts });
        return false;
      }
      const receipt = tracked.receipt as { blockNumber?: number; status?: number };
      say(`  mined in block ${receipt.blockNumber} after ${tracked.attempts} attempt(s), status ${receipt.status}`);
      emit({ type: "submit", ok: receipt.status === 1, block: receipt.blockNumber, attempts: tracked.attempts });
      return receipt.status === 1;
    }

    const tx = await wallet!.sendTransaction({ to: executor, data: planData, gasLimit: 1_200_000n });
    say(`  sent: ${tx.hash}`);
    const receipt = await tx.wait();
    say(`  mined in block ${receipt?.blockNumber}, status ${receipt?.status}`);
    emit({ type: "submit", ok: receipt?.status === 1, hash: tx.hash, block: receipt?.blockNumber });
    return receipt?.status === 1;
  };

  async function bookPaperRound(
    round: { at: string; candidates: { netBps: number; netProfit: string; route: string; planId: string }[] },
    firstIndex: number
  ): Promise<{ booked: number; fills: number; reverts: number; unverifiable: number; note: string }> {
    let booked = 0;
    let fills = 0;
    let reverts = 0;
    let skipped = 0;
    // --paper-all means "every candidate that clears the floor"; --paper-trades caps it. Neither
    // flag used to affect the other, so --paper-all on its own still booked a single attempt.
    const limit = opts.paperAll
      ? Math.max(1, opts.paperTrades === 1 ? round.candidates.length : opts.paperTrades)
      : Math.max(1, opts.paperTrades);

    for (let offset = 0; offset < limit; offset++) {
      const index = firstIndex + offset;
      const view = round.candidates[index];
      if (!view) break;
      if (view.netBps <= 0) break; // only positive candidates are worth attempting

      const candidate = engine.candidateAt(index);
      if (!candidate) break;

      const sim = await engine.simulate(index);
      const gasCost = await engine.gasModel();
      const gasRaw = gasCost?.costInBase ?? 0n;

      // A fill books the quoted net (already net of loan fee + gas). A revert costs the gas and
      // nothing else — the flash loan repays itself or the whole tx rolls back.
      //
      // A `setup` failure is neither: nothing was simulated, so nothing is booked. Booking it as a
      // revert is what let a week of "config has no executor" read as "the market said no" — 37
      // rows of gas losses from a deployment that never happened.
      const unverifiable = !sim.ok && sim.reason === "setup";
      const verdict = sim.ok ? "fill" : unverifiable ? "unverifiable" : "revert";
      const net = sim.ok ? candidate.netProfit : unverifiable ? 0n : -gasRaw;

      paper.book({
        at: round.at,
        mode: "paper",
        chain: cfg.name,
        chainId: cfg.chainId,
        base: engine.baseToken.symbol,
        decimals: engine.baseToken.decimals,
        amountRaw: engine.amountIn.toString(),
        route: engine.describe(candidate.cycle),
        netBps: candidate.netBps,
        // The quote is recorded even when the attempt reverts: the upper band is built from it.
        quotedNetRaw: candidate.netProfit.toString(),
        netProfitRaw: net.toString(),
        gasCostRaw: !unverifiable && gasRaw > 0n ? gasRaw.toString() : undefined,
        verdict,
        planId: view.planId,
        note: sim.ok ? "quoted outcome; assumes a perfect fill" : sim.error,
      });

      booked++;
      if (sim.ok) fills++;
      else if (unverifiable) skipped++;
      else reverts++;
      // In --paper-trades mode one attempt per round is the contract; --paper-all keeps going.
      if (!opts.paperAll && booked >= 1) break;
    }

    return {
      booked,
      fills,
      reverts,
      unverifiable: skipped,
      note:
        booked === 0
          ? "no candidate cleared the floor"
          : `${fills} fill(s), ${reverts} revert(s)` +
            (skipped > 0 ? `, ${skipped} unverifiable (not simulated)` : ""),
    };
  }

  const runRound = async (label = ""): Promise<RoundOutcome> => {
    engine.quoter.clearCache();
    const round = await engine.scan(opts.maxHops, opts.minBps);

    const stamp = round.at.slice(11, 19);
    say(
      `[${stamp}] ${label}quoted ${round.routable} routable in ${round.seconds.toFixed(1)}s, ` +
        `${round.rpcCalls} rpc calls, ${round.cleared} cleared`
    );
    emit({ type: "round", ...round });
    observer.event("round", {
      routable: round.routable,
      cleared: round.cleared,
      rpcCalls: round.rpcCalls,
      seconds: round.seconds,
      // The best candidate's edge, even when nothing clears. Without it the telemetry can only say
      // "nothing passed the floor" - it cannot say whether the best was -3 bps (a floor or size
      // question) or -400 bps (a universe question). That difference decides what to try next, and
      // it was being computed every round and thrown away.
      bestBps: round.candidates[0]?.netBps ?? null,
      bestRoute: round.candidates[0]?.route ?? null,
    });

    if (round.cleared > 0) {
      const best = round.candidates[0];
      if (best) {
        observer.event("opportunity", { netBps: best.netBps, netProfit: best.netProfit, route: best.route, size: engine.formatBase(engine.amountIn) });
        void observer.notifyOpportunity(best.route, `⚡ opportunity +${(best.netBps / 100).toFixed(3)}% | net ${best.netProfit} | ${best.route}`);
      }
    }

    if (round.cleared === 0) {
      // Returning here without printing anything made `--top 5` silently useless in the one case
      // that matters: nothing cleared. "0 cleared" then tells you nothing about how close it got.
      // The candidates exist either way, so show them, labelled as below the floor.
      if (!json && round.candidates.length > 0) {
        // engine.scan resolved the floor from the config when no flag was given; read it back
        // rather than printing the raw flag, which is undefined in that case.
        const floor = opts.minBps ?? 0;
        say(`  nothing cleared the ${floor > 0 ? `${floor} bps ` : ""}floor; the closest were:`);
        round.candidates.slice(0, opts.top).forEach((c) => {
          say(`  ${c.rank}. ${c.netBps >= 0 ? "+" : ""}${c.netBps} bps  net ${c.netProfit}`);
          say(`     ${c.route}`);
        });
      }
      if (opts.explain && json === false) {
        const best = round.candidates[0];
        if (best) say(`  best: ${best.netBps >= 0 ? "+" : ""}${best.netBps} bps  ${best.route}`);
        const sim = await engine.simulate(0, 0n);
        say(sim.ok ? "  eth_call succeeded at minProfit=0 — executable, below the floor." : `  reverted: ${sim.error}`);
      }
      return { filled: false, cleared: 0, blind: round.routable === 0 };
    }

    round.candidates.slice(0, opts.top).forEach((c) => {
      say(`  ${c.rank}. ${c.netBps >= 0 ? "+" : ""}${c.netBps} bps  net ${c.netProfit}`);
      say(`     ${c.route}`);
    });

    if (!opts.simulate) return { filled: false, cleared: round.cleared };

    const index = Math.max(0, (opts.pick ?? 1) - 1);

    // Paper mode: run the attempt loop and book what a scanner can honestly know. No signing,
    // no key, no transaction — the ledger records the quoted outcome and marks it as quoted.
    if (opts.paper) {
      const booked = await bookPaperRound(round, index);
      const summary = paper.summary();
      const label = `${booked.booked} attempt(s), upper ${summary.upper} ${engine.baseToken.symbol}, realised ${summary.observed}`;
      emit({ type: "paper", ...booked, summary });
      observer.event("paper_round", { booked: booked.booked, upper: summary.upper, observed: summary.observed, trades: summary.trades });
      say(`  paper: ${label}`);
      return { filled: false, cleared: round.cleared, blind: false, booked: booked.booked };
    }

    const sim = await engine.simulate(index);
    emit({ type: "simulate", ok: sim.ok, error: sim.error, gas: sim.gas });

    if (!sim.ok) {
      say(`  simulation reverted: ${sim.error}`);
      return { filled: false, cleared: round.cleared };
    }
    say(`  eth_call succeeded${sim.gas ? `, gas ${sim.gas}` : ""}`);

    if (!wallet) {
      say("  read-only: an opportunity is on the table, but --live is not set.");
      return { filled: false, cleared: round.cleared };
    }

    const filled = await submit(sim.planData);
    if (filled) {
      const chosen = engine.candidateAt(index);
      const route = chosen ? engine.describe(chosen.cycle) : "";
      observer.event("fill", { netProfit: chosen?.netProfit !== undefined ? engine.formatBase(chosen.netProfit) : "", route });
      void observer.notify(`✅ FILL: net ${chosen ? engine.formatBase(chosen.netProfit) : "?"} | ${route}`);
    }
    return { filled, cleared: round.cleared, blind: false };
  };

  if (!json) {
    console.log(
      `\n${cfg.name} (chain ${cfg.chainId}) | base ${engine.baseToken.symbol} | borrow ${engine.formatBase(engine.amountIn)}`
    );
  }

  if (!opts.watch) {
    const outcome = await runRound();
    if (outcome.cleared === 0 && !json) {
      console.log("\nNo edge right now. On a competitive chain that is the normal result —");
      console.log("it means the pipeline is working, not that the tool is broken.\n");
    }
    emit({ type: "done", filled: outcome.filled });
    return;
  }

  const wsUrl = cfg.wsUrl;
  const wantHeads = opts.watchMode === "ws" || (opts.watchMode === "auto" && Boolean(wsUrl));
  const state = { trades: 0, rounds: 0, paperBooked: 0, deadline: Date.now() + opts.watchMinutes * 60_000, done: false };

  const roundOnce = async (blockNumber?: number): Promise<void> => {
    if (state.done) return;
    state.rounds++;
    const label = `#${state.rounds}${blockNumber ? ` @${blockNumber}` : ""} `;
    try {
      const outcome = await runRound(label);
      if (outcome.blind) {
        const n = observer.roundBlind();
        say(`  scanner blind for ${n} consecutive round(s) — no routable quotes`);
        if (observer.blindAlertDue()) {
          say(`  ALERT: scanner blind ${n} round(s) — check the RPC endpoint`);
          void observer.notify(`⚠ scanner blind for ${n} rounds — check the RPC endpoint`);
        }
      } else {
        observer.roundHealthy();
      }
      if (outcome.filled) state.trades++;
      if (opts.paper && outcome.booked) state.paperBooked += outcome.booked;
    } catch (error) {
      say(`  round failed: ${(error as Error).message.split("\n")[0]}`);
      emit({ type: "error", message: (error as Error).message.split("\n")[0] });
    }
    if (state.trades >= opts.maxTrades || Date.now() >= state.deadline) state.done = true;
  };

  const pollLoop = async (): Promise<void> => {
    while (!state.done) {
      await roundOnce();
      if (state.done) break;
      if (Date.now() + opts.intervalMs >= state.deadline) break;
      await sleep(opts.intervalMs);
    }
  };

  if (!json) {
    const trigger = wantHeads && wsUrl ? `heads via ${wsUrl}` : `every ${opts.intervalMs / 1000}s`;
    const mode = opts.live ? (relayUrl ? `live via ${relayUrl}` : "live, public mempool") : "read-only";
    // Report the quoting mode actually in force; --no-batch used to be accepted and ignored,
    // so an operator had no way to tell whether it took effect.
    const quoting = `${engine.quoter.batchedOrDefault ? "multicall" : "one call per leg"} x${engine.quoter.batchSizeOrDefault}`;
    console.log(`${trigger} | max ${opts.maxTrades} trade(s) | ${opts.watchMinutes} min cap | ${mode} | ${quoting}`);
    console.log(`log: ${observer.logPath ?? "off"} | alerts: ${observer.alertsOn ? "on" : "off"}\n`);
  }

  if (wantHeads && wsUrl) {
    let gaveUp = false;

    await new Promise<void>((resolve) => {
      let scanning = false;
      let pendingBlock: number | null = null;
      let finished = false;
      let watcher: HeadWatcher | null = null;
      let gapTimer: ReturnType<typeof setTimeout> | null = null;
      let lastScanAt = 0;

      const finish = (): void => {
        if (finished) return;
        finished = true;
        if (gapTimer) clearTimeout(gapTimer);
        watcher?.stop();
        resolve();
      };

      const tick = async (blockNumber?: number): Promise<void> => {
        if (state.done) {
          finish();
          return;
        }
        if (scanning) {
          if (blockNumber !== undefined) pendingBlock = blockNumber;
          return;
        }
        // --interval is a floor in every mode, not just polling. Heads used to fire a scan on
        // every block with no spacing, so `--interval 15` scanned 114 times in 2 minutes on Base
        // and the flag was silently ignored. Heads still align the scan to a block instead of an
        // arbitrary timer, which is the real benefit; they do not get to ignore the interval.
        if (blockNumber !== undefined && Date.now() - lastScanAt < opts.intervalMs) {
          pendingBlock = blockNumber;
          if (!gapTimer) {
            const wait = Math.max(0, opts.intervalMs - (Date.now() - lastScanAt));
            gapTimer = setTimeout(() => {
              gapTimer = null;
              const next = pendingBlock;
              pendingBlock = null;
              void tick(next ?? undefined);
            }, wait);
          }
          return;
        }
        scanning = true;
        lastScanAt = Date.now();
        await roundOnce(blockNumber);
        scanning = false;

        if (state.done) {
          finish();
          return;
        }
        if (pendingBlock !== null) {
          const next = pendingBlock;
          pendingBlock = null;
          void tick(next);
        }
      };

      watcher = watchHeads({
        url: wsUrl,
        onHead: (blockNumber) => void tick(blockNumber),
        onError: (message) => {
          if (!finished) say(`  ws: ${message}`);
        },
        onGiveUp: (reason) => {
          say(`  ws unavailable (${reason}) — falling back to polling`);
          gaveUp = true;
          finish();
        },
      });

      void tick();
    });

    if (gaveUp && !state.done) {
      say(`  polling every ${opts.intervalMs / 1000}s\n`);
      await pollLoop();
    }
  } else {
    await pollLoop();
  }

  if (opts.paper) {
    const s = paper.summary();
    say(
      `\npaper session: ${state.paperBooked} attempt(s) booked over ${state.rounds} round(s).`
    );
    say(`  upper    ${s.upper} ${engine.baseToken.symbol}  (${s.upperBps >= 0 ? "+" : ""}${s.upperBps} bps) — every attempt fills at quote`);
    say(`  observed ${s.observed} ${engine.baseToken.symbol}  (${s.observedBps >= 0 ? "+" : ""}${s.observedBps} bps) — what simulation did`);
    say(`  lower    ${s.lower} ${engine.baseToken.symbol}  (${s.lowerBps} bps) — every attempt reverts`);
    say(`  ledger   ${paper.path}\n`);
    observer.event("session_end", { paper: true, booked: state.paperBooked, rounds: state.rounds, upper: s.upper, observed: s.observed, lower: s.lower });
  } else {
    say(`\nwatch finished: ${state.trades} fill(s) in ${state.rounds} round(s).`);
    observer.event("session_end", { fills: state.trades, rounds: state.rounds });
    void observer.notify(`session ended: ${state.trades} fill(s) in ${state.rounds} rounds`);
  }
  emit({ type: "done", filled: state.trades > 0, fills: state.trades, rounds: state.rounds, paperBooked: state.paperBooked });
}

main().catch((error) => {
  const message = (error as Error).message ?? String(error);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ type: "error", message }));
  } else {
    console.error(`\n${message}\n`);
  }
  process.exitCode = 1;
});
