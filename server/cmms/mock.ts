// Mock CMMS over the bundled JSON files (data/*.json via Store).
// Used for the offline demo and as the read fallback when a live CMMS is down.
import { Store, SparePartRecord } from "../store.ts";
import {
  Asset,
  CmmsAdapter,
  PartStock,
  rankParts,
  WorkOrder,
  WorkOrderInput,
  WorkOrderResult,
} from "./types.ts";

export function toPartStock(p: SparePartRecord): PartStock {
  return {
    partNo: p.part_no,
    name: p.name,
    stock: p.stock,
    bin: p.bin,
    machines: p.machines,
    alternative: p.alternative,
    aliases: p.aliases,
    unitCostInr: p.unit_cost_inr,
  };
}

export class MockCmmsAdapter implements CmmsAdapter {
  readonly provider = "mock" as const;
  private notes = new Map<string, string[]>();

  constructor(private readonly store: Store) {}

  async getAsset(machineId: string): Promise<Asset | null> {
    const m = this.store.getMachine(machineId);
    if (!m) return null;
    return {
      machineId: m.machine_id,
      name: m.name,
      cmmsId: m.machine_id,
      location: m.bay,
      status: m.status,
      description: `${m.model}. Power ${m.power}. Isolator ${m.isolator_id}.`,
    };
  }

  async findParts(query: string, machineId?: string): Promise<PartStock[]> {
    return rankParts(this.store.listParts().map(toPartStock), query, machineId);
  }

  async getPartStock(partNo: string): Promise<PartStock | null> {
    const p = this.store.listParts().find((x) => x.part_no.toUpperCase() === partNo.trim().toUpperCase());
    return p ? toPartStock(p) : null;
  }

  async createWorkOrder(wo: WorkOrderInput): Promise<WorkOrderResult> {
    const before = this.store.findWorkOrderByKey(wo.idempotencyKey);
    const rec = this.store.createWorkOrder({
      machine_id: wo.machineId,
      fault_summary: wo.faultSummary,
      parts_needed: wo.partsNeeded,
      priority: wo.priority,
      technician: wo.technician,
      loto_confirmed: wo.lotoConfirmed,
      idempotency_key: wo.idempotencyKey,
    });
    return { id: rec.wo_id, status: before ? "duplicate" : "created", provider: "mock" };
  }

  async getOpenWorkOrders(machineId: string): Promise<WorkOrder[]> {
    const m = machineId.trim().toUpperCase();
    return this.store
      .listWorkOrders()
      .filter((w) => w.machine_id === m && w.status === "open")
      .map((w) => ({
        id: w.wo_id,
        machineId: w.machine_id,
        title: w.fault_summary,
        priority: w.priority,
        status: w.status,
        createdAt: w.created_at,
      }));
  }

  async addNote(workOrderId: string, text: string): Promise<void> {
    const list = this.notes.get(workOrderId) ?? [];
    list.push(text);
    this.notes.set(workOrderId, list);
  }

  /** Test helper. */
  getNotes(workOrderId: string): string[] {
    return this.notes.get(workOrderId) ?? [];
  }
}
