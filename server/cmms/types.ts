// Vendor-neutral CMMS shapes. Every adapter converts its vendor's JSON to and
// from these, so a vendor field rename stays inside one adapter file.

export type CmmsProviderName = "mock" | "maintainx";

export type WorkOrderPriority = "low" | "medium" | "high" | "emergency_stop";

export interface Asset {
  machineId: string; // plant-facing ID used by the voice agent, e.g. "VMC-2"
  name: string;
  cmmsId?: string; // vendor's own ID, e.g. MaintainX asset id
  location?: string;
  status?: string;
  description?: string;
}

export interface PartStock {
  partNo: string; // plant part number, e.g. "SP-FAN-24V"
  name: string;
  stock: number;
  bin: string;
  machines: string[];
  alternative: string | null;
  aliases: string[];
  unitCostInr?: number;
  cmmsId?: string;
}

export interface WorkOrderInput {
  machineId: string;
  faultSummary: string;
  partsNeeded: string[];
  priority: WorkOrderPriority;
  lotoConfirmed: boolean;
  confirmedVia?: string; // e.g. "verbal_readback"
  technician?: string;
  /** Stable key per confirmed request. A retry with the same key never creates a duplicate. */
  idempotencyKey: string;
}

export interface WorkOrderResult {
  id: string; // vendor's work order id ("WO-0043" for mock, "4211" for MaintainX)
  status: "created" | "duplicate" | "queued";
  url?: string;
  provider: CmmsProviderName;
}

export interface WorkOrder {
  id: string;
  machineId: string;
  title: string;
  priority: string;
  status: string;
  createdAt: string;
  url?: string;
}

export interface CmmsAdapter {
  readonly provider: CmmsProviderName;
  getAsset(machineId: string): Promise<Asset | null>;
  /** Free-text part lookup ("fan motor", "SP-BRG-7014"), optionally filtered to a machine. Best match first. */
  findParts(query: string, machineId?: string): Promise<PartStock[]>;
  getPartStock(partNo: string): Promise<PartStock | null>;
  createWorkOrder(wo: WorkOrderInput): Promise<WorkOrderResult>;
  getOpenWorkOrders(machineId: string): Promise<WorkOrder[]>;
  addNote(workOrderId: string, text: string): Promise<void>;
}

export class CmmsError extends Error {
  constructor(
    message: string,
    public readonly kind: "timeout" | "network" | "auth" | "not_found" | "bad_request" | "server",
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = "CmmsError";
  }
  /** Worth retrying later (CMMS down or slow), as opposed to a request the CMMS will always refuse. */
  get retryable(): boolean {
    return this.kind === "timeout" || this.kind === "network" || this.kind === "server";
  }
}

/** Shared ranking so every adapter answers "fan motor" the same way. */
export function rankParts(parts: PartStock[], query: string, machineId?: string): PartStock[] {
  const q = query.trim().toLowerCase();
  const mNorm = machineId?.trim().toUpperCase();
  const tokens = q.split(/\s+/).filter((t) => t.length > 1);
  return parts
    .map((part) => {
      if (mNorm && mNorm !== "ALL" && part.machines.length > 0 && !part.machines.includes(mNorm)) {
        return { part, score: 0 };
      }
      let score = 0;
      const pn = part.partNo.toLowerCase();
      const name = part.name.toLowerCase();
      if (pn === q) score += 100;
      else if (pn.includes(q)) score += 60;
      if (name.includes(q)) score += 50;
      for (const alias of part.aliases) {
        const a = alias.toLowerCase();
        if (a === q) score += 70;
        else if (a.includes(q) || q.includes(a)) score += 40;
      }
      for (const tok of tokens) {
        if (pn.includes(tok)) score += 15;
        if (name.includes(tok)) score += 12;
        if (part.aliases.some((a) => a.toLowerCase().includes(tok))) score += 10;
      }
      return { part, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.part);
}
