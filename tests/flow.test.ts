// End-to-end tool flow for one breakdown call, without Gemini: the same calls the
// Live model makes, in demo order, through the real guard, RAG, CMMS adapter and store.
import { describe, expect, it } from "vitest";
import { SessionGuard } from "../server/guard.ts";
import { store } from "../server/store.ts";
import { executeToolCall } from "../server/tools.ts";

describe("Demo call flow (VMC-2, alarm 2001)", () => {
  const guard = new SessionGuard();
  const sid = `flow-${Date.now()}`;
  const wo = { machine_id: "VMC-2", fault_summary: "Alarm 2001 spindle overload, fan not spinning", parts_needed: ["SP-FAN-24V"], priority: "high" };

  it("1. grounded answer cites manual page 12/13", async () => {
    const r = await executeToolCall(sid, guard, "search_machine_manuals", { query: "spindle overload alarm 2001", machine_id: "VMC-2", alarm_code: "2001" });
    expect(r.status).toBe("ok");
    expect((r.chunks as Array<{ citation: string }>)[0].citation).toMatch(/ACME-VMC-850, page 1[23]/);
  });

  it("2. refuses to guess outside the manuals", async () => {
    const r = await executeToolCall(sid, guard, "search_machine_manuals", { query: "best coolant brand", machine_id: "VMC-2" });
    expect(r.status).toBe("no_match");
  });

  it("3. checks spare-part stock through the CMMS adapter", async () => {
    const r = await executeToolCall(sid, guard, "check_spare_parts_inventory", { part_query: "fan motor", machine_id: "VMC-2" });
    expect(r).toMatchObject({ status: "ok", source: "mock" });
    expect((r.parts as Array<Record<string, unknown>>)[0]).toMatchObject({ part_no: "SP-FAN-24V", stock: 2, bin: "B-14" });
  });

  it("4. blocks the work order until LOTO is confirmed", async () => {
    const r = await executeToolCall(sid, guard, "create_maintenance_work_order", { ...wo, user_confirmed: true });
    expect(String(r.status)).not.toBe("created");
  });

  it("5. after LOTO: read-back first, then creates exactly one work order on a spoken yes", async () => {
    guard.confirmAllLoto("VMC-2");
    const first = await executeToolCall(sid, guard, "create_maintenance_work_order", { ...wo, user_confirmed: false });
    expect(first.status).toBe("needs_confirmation");
    expect(String(first.readback)).toMatch(/VMC-2/);

    guard.processUserUtterance("aama, podunga");
    const created = await executeToolCall(sid, guard, "create_maintenance_work_order", { ...wo, user_confirmed: true });
    expect(created.status).toBe("created");
    expect(created.cmms).toMatchObject({ provider: "mock", sync: "local" });
    const local = store.listWorkOrders().find((w) => w.wo_id === created.wo_id);
    expect(local?.idempotency_key).toMatch(new RegExp(`^md-${sid}-`));
  });

  it("6. a work order the technician did not confirm is refused", async () => {
    const r = await executeToolCall(sid, guard, "create_maintenance_work_order", { ...wo, machine_id: "VMC-3", user_confirmed: true });
    expect(String(r.status)).not.toBe("created");
  });
});

describe("LOTO cannot be bypassed with an 'escalated:' prefix", () => {
  it("refuses an escalated work order before LOTO unless a manual search really missed", async () => {
    const guard = new SessionGuard();
    const sid = `esc-${Date.now()}`;
    const wo = { machine_id: "VMC-2", fault_summary: "escalated: VMC-2 alarm 2001 fan not spinning", priority: "high", user_confirmed: false };
    const blocked = await executeToolCall(sid, guard, "create_maintenance_work_order", wo);
    expect(String(blocked.status)).toBe("loto_required");

    await executeToolCall(sid, guard, "search_machine_manuals", { query: "best coolant brand", machine_id: "VMC-2" });
    const allowed = await executeToolCall(sid, guard, "create_maintenance_work_order", wo);
    expect(allowed.status).toBe("needs_confirmation");
  });
});
