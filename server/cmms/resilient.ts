// Wraps any CmmsAdapter with: latency logging, read fallback, and a write outbox.
//  - Reads: if the live CMMS times out or is down, answer from the fallback adapter
//    (the bundled snapshot) and mark the parts with source "fallback".
//  - Writes: if the live CMMS times out or is down, queue the work order and retry
//    later with the SAME idempotency key, so a retry never makes a duplicate.
//    Requests the CMMS refuses (bad input, bad key) are not queued; they throw.
// No Node-only imports (persistence is injected), so it also runs in a browser.

import {
  Asset,
  CmmsAdapter,
  CmmsError,
  CmmsProviderName,
  PartStock,
  WorkOrder,
  WorkOrderInput,
  WorkOrderResult,
} from "./types.ts";

export interface CmmsCallLog {
  at: string;
  provider: CmmsProviderName;
  op: string;
  ms: number;
  ok: boolean;
  outcome: "ok" | "fallback" | "queued" | "error";
  error?: string;
}

export interface OutboxItem {
  wo: WorkOrderInput;
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export interface ResilientOptions {
  fallback?: CmmsAdapter;
  loadOutbox?: () => OutboxItem[];
  saveOutbox?: (items: OutboxItem[]) => void;
  onSynced?: (wo: WorkOrderInput, result: WorkOrderResult) => void;
  onLog?: (entry: CmmsCallLog) => void;
  maxLog?: number;
}

export type PartWithSource = PartStock & { source: "live" | "fallback" };

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export class ResilientCmms implements CmmsAdapter {
  private log: CmmsCallLog[] = [];
  private outbox: OutboxItem[];
  private flushing = false;

  constructor(private readonly inner: CmmsAdapter, private readonly opts: ResilientOptions = {}) {
    this.outbox = opts.loadOutbox?.() ?? [];
  }

  get provider(): CmmsProviderName {
    return this.inner.provider;
  }

  private record(op: string, start: number, outcome: CmmsCallLog["outcome"], error?: unknown) {
    const entry: CmmsCallLog = {
      at: new Date().toISOString(),
      provider: this.inner.provider,
      op,
      ms: Math.round(Date.now() - start),
      ok: outcome === "ok",
      outcome,
      error: error ? (error instanceof Error ? error.message : String(error)).slice(0, 200) : undefined,
    };
    this.log.unshift(entry);
    if (this.log.length > (this.opts.maxLog ?? 500)) this.log.length = this.opts.maxLog ?? 500;
    this.opts.onLog?.(entry);
  }

  private canFallback(err: unknown): boolean {
    return Boolean(this.opts.fallback) && err instanceof CmmsError && err.retryable;
  }

  private async read<T>(op: string, live: () => Promise<T>, fb: (a: CmmsAdapter) => Promise<T>): Promise<{ value: T; source: "live" | "fallback" }> {
    const start = Date.now();
    try {
      const value = await live();
      this.record(op, start, "ok");
      return { value, source: "live" };
    } catch (err) {
      if (this.canFallback(err)) {
        const value = await fb(this.opts.fallback!);
        this.record(op, start, "fallback", err);
        return { value, source: "fallback" };
      }
      this.record(op, start, "error", err);
      throw err;
    }
  }

  async getAsset(machineId: string): Promise<Asset | null> {
    return (await this.read("getAsset", () => this.inner.getAsset(machineId), (a) => a.getAsset(machineId))).value;
  }

  async findParts(query: string, machineId?: string): Promise<PartWithSource[]> {
    const { value, source } = await this.read(
      "findParts",
      () => this.inner.findParts(query, machineId),
      (a) => a.findParts(query, machineId)
    );
    return value.map((p) => ({ ...p, source }));
  }

  async getPartStock(partNo: string): Promise<PartWithSource | null> {
    const { value, source } = await this.read("getPartStock", () => this.inner.getPartStock(partNo), (a) => a.getPartStock(partNo));
    return value ? { ...value, source } : null;
  }

  async getOpenWorkOrders(machineId: string): Promise<WorkOrder[]> {
    return (await this.read("getOpenWorkOrders", () => this.inner.getOpenWorkOrders(machineId), (a) => a.getOpenWorkOrders(machineId))).value;
  }

  async createWorkOrder(wo: WorkOrderInput): Promise<WorkOrderResult> {
    const queued = this.outbox.find((i) => i.wo.idempotencyKey === wo.idempotencyKey);
    if (queued) return { id: wo.idempotencyKey, status: "queued", provider: this.inner.provider };
    const start = Date.now();
    try {
      const result = await this.inner.createWorkOrder(wo);
      this.record("createWorkOrder", start, "ok");
      return result;
    } catch (err) {
      if (err instanceof CmmsError && err.retryable) {
        this.outbox.push({ wo, queuedAt: new Date().toISOString(), attempts: 1, lastError: err.message });
        this.opts.saveOutbox?.(this.outbox);
        this.record("createWorkOrder", start, "queued", err);
        return { id: wo.idempotencyKey, status: "queued", provider: this.inner.provider };
      }
      this.record("createWorkOrder", start, "error", err);
      throw err;
    }
  }

  async addNote(workOrderId: string, text: string): Promise<void> {
    const start = Date.now();
    try {
      await this.inner.addNote(workOrderId, text);
      this.record("addNote", start, "ok");
    } catch (err) {
      this.record("addNote", start, "error", err);
      throw err;
    }
  }

  /** Retry queued work orders. Safe to call often: the idempotency key stops duplicates. */
  async flushOutbox(): Promise<{ synced: number; remaining: number }> {
    if (this.flushing || this.outbox.length === 0) return { synced: 0, remaining: this.outbox.length };
    this.flushing = true;
    let synced = 0;
    try {
      for (const item of [...this.outbox]) {
        const start = Date.now();
        try {
          const result = await this.inner.createWorkOrder(item.wo);
          this.outbox = this.outbox.filter((i) => i !== item);
          synced += 1;
          this.record("flushOutbox", start, "ok");
          this.opts.onSynced?.(item.wo, result);
        } catch (err) {
          item.attempts += 1;
          item.lastError = err instanceof Error ? err.message : String(err);
          this.record("flushOutbox", start, "error", err);
          if (!(err instanceof CmmsError && err.retryable)) {
            // CMMS will never accept it; keep it visible but stop retrying.
            this.outbox = this.outbox.filter((i) => i !== item);
          } else {
            break; // still down; try again on the next tick
          }
        }
      }
    } finally {
      this.opts.saveOutbox?.(this.outbox);
      this.flushing = false;
    }
    return { synced, remaining: this.outbox.length };
  }

  getOutbox(): OutboxItem[] {
    return [...this.outbox];
  }

  getLog(limit = 50): CmmsCallLog[] {
    return this.log.slice(0, limit);
  }

  getStats() {
    const byOp: Record<string, { calls: number; p50Ms: number; p95Ms: number; errors: number; fallbacks: number; queued: number }> = {};
    const groups = new Map<string, CmmsCallLog[]>();
    for (const e of this.log) groups.set(e.op, [...(groups.get(e.op) ?? []), e]);
    for (const [op, entries] of groups) {
      const ms = entries.filter((e) => e.outcome === "ok").map((e) => e.ms);
      byOp[op] = {
        calls: entries.length,
        p50Ms: percentile(ms, 50),
        p95Ms: percentile(ms, 95),
        errors: entries.filter((e) => e.outcome === "error").length,
        fallbacks: entries.filter((e) => e.outcome === "fallback").length,
        queued: entries.filter((e) => e.outcome === "queued").length,
      };
    }
    return { provider: this.inner.provider, outboxSize: this.outbox.length, byOp };
  }
}
