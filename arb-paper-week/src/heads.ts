/**
 * Block-head subscription over a raw WebSocket, using Node's built-in WebSocket
 * (Node 22+). No extra dependency, no provider wrapper: all quoting still goes
 * through the HTTP provider, this only supplies the "a new block exists" signal.
 *
 * Supports reconnect with backoff and reports when it gives up, so the caller can
 * fall back to timer polling instead of silently going deaf.
 */

// Minimal shape of the built-in WebSocket we rely on.
declare const WebSocket: {
  new (url: string): {
    onopen: (() => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: (() => void) | null;
    send(data: string): void;
    close(): void;
  };
};

export interface HeadWatcher {
  stop(): void;
}

export interface HeadWatcherOptions {
  url: string;
  /** Called once per new block, with the block number. */
  onHead: (blockNumber: number) => void;
  /** Non-fatal diagnostics. */
  onError?: (message: string) => void;
  /** Called when the subscription cannot be (re)established; the caller should fall back. */
  onGiveUp?: (reason: string) => void;
  /** Consecutive failed connections before giving up. Default 3. */
  maxReconnects?: number;
  /** Base backoff between reconnects. Default 1000ms, doubled each attempt. */
  backoffMs?: number;
  /**
   * Report a stall when no head arrives for this long while the socket is open.
   * A socket can stay connected and simply stop sending (proxy holds it, node wedges);
   * that is not a disconnect, so onclose never fires and the caller would keep believing
   * it is subscribed. 0 disables. Default 0: chains differ, so callers opt in deliberately.
   */
  stallMs?: number;
  /** Called after each successful subscription (and each reconnect). */
  onSubscribed?: () => void;
  /** Called when a stall was detected; the subscription is torn down and retried. */
  onStall?: (silentForMs: number) => void;
}

export function watchHeads(opts: HeadWatcherOptions): HeadWatcher {
  const maxReconnects = opts.maxReconnects ?? 3;
  const backoffMs = opts.backoffMs ?? 1_000;

  let socket: InstanceType<typeof WebSocket> | null = null;
  let stopped = false;
  let attempts = 0;
  let requestId = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
  };

  /** Armed on every head and after every subscribe; fires only if heads stop arriving. */
  const armStall = (): void => {
    clearStall();
    if (!opts.stallMs || opts.stallMs <= 0 || stopped) return;
    stallTimer = setTimeout(() => {
      if (stopped) return;
      const silentForMs = opts.stallMs as number;
      opts.onStall?.(silentForMs);
      // Tear the socket down so the reconnect path runs and the caller learns the truth.
      try {
        socket?.close();
      } catch {
        /* already gone */
      }
    }, opts.stallMs);
  };

  const giveUp = (reason: string): void => {
    if (stopped) return;
    stopped = true;
    clearStall();
    opts.onGiveUp?.(reason);
  };

  const connect = (): void => {
    if (stopped) return;

    let ws: InstanceType<typeof WebSocket>;
    try {
      ws = new WebSocket(opts.url);
    } catch (error) {
      giveUp((error as Error).message);
      return;
    }
    socket = ws;

    ws.onopen = (): void => {
      attempts = 0;
      const id = ++requestId;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "eth_subscribe", params: ["newHeads"] }));
      opts.onSubscribed?.();
      armStall();
    };

    ws.onmessage = (event): void => {
      let payload: {
        method?: string;
        params?: { result?: { number?: string } };
        result?: string;
      };
      try {
        payload = JSON.parse(String(event.data)) as typeof payload;
      } catch {
        return;
      }

      if (payload.method !== "eth_subscription") return;
      const hex = payload.params?.result?.number;
      if (!hex) return;
      const blockNumber = Number.parseInt(hex, 16);
      if (Number.isFinite(blockNumber)) {
        armStall();
        opts.onHead(blockNumber);
      }
    };

    ws.onerror = (): void => {
      // A close event follows; reconnect logic lives there.
      opts.onError?.("socket error");
    };

    ws.onclose = (): void => {
      if (stopped) return;
      clearStall();
      attempts++;
      if (attempts > maxReconnects) {
        giveUp(`connection dropped ${attempts} time(s)`);
        return;
      }
      const delay = backoffMs * 2 ** (attempts - 1);
      opts.onError?.(`disconnected, retrying in ${delay}ms (attempt ${attempts}/${maxReconnects})`);
      retryTimer = setTimeout(connect, delay);
    };
  };

  connect();

  return {
    stop(): void {
      stopped = true;
      clearStall();
      if (retryTimer) clearTimeout(retryTimer);
      try {
        socket?.close();
      } catch {
        /* already gone */
      }
    },
  };
}
