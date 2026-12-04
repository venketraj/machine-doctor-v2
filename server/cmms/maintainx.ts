// MaintainX CMMS adapter (REST API v1, https://api.getmaintainx.com/v1).
// Auth: "Authorization: Bearer <API key>" (Settings > Integrations > API Keys).
// API access needs a MaintainX Premium/Enterprise plan or trial.
//
// Mapping conventions (set up by scripts/cmms_seed_maintainx.ts):
//   - Asset.externalId  = plant machine ID ("VMC-2")
//   - Part.externalId   = plant part number ("SP-FAN-24V"); bin = locations[].area
//   - Part.description  may carry "Aliases: a, b." and "Approved alternative: ..."
//   - WorkOrder.externalId = idempotency key (MaintainX answers 409 on a repeat)
//
// No Node-only imports: this file also runs in a browser for live smoke tests.

import {
  Asset,
  CmmsAdapter,
  CmmsError,
  PartStock,
  rankParts,
  WorkOrder,
  WorkOrderInput,
  WorkOrderPriority,
  WorkOrderResult,
} from "./types.ts";

export interface MaintainXOptions {
  apiKey: string;
  baseUrl?: string;
  /** Only for multi-organization keys. */
  organizationId?: string;
  timeoutMs?: number;
  /** Prefix for every work order title, e.g. "[TEST] " while testing. */
  titlePrefix?: string;
  /** Local part catalog (aliases, alternatives) used to enrich MaintainX parts with the same part number. */
  catalog?: PartStock[];
  fetchImpl?: typeof fetch;
  appUrl?: string;
  cacheTtlMs?: number;
}

interface MxLocationStock {
  locationId: number;
  name?: string;
  area?: string | null;
  availableQuantity?: number;
}
interface MxPart {
  id: number;
  name: string;
  description?: string;
  barcode?: string | null;
  externalId?: string | null;
  inStockQuantity?: number;
  availableQuantity?: number;
  area?: string | null;
  unitCost?: number | null;
  locations?: MxLocationStock[];
  assetIds?: number[];
  vendors?: Array<{ vendorId: number; partNumber?: string }>;
}
interface MxAsset {
  id: number;
  name: string;
  externalId?: string | null;
  barcode?: string | null;
  description?: string | null;
  locationId?: number | null;
  status?: { status?: string };
}
interface MxWorkOrder {
  id: number;
  title: string;
  priority?: string;
  status?: string;
  createdAt?: string;
  assetId?: number | null;
}

const PRIORITY_MAP: Record<WorkOrderPriority, "LOW" | "MEDIUM" | "HIGH"> = {
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  emergency_stop: "HIGH", // MaintainX's highest level; "EMERGENCY STOP" is written into the title
};

const SEP = " · ";

export class MaintainXAdapter implements CmmsAdapter {
  readonly provider = "maintainx" as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheTtlMs: number;
  private assetCache: { at: number; byMachine: Map<string, MxAsset>; byId: Map<number, MxAsset> } | null = null;
  private partCache: { at: number; parts: PartStock[] } | null = null;

  constructor(private readonly opts: MaintainXOptions) {
    if (!opts.apiKey) throw new Error("MAINTAINX_API_KEY is not set");
    this.baseUrl = (opts.baseUrl || "https://api.getmaintainx.com/v1").replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.fetchImpl = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.cacheTtlMs = opts.cacheTtlMs ?? 30_000;
  }

  // ---------- HTTP ----------
  private async request<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.opts.apiKey}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.opts.organizationId) headers["x-organization-id"] = this.opts.organizationId;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      const aborted = ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError");
      throw new CmmsError(
        aborted ? `MaintainX timed out after ${this.timeoutMs} ms` : `MaintainX unreachable: ${(err as Error).message}`,
        aborted ? "timeout" : "network"
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* plain-text error body */
    }
    if (res.ok || okStatuses.includes(res.status)) return { status: res.status, data: data as T };
    const msg = `MaintainX ${method} ${path.split("?")[0]} -> ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`.slice(0, 400);
    if (res.status === 401 || res.status === 403) throw new CmmsError(msg, "auth", res.status);
    if (res.status === 404) throw new CmmsError(msg, "not_found", 404);
    if (res.status === 429 || res.status >= 500) throw new CmmsError(msg, "server", res.status);
    throw new CmmsError(msg, "bad_request", res.status);
  }

  private async listAll<T>(path: string, key: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < maxPages; i++) {
      const sep = path.includes("?") ? "&" : "?";
      const url: string = cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path;
      const { data } = await this.request<Record<string, unknown>>("GET", url);
      out.push(...(((data[key] as T[]) ?? []) as T[]));
      cursor = (data.nextCursor as string | null) ?? null;
      if (!cursor) break;
    }
    return out;
  }

  // ---------- Assets ----------
  private machineIdOf(a: MxAsset): string {
    if (a.externalId) return a.externalId.toUpperCase();
    if (a.barcode) return a.barcode.toUpperCase();
    return a.name.split(SEP)[0].trim().toUpperCase();
  }

  private async assets() {
    if (this.assetCache && Date.now() - this.assetCache.at < this.cacheTtlMs) return this.assetCache;
    const list = await this.listAll<MxAsset>("/assets?limit=200", "assets");
    const byMachine = new Map<string, MxAsset>();
    const byId = new Map<number, MxAsset>();
    for (const a of list) {
      byMachine.set(this.machineIdOf(a), a);
      byId.set(a.id, a);
    }
    this.assetCache = { at: Date.now(), byMachine, byId };
    return this.assetCache;
  }

  private async resolveAsset(machineId: string): Promise<MxAsset | null> {
    const id = machineId.trim().toUpperCase();
    const cached = (await this.assets()).byMachine.get(id);
    if (cached) return cached;
    try {
      const { data } = await this.request<{ asset: MxAsset }>("GET", `/assets/external/${encodeURIComponent(id)}`);
      return data.asset ?? null;
    } catch (err) {
      if (err instanceof CmmsError && err.kind === "not_found") return null;
      throw err;
    }
  }

  async getAsset(machineId: string): Promise<Asset | null> {
    const a = await this.resolveAsset(machineId);
    if (!a) return null;
    return {
      machineId: this.machineIdOf(a),
      name: a.name.includes(SEP) ? a.name.split(SEP).slice(1).join(SEP) : a.name,
      cmmsId: String(a.id),
      status: a.status?.status,
      description: a.description ?? undefined,
    };
  }

  // ---------- Parts ----------
  private toPartStock(p: MxPart, assetsById: Map<number, MxAsset>): PartStock {
    const partNo = (
      p.externalId ||
      p.barcode ||
      p.vendors?.find((v) => v.partNumber)?.partNumber ||
      (p.name.includes(SEP) ? p.name.split(SEP)[0] : String(p.id))
    ).trim();
    const name = p.name.includes(SEP) ? p.name.split(SEP).slice(1).join(SEP).trim() : p.name;
    const desc = p.description || "";
    const aliasMatch = /Aliases:\s*([^.]+)\./i.exec(desc);
    const altMatch = /Approved alternative:\s*(.+)$/i.exec(desc);
    const fromCatalog = this.opts.catalog?.find((c) => c.partNo.toUpperCase() === partNo.toUpperCase());
    const loc = p.locations?.[0];
    const stock = p.inStockQuantity ?? p.availableQuantity ?? (p.locations ?? []).reduce((s, l) => s + (l.availableQuantity ?? 0), 0);
    return {
      partNo,
      name,
      stock,
      bin: loc?.area || p.area || loc?.name || "—",
      machines: (p.assetIds ?? [])
        .map((id) => assetsById.get(id))
        .filter((a): a is MxAsset => Boolean(a))
        .map((a) => this.machineIdOf(a)),
      alternative: altMatch ? altMatch[1].trim() : fromCatalog?.alternative ?? null,
      aliases: aliasMatch ? aliasMatch[1].split(",").map((s) => s.trim()).filter(Boolean) : fromCatalog?.aliases ?? [],
      unitCostInr: typeof p.unitCost === "number" ? p.unitCost / 100 : undefined,
      cmmsId: String(p.id),
    };
  }

  private partRefresh: Promise<PartStock[]> | null = null;

  private refreshParts(): Promise<PartStock[]> {
    if (!this.partRefresh) {
      this.partRefresh = (async () => {
        const [raw, assets] = await Promise.all([
          this.listAll<MxPart>("/parts?limit=200&expand=asset_ids&expand=vendors", "parts"),
          this.assets(),
        ]);
        const parts = raw.map((p) => this.toPartStock(p, assets.byId));
        this.partCache = { at: Date.now(), parts };
        return parts;
      })().finally(() => {
        this.partRefresh = null;
      });
    }
    return this.partRefresh;
  }

  /**
   * Part catalog with stale-while-revalidate: a voice turn never waits on a
   * catalog refresh once the cache is warm (MaintainX round trip from India is
   * ~0.3-1 s). Exact stock for one part comes fresh from getPartStock().
   */
  private async parts(): Promise<PartStock[]> {
    if (!this.partCache) return this.refreshParts();
    if (Date.now() - this.partCache.at >= this.cacheTtlMs) this.refreshParts().catch(() => undefined);
    return this.partCache.parts;
  }

  /** Load assets and parts ahead of the first voice turn. */
  async warmUp(): Promise<void> {
    await this.refreshParts();
  }

  async findParts(query: string, machineId?: string): Promise<PartStock[]> {
    return rankParts(await this.parts(), query, machineId);
  }

  async getPartStock(partNo: string): Promise<PartStock | null> {
    // Always fresh: stock is what the technician acts on.
    try {
      const [{ data }, assets] = await Promise.all([
        this.request<{ part: MxPart }>("GET", `/parts/external/${encodeURIComponent(partNo.trim())}`),
        this.assets(),
      ]);
      return data.part ? this.toPartStock(data.part, assets.byId) : null;
    } catch (err) {
      if (err instanceof CmmsError && err.kind === "not_found") {
        const hit = (await this.parts()).find((p) => p.partNo.toUpperCase() === partNo.trim().toUpperCase());
        return hit ?? null;
      }
      throw err;
    }
  }

  // ---------- Work orders ----------
  workOrderUrl(id: string | number): string {
    return `${(this.opts.appUrl || "https://app.getmaintainx.com").replace(/\/$/, "")}/workorders/${id}`;
  }

  buildWorkOrderBody(wo: WorkOrderInput, assetId: number | null): Record<string, unknown> {
    const prefix = this.opts.titlePrefix ?? "";
    const estop = wo.priority === "emergency_stop" ? "EMERGENCY STOP – " : "";
    const title = `${prefix}${estop}${wo.machineId.toUpperCase()}: ${wo.faultSummary}`.slice(0, 200);
    const description = [
      `Raised by Machine Doctor voice copilot.`,
      `Machine: ${wo.machineId.toUpperCase()}`,
      `Fault: ${wo.faultSummary}`,
      `Parts needed: ${wo.partsNeeded.length ? wo.partsNeeded.join(", ") : "none"}`,
      `LOTO confirmed: ${wo.lotoConfirmed ? "yes" : "no"}`,
      `Confirmed via: ${wo.confirmedVia ?? "spoken read-back"}`,
      `Technician: ${wo.technician ?? "Field Technician"}`,
      `Request key: ${wo.idempotencyKey}`,
    ].join("\n");
    const body: Record<string, unknown> = {
      title,
      description,
      priority: PRIORITY_MAP[wo.priority] ?? "MEDIUM",
      type: "REACTIVE",
      externalId: wo.idempotencyKey.slice(0, 255),
    };
    if (assetId) body.assetId = assetId;
    return body;
  }

  async createWorkOrder(wo: WorkOrderInput): Promise<WorkOrderResult> {
    const asset = await this.resolveAsset(wo.machineId);
    const { status, data } = await this.request<{ id?: number; conflictingMxId?: number }>(
      "POST",
      "/workorders",
      this.buildWorkOrderBody(wo, asset?.id ?? null),
      [409]
    );
    if (status === 409) {
      if (!data.conflictingMxId) throw new CmmsError("MaintainX 409 without conflictingMxId", "bad_request", 409);
      return { id: String(data.conflictingMxId), status: "duplicate", url: this.workOrderUrl(data.conflictingMxId), provider: "maintainx" };
    }
    if (!data.id) throw new CmmsError("MaintainX returned no work order id", "server");
    return { id: String(data.id), status: "created", url: this.workOrderUrl(data.id), provider: "maintainx" };
  }

  async getOpenWorkOrders(machineId: string): Promise<WorkOrder[]> {
    const asset = await this.resolveAsset(machineId);
    if (!asset) return [];
    const q = `/workorders?limit=50&assets=${asset.id}&statuses=OPEN&statuses=IN_PROGRESS&statuses=ON_HOLD`;
    const list = await this.listAll<MxWorkOrder>(q, "workOrders", 2);
    return list.map((w) => ({
      id: String(w.id),
      machineId: this.machineIdOf(asset),
      title: w.title,
      priority: (w.priority || "NONE").toLowerCase(),
      status: (w.status || "OPEN").toLowerCase(),
      createdAt: w.createdAt || "",
      url: this.workOrderUrl(w.id),
    }));
  }

  async addNote(workOrderId: string, text: string): Promise<void> {
    await this.request("POST", `/workorders/${encodeURIComponent(workOrderId)}/comments`, { content: text });
  }

  /** Drop caches (after seeding, or when the dashboard asks for fresh stock). */
  invalidate() {
    this.assetCache = null;
    this.partCache = null;
  }
}
