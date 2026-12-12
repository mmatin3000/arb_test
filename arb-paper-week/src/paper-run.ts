/**
 * Runs paper mode on several chains at once and keeps their ledgers apart.
 *
 * Paper mode is the only way to answer "does this strategy work" without risking money, but
 * running one chain at a time makes the comparison slow and easy to misread (a quiet hour on
 * Ethereum is not evidence, and it is not the same hour on Base). This starts one session per
 * chain in parallel, each with its own ledger, and reports where the output went.
 *
 *   npx tsx src/paper-run.ts --minutes 60
 *   npx tsx src/paper-run.ts --chains mainnet,base --minutes 30 --all --trades 3
 *   npx tsx src/paper-run.ts --minutes 5 --dry                   # print the plan only
 *
 * Nothing here signs or sends: it shells out to scan.ts --paper, which never signs.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const botRoot = join(here, "..");

/** Which config file backs each chain, and the settled order of the report. */
const CHAINS: Array<{ key: string; config: string; label: string }> = [
  { key: "mainnet", config: "config/mainnet.json", label: "Ethereum" },
  { key: "base", config: "config/base.json", label: "Base" },
  { key: "bsc", config: "config/bsc.json", label: "BSC" },
];

interface Opts {
  chains: string[];
  minutes: number;
  all: boolean;
  trades: number;
  intervalSec: number;
  maxHops: number;
  minBps: number;
  dry: boolean;
  ledgerDir: string;
  logRounds: boolean;
}

function parseArgs(argv: string[]): Opts {
  const opts: Opts = {
    chains: CHAINS.map((c) => c.key),
    minutes: 60,
    all: false,
    trades: 1,
    intervalSec: 15,
    maxHops: 2,
    minBps: 5,
    dry: false,
    ledgerDir: "logs/paper",
    logRounds: false,
  };

  const next = (i: number): string => {
    const v = argv[i];
    if (v === undefined) throw new Error(`flag ${argv[i - 1]} needs a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--chains":
        opts.chains = next(++i).split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--minutes":
        opts.minutes = Number(next(++i));
        break;
      case "--all":
        opts.all = true;
        break;
      case "--trades":
        opts.trades = Number(next(++i));
        break;
      case "--interval":
        opts.intervalSec = Number(next(++i));
        break;
      case "--max-hops":
        opts.maxHops = Number(next(++i));
        break;
      case "--min-bps":
        opts.minBps = Number(next(++i));
        break;
      case "--ledger-dir":
        opts.ledgerDir = next(++i);
        break;
      case "--log-rounds":
        opts.logRounds = true;
        break;
      case "--dry":
        opts.dry = true;
        break;
      case "--help":
      case "-h":
        console.log(`arb-bot multi-chain paper runner

  --chains <a,b>     chains to run (default: ${CHAINS.map((c) => c.key).join(",")})
  --minutes <n>      session length per chain (default 60)
  --all              attempt every candidate each round (passes --paper-all)
  --trades <n>       cap attempts per round (default 1; only meaningful with --all)
  --interval <s>     seconds between rounds (default 15)
  --max-hops <n>     route length to search (default 2)
  --min-bps <n>      minimum net edge to attempt (default 5)
  --ledger-dir <d>   where ledgers go (default logs/paper)
  --log-rounds       also write per-round NDJSON (<dir>/<chain>-<ts>.rounds.jsonl)
  --dry              print the plan, run nothing

Each chain gets its own ledger: <dir>/<chain>-<timestamp>.jsonl. Nothing is signed.
The report pools every ledger in the dir per chain, so a week interrupted by a reboot and
resumed in segments still reports as one week. Summarise: npx tsx src/paper-report.ts`);
        process.exit(0);
      default:
        throw new Error(`unknown flag ${arg} (try --help)`);
    }
  }

  const unknown = opts.chains.filter((c) => !CHAINS.some((k) => k.key === c));
  if (unknown.length > 0) {
    throw new Error(`unknown chain(s): ${unknown.join(", ")}. Known: ${CHAINS.map((c) => c.key).join(", ")}`);
  }
  if (opts.chains.length === 0) throw new Error("no chains selected");
  if (!Number.isFinite(opts.minutes) || opts.minutes <= 0) throw new Error("--minutes must be positive");
  if (!Number.isFinite(opts.intervalSec) || opts.intervalSec <= 0) throw new Error("--interval must be positive");

  return opts;
}

/** Path as printed to a human: repo-relative when inside the repo, absolute otherwise. */
function shown(path: string): string {
  const rel = relative(botRoot, path);
  return rel.startsWith("..") ? path : rel;
}

interface Run {
  key: string;
  label: string;
  ledger: string;
  rounds: string | undefined;
  log: string;
  child: ReturnType<typeof spawn>;
  code?: number;
  error?: string;
}

function main(): void {
  let opts: Opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}`);
    process.exit(2);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const ledgerDir = join(botRoot, opts.ledgerDir);
  mkdirSync(ledgerDir, { recursive: true });

  const plan = opts.chains.map((key) => {
    const chain = CHAINS.find((c) => c.key === key)!;
    return {
      chain,
      ledger: join(ledgerDir, `${key}-${stamp}.jsonl`),
      rounds: opts.logRounds ? join(ledgerDir, `${key}-${stamp}.rounds.jsonl`) : undefined,
      config: chain.config,
    };
  });

  console.log(`\npaper session — ${opts.minutes} min per chain, ${opts.chains.length} chain(s) in parallel`);
  console.log(`attempts: ${opts.all ? `every candidate (cap ${opts.trades}/round)` : "best candidate only"}`);
  console.log(`hop limit ${opts.maxHops} | floor ${opts.minBps} bps | round interval ${opts.intervalSec}s`);
  for (const p of plan) console.log(`  ${p.chain.label.padEnd(9)} ${p.config} -> ${shown(p.ledger)}`);
  if (opts.logRounds) console.log(`  round telemetry: <dir>/<chain>-${stamp}.rounds.jsonl`);
  console.log("");

  if (opts.dry) {
    console.log("--dry: nothing was run.\n");
    return;
  }

  const runs: Run[] = plan.map((p) => {
    const log = join(ledgerDir, `${p.chain.key}-${stamp}.out.log`);
    // Sessions must be self-contained. Do not reuse a ledger from a previous run: a stale file
    // would silently merge an old week's trades into today's band.
    if (existsSync(p.ledger)) throw new Error(`ledger already exists: ${p.ledger}`);

    const args = [
      "node_modules/tsx/dist/cli.mjs",
      "src/scan.ts",
      "--config",
      p.config,
      "--paper",
      "--watch",
      "--minutes",
      String(opts.minutes),
      "--interval",
      String(opts.intervalSec),
      "--max-hops",
      String(opts.maxHops),
      "--min-bps",
      String(opts.minBps),
      "--ledger",
      p.ledger,
    ];
    if (opts.all) args.push("--paper-all", "--paper-trades", String(opts.trades));
    // Per-round telemetry. Without it a quiet chain and a blind scanner log identically, so a
    // week of "no candidates" cannot be told apart from a week of broken RPC calls.
    if (p.rounds) args.push("--log-file", p.rounds);

    const child = spawn(process.execPath, args, {
      cwd: botRoot,
      env: process.env,
      windowsHide: true,
    });

    const run: Run = { key: p.chain.key, label: p.chain.label, ledger: p.ledger, rounds: p.rounds, log, child };

    // Keep the raw output: if a session crashes we want the reason, not just a band of zeros.
    const chunks: string[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d.toString()));
    child.stderr?.on("data", (d: Buffer) => chunks.push(d.toString()));
    child.on("close", (code) => {
      run.code = code ?? -1;
      try {
        writeFileSync(log, chunks.join(""), "utf8");
      } catch {
        /* the session result still prints below */
      }
    });
    child.on("error", (error) => {
      run.error = (error as Error).message;
    });

    return run;
  });

  const started = Date.now();
  const ticker = setInterval(() => {
    const mins = ((Date.now() - started) / 60_000).toFixed(1);
    const alive = runs.filter((r) => r.code === undefined && !r.error).length;
    process.stdout.write(`\r  ${mins} min — ${alive}/${runs.length} session(s) still scanning   `);
  }, 5_000);

  let finished = 0;
  const done = new Promise<void>((resolve) => {
    for (const run of runs) {
      run.child.on("close", () => {
        finished++;
        if (finished === runs.length) resolve();
      });
    }
  });

  void done.then(() => {
    clearInterval(ticker);
    process.stdout.write("\r" + " ".repeat(60) + "\r");
    console.log("sessions finished:\n");
    let failed = 0;
    for (const run of runs) {
      const ok = run.code === 0;
      if (!ok) failed++;
      const rel = shown(run.ledger);
      const status = run.error ? `error: ${run.error}` : ok ? "ok" : `exit ${run.code}`;
      console.log(`  ${run.label.padEnd(9)} ${status.padEnd(12)} ${rel}`);
      if (!ok && run.log) console.log(`            log: ${shown(run.log)}`);
    }
    console.log(`\nreport: npx tsx src/paper-report.ts ${shown(ledgerDir)}\n`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
}

main();
