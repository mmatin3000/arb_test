import { getBytes, keccak256, toUtf8Bytes, type Wallet } from "ethers";

export interface BundleResponse {
  bundleHash: string;
  targetBlock: number;
  raw: unknown;
}

/**
 * Submits a signed transaction as a single-tx bundle to a Flashbots-compatible relay.
 *
 * Auth is the standard `X-Flashbots-Signature: <address>:<sig>` header, where the signature
 * is an EIP-191 personal_sign over keccak256(body). The bundled transaction is NOT broadcast
 * to the public mempool, so it cannot be front-run by a searcher watching pending txs.
 */
export async function sendBundle(opts: {
  relayUrl: string;
  signer: Wallet;
  signedTxs: string[];
  blockNumber: number;
  timeoutMs?: number;
}): Promise<BundleResponse> {
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendBundle",
    params: [
      {
        txs: opts.signedTxs,
        blockNumber: "0x" + opts.blockNumber.toString(16),
      },
    ],
  };

  const body = JSON.stringify(payload);
  const signature = await opts.signer.signMessage(getBytes(keccak256(toUtf8Bytes(body))));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);

  let response: Response;
  try {
    response = await fetch(opts.relayUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Flashbots-Signature": `${opts.signer.address}:${signature}`,
      },
      body,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let json: { result?: unknown; error?: { message?: string } };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`relay returned non-JSON (${response.status}): ${text.slice(0, 200)}`);
  }

  if (!response.ok || json.error) {
    throw new Error(`relay rejected bundle (${response.status}): ${json.error?.message ?? text.slice(0, 200)}`);
  }

  const result = json.result as { bundleHash?: string } | undefined;
  return {
    bundleHash: result?.bundleHash ?? "",
    targetBlock: opts.blockNumber,
    raw: json.result,
  };
}

export interface TrackOptions {
  relayUrl: string;
  signer: Wallet;
  /** Signed transaction, already serialized. */
  rawTx: string;
  /** keccak256(rawTx) — used to look for the receipt. */
  txHash: string;
  /** How many consecutive target blocks to try. */
  maxBlocks: number;
  /** How long to wait for inclusion in a single target block. */
  blockTimeoutMs: number;
  provider: {
    getBlockNumber: () => Promise<number>;
    getTransactionReceipt: (hash: string) => Promise<unknown>;
  };
  pollIntervalMs?: number;
  log?: (message: string) => void;
}

export interface TrackResult {
  included: boolean;
  attempts: number;
  receipt?: unknown;
  /** The submitted transaction hash, so a caller can report something to look up. */
  hash: string;
}

/**
 * Keeps submitting the same signed bundle for consecutive blocks until it lands.
 *
 * Flashbots-style bundles are per-block: if nobody includes one, it is simply gone.
 * Searchers therefore resubmit every block for a few blocks before giving up.
 * The signed tx is reused as-is, so a state change between attempts can only make
 * the on-chain profit gate revert it — it can never execute a worse trade.
 */
export async function submitWithResubmission(opts: TrackOptions): Promise<TrackResult> {
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const log = opts.log ?? (() => {});

  for (let attempt = 1; attempt <= opts.maxBlocks; attempt++) {
    const targetBlock = (await opts.provider.getBlockNumber()) + 1;
    const bundle = await sendBundle({
      relayUrl: opts.relayUrl,
      signer: opts.signer,
      signedTxs: [opts.rawTx],
      blockNumber: targetBlock,
    });

    log(`attempt ${attempt}/${opts.maxBlocks}: bundle ${bundle.bundleHash || "(no hash)"} -> block ${targetBlock}`);

    const deadline = Date.now() + opts.blockTimeoutMs;
    while (Date.now() < deadline) {
      const receipt = await opts.provider.getTransactionReceipt(opts.txHash);
      if (receipt) return { included: true, attempts: attempt, receipt, hash: opts.txHash };
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    log(`  not included in block ${targetBlock}`);
  }

  return { included: false, attempts: opts.maxBlocks, hash: opts.txHash };
}
