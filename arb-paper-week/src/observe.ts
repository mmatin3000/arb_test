import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Observability for the watch loop.
 *
 * Two independent channels, both designed so that a failure in observability
 * can never break the trading loop:
 *
 *   1. NDJSON log file — every round and every notable event, appended synchronously.
 *   2. Webhook alerts  — POST {"content": text} on events worth waking up for
 *      (Discord-compatible shape; point a generic receiver at it for anything else).
 *
 * An alert that fails to send is logged to the console and dropped. It never retries
 * forever and never throws into the trading loop.
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface ObserverOptions {
  /** NDJSON log path. When absent, nothing is written. */
  logFile?: string;
  /** POST {"content": text} target for alerts. When absent, no alerts are sent. */
  webhookUrl?: string;
  /** Consecutive blind/failed rounds before alerting. Default 3. */
  failureThreshold?: number;
}

export class Observer {
  private readonly logFile?: string;
  private readonly webhookUrl?: string;
  private readonly failureThreshold: number;
  private blindStreak = 0;
  private lastAlertByRoute = new Map<string, number>();

  constructor(opts: ObserverOptions = {}) {
    this.logFile = opts.logFile;
    this.webhookUrl = opts.webhookUrl;
    this.failureThreshold = Math.max(1, opts.failureThreshold ?? 3);
    if (this.logFile) {
      mkdirSync(dirname(this.logFile), { recursive: true });
    }
  }

  /** Append one event to the NDJSON log. Best-effort: never throws into the loop. */
  event(type: string, data: Record<string, unknown> = {}): void {
    if (!this.logFile) return;
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), type, ...data });
      appendFileSync(this.logFile, line + "\n", "utf8");
    } catch {
      /* a broken log file must not stop the loop */
    }
  }

  /** One round produced nothing routable — the scanner was effectively blind. */
  roundBlind(): number {
    this.blindStreak++;
    return this.blindStreak;
  }

  /** A round saw live prices again. Resets the blind streak. */
  roundHealthy(): void {
    this.blindStreak = 0;
  }

  /** True when the blind streak just crossed the alert threshold. */
  blindAlertDue(): boolean {
    return this.blindStreak > 0 && this.blindStreak % this.failureThreshold === 0;
  }

  get blindRounds(): number {
    return this.blindStreak;
  }

  get logPath(): string | undefined {
    return this.logFile;
  }

  get alertsOn(): boolean {
    return Boolean(this.webhookUrl);
  }

  /** Fire-and-forget webhook alert. Retries once, then gives up quietly. */
  async notify(text: string): Promise<void> {
    if (!this.webhookUrl) return;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(this.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: text }),
        });
        if (res.ok) return;
        throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        if (attempt === 2) {
          console.error(`  webhook: ${(error as Error).message.slice(0, 80)}`);
          return;
        }
        await sleep(500);
      }
    }
  }

  /**
   * Opportunity alert with per-route dedupe: the same route is only re-alerted
   * after 10 minutes, so a persistent marginal edge cannot spam the webhook
   * every round. Different routes always alert.
   */
  async notifyOpportunity(route: string, text: string, minGapMs = 10 * 60_000): Promise<void> {
    const last = this.lastAlertByRoute.get(route);
    const now = Date.now();
    if (last !== undefined && now - last < minGapMs) return;
    this.lastAlertByRoute.set(route, now);
    await this.notify(text);
  }
}
