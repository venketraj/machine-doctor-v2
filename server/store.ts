import fs from "fs";
import path from "path";

export interface MachineRecord {
  machine_id: string;
  name: string;
  model: string;
  bay: string;
  power: string;
  isolator_id: string;
  manual_doc_id: string;
  status: string;
  notes?: string;
}

export interface SparePartRecord {
  part_no: string;
  name: string;
  aliases: string[];
  stock: number;
  bin: string;
  machines: string[];
  alternative: string | null;
  unit_cost_inr: number;
}

export interface WorkOrderRecord {
  wo_id: string;
  machine_id: string;
  fault_summary: string;
  parts_needed: string[];
  priority: "low" | "medium" | "high" | "emergency_stop";
  status: "open" | "closed";
  created_at: string;
  technician?: string;
  loto_confirmed: boolean;
  /** Same key on a retry means the same work order (no duplicates). */
  idempotency_key?: string;
  /** Where the work order lives: "mock" (this store) or a live CMMS such as "maintainx". */
  cmms_provider?: string;
  cmms_id?: string;
  cmms_url?: string;
  /** synced = in the live CMMS; queued = CMMS unreachable, will retry; local = mock only. */
  cmms_sync?: "synced" | "queued" | "local";
}

export interface DebriefRecord {
  debrief_id: string;
  machine_id: string;
  alarm_code: string;
  root_cause: string;
  fix_steps: string[];
  parts_used: string[];
  tip: string;
  technician: string;
  created_at: string;
}

export interface ToolActionEvent {
  id: string;
  session_id: string;
  timestamp: string;
  tool: string;
  args: Record<string, unknown>;
  status: "ok" | "needs_confirmation" | "refused" | "no_match" | "error";
  summary: string;
  latency_ms: number;
}

export interface EscalationEvent {
  id: string;
  session_id: string;
  timestamp: string;
  machine_id: string;
  reason: string;
  query?: string;
}

export class Store {
  private machines: MachineRecord[] = [];
  private parts: SparePartRecord[] = [];
  private workOrders: WorkOrderRecord[] = [];
  private debriefs: DebriefRecord[] = [];
  private events: ToolActionEvent[] = [];
  private escalations: EscalationEvent[] = [];
  private nextWoNumber = 43;
  private runtimeDir: string;

  constructor(runtimeDir?: string) {
    this.runtimeDir = runtimeDir ?? path.resolve(process.env.MD_RUNTIME_DIR || path.join(process.cwd(), "data/runtime"));
    this.seedFromDisk();
    this.loadRuntimeState();
  }

  private ensureRuntimeDir() {
    try {
      if (!fs.existsSync(this.runtimeDir)) {
        fs.mkdirSync(this.runtimeDir, { recursive: true });
      }
    } catch {
      // Ignore if read-only
    }
  }

  private readJsonSafe<T>(filePath: string): T | null {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
      }
    } catch {
      // Corrupt or unreadable runtime file
    }
    return null;
  }

  private writeJsonSafe(filename: string, data: unknown) {
    try {
      this.ensureRuntimeDir();
      const target = path.resolve(this.runtimeDir, filename);
      if (!target.startsWith(path.resolve(this.runtimeDir) + path.sep)) return;
      fs.writeFileSync(target, JSON.stringify(data, null, 2));
    } catch {
      // Non-fatal in ephemeral containers
    }
  }

  seedFromDisk() {
    const dataDir = path.resolve(process.cwd(), "data");
    const machinesPath = path.join(dataDir, "machines.json");
    const partsPath = path.join(dataDir, "spare_parts.json");
    const woPath = path.join(dataDir, "work_orders_seed.json");

    if (fs.existsSync(machinesPath)) {
      this.machines = JSON.parse(fs.readFileSync(machinesPath, "utf-8"));
    }
    if (fs.existsSync(partsPath)) {
      this.parts = JSON.parse(fs.readFileSync(partsPath, "utf-8"));
    }
    if (fs.existsSync(woPath)) {
      this.workOrders = JSON.parse(fs.readFileSync(woPath, "utf-8"));
      this.recomputeNextWoNumber();
    }
  }

  private loadRuntimeState() {
    const savedWos = this.readJsonSafe<WorkOrderRecord[]>(
      path.join(this.runtimeDir, "work_orders.json")
    );
    if (Array.isArray(savedWos) && savedWos.length > 0) {
      const existingIds = new Set(this.workOrders.map((w) => w.wo_id));
      for (const wo of savedWos) {
        if (!existingIds.has(wo.wo_id)) {
          this.workOrders.push(wo);
          existingIds.add(wo.wo_id);
        }
      }
      this.recomputeNextWoNumber();
    }

    const savedDebriefs = this.readJsonSafe<DebriefRecord[]>(
      path.join(this.runtimeDir, "debriefs.json")
    );
    if (Array.isArray(savedDebriefs)) {
      this.debriefs = savedDebriefs;
    }

    const savedEvents = this.readJsonSafe<ToolActionEvent[]>(
      path.join(this.runtimeDir, "events.json")
    );
    if (Array.isArray(savedEvents)) {
      this.events = savedEvents;
    }

    const savedEscalations = this.readJsonSafe<EscalationEvent[]>(
      path.join(this.runtimeDir, "escalations.json")
    );
    if (Array.isArray(savedEscalations)) {
      this.escalations = savedEscalations;
    }
  }

  private recomputeNextWoNumber() {
    const maxNum = this.workOrders.reduce((max, wo) => {
      const match = /^WO-(\d+)$/.exec(wo.wo_id);
      return match ? Math.max(max, parseInt(match[1], 10)) : max;
    }, 42);
    this.nextWoNumber = maxNum + 1;
  }

  listMachines(): MachineRecord[] {
    return [...this.machines];
  }

  getMachine(machineId: string): MachineRecord | undefined {
    const norm = machineId.trim().toUpperCase();
    return this.machines.find((m) => m.machine_id.toUpperCase() === norm);
  }

  listParts(): SparePartRecord[] {
    return [...this.parts];
  }

  findParts(query: string, machineId?: string): SparePartRecord[] {
    const q = query.trim().toLowerCase();
    const mNorm = machineId?.trim().toUpperCase();
    const tokens = q.split(/\s+/).filter((t) => t.length > 1);

    const scored = this.parts
      .map((part) => {
        if (mNorm && mNorm !== "ALL" && !part.machines.includes(mNorm)) {
          return { part, score: 0 };
        }
        let score = 0;
        const partNoLower = part.part_no.toLowerCase();
        const nameLower = part.name.toLowerCase();
        if (partNoLower === q) score += 100;
        else if (partNoLower.includes(q)) score += 60;
        if (nameLower.includes(q)) score += 50;
        for (const alias of part.aliases) {
          const aLower = alias.toLowerCase();
          if (aLower === q) score += 70;
          else if (aLower.includes(q) || q.includes(aLower)) score += 40;
        }
        for (const tok of tokens) {
          if (partNoLower.includes(tok)) score += 15;
          if (nameLower.includes(tok)) score += 12;
          if (part.aliases.some((a) => a.toLowerCase().includes(tok))) score += 10;
        }
        return { part, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.map((x) => x.part);
  }

  listWorkOrders(): WorkOrderRecord[] {
    return [...this.workOrders].reverse();
  }

  peekNextWoId(): string {
    return `WO-${String(this.nextWoNumber).padStart(4, "0")}`;
  }

  resetDemoWorkOrders(): { nextWoId: string } {
    this.workOrders = [];
    this.debriefs = [];
    this.events = [];
    this.escalations = [];
    this.seedFromDisk();
    this.recomputeNextWoNumber();
    for (const fname of ["work_orders.json", "debriefs.json", "events.json", "escalations.json"]) {
      try {
        const target = path.resolve(this.runtimeDir, fname);
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      } catch {
        // Non-fatal
      }
    }
    return { nextWoId: this.peekNextWoId() };
  }

  createWorkOrder(input: {
    machine_id: string;
    fault_summary: string;
    parts_needed?: string[];
    priority: WorkOrderRecord["priority"];
    technician?: string;
    loto_confirmed: boolean;
    idempotency_key?: string;
  }): WorkOrderRecord {
    if (input.idempotency_key) {
      const existing = this.findWorkOrderByKey(input.idempotency_key);
      if (existing) return existing;
    }
    const woId = `WO-${String(this.nextWoNumber).padStart(4, "0")}`;
    this.nextWoNumber += 1;
    const record: WorkOrderRecord = {
      wo_id: woId,
      machine_id: input.machine_id.toUpperCase(),
      fault_summary: input.fault_summary,
      parts_needed: input.parts_needed ?? [],
      priority: input.priority,
      status: "open",
      created_at: new Date().toISOString(),
      technician: input.technician || "Field Technician",
      loto_confirmed: input.loto_confirmed,
      idempotency_key: input.idempotency_key,
    };
    this.workOrders.push(record);
    this.writeJsonSafe("work_orders.json", this.workOrders);
    return record;
  }

  findWorkOrderByKey(key: string): WorkOrderRecord | undefined {
    return this.workOrders.find((w) => w.idempotency_key === key);
  }

  /** Record where a local work order was synced to (or that it is queued for sync). */
  updateWorkOrderCmms(
    woId: string,
    patch: Pick<WorkOrderRecord, "cmms_provider" | "cmms_id" | "cmms_url" | "cmms_sync">
  ): WorkOrderRecord | undefined {
    const wo = this.workOrders.find((w) => w.wo_id === woId);
    if (!wo) return undefined;
    Object.assign(wo, patch);
    this.writeJsonSafe("work_orders.json", this.workOrders);
    return wo;
  }

  listDebriefs(): DebriefRecord[] {
    return [...this.debriefs].reverse();
  }

  saveDebrief(input: Omit<DebriefRecord, "debrief_id" | "created_at">): DebriefRecord {
    const record: DebriefRecord = {
      ...input,
      debrief_id: `DBR-${String(this.debriefs.length + 1).padStart(3, "0")}`,
      created_at: new Date().toISOString(),
    };
    this.debriefs.push(record);
    this.writeJsonSafe("debriefs.json", this.debriefs);
    return record;
  }

  addEvent(event: Omit<ToolActionEvent, "id" | "timestamp">): ToolActionEvent {
    const full: ToolActionEvent = {
      ...event,
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
    };
    this.events.unshift(full);
    if (this.events.length > 200) this.events.length = 200;
    this.writeJsonSafe("events.json", this.events);
    return full;
  }

  listEvents(limit = 50): ToolActionEvent[] {
    return this.events.slice(0, limit);
  }

  recordEscalation(input: Omit<EscalationEvent, "id" | "timestamp">): EscalationEvent {
    const esc: EscalationEvent = {
      ...input,
      id: `esc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
    };
    this.escalations.unshift(esc);
    if (this.escalations.length > 100) this.escalations.length = 100;
    this.writeJsonSafe("escalations.json", this.escalations);
    return esc;
  }

  listEscalations(): EscalationEvent[] {
    return [...this.escalations];
  }
}

export const store = new Store();
