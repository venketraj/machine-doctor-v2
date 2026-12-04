import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { MaintainXAdapter } from "../server/cmms/maintainx.ts";
import { MockCmmsAdapter, toPartStock } from "../server/cmms/mock.ts";
import { ResilientCmms } from "../server/cmms/resilient.ts";
import { CmmsAdapter, CmmsError, WorkOrderInput } from "../server/cmms/types.ts";
import { Store } from "../server/store.ts";

// ---------- A tiny in-memory MaintainX (same JSON shapes as api.getmaintainx.com/v1) ----------
function fakeMaintainX(opts: { delayMs?: number; down?: boolean } = {}) {
  const assets = [
    { id: 101, name: "VMC-2 · Acme VMC-850 #2", externalId: "VMC-2", status: { status: "ONLINE" } },
    { id: 102, name: "VMC-3 · Acme VMC-850 #3", externalId: "VMC-3" },
    { id: 103, name: "IM-1 · Apex-H150 #1", externalId: "IM-1" },
  ];
  const seed = JSON.parse(fs.readFileSync(path.resolve("data/spare_parts.json"), "utf-8")) as Array<Record<string, any>>;
  const ids: Record<string, number> = { "VMC-2": 101, "VMC-3": 102, "IM-1": 103 };
  const parts = seed.map((p, i) => ({
    id: 900 + i,
    name: `${p.part_no} · ${p.name}`,
    externalId: p.part_no,
    description: `Aliases: ${p.aliases.join(", ")}.${p.alternative ? ` Approved alternative: ${p.alternative}` : ""}`,
    inStockQuantity: p.stock,
    unitCost: p.unit_cost_inr * 100,
    locations: [{ locationId: 1, name: "General", area: p.bin, availableQuantity: p.stock }],
    assetIds: (p.machines as string[]).map((m) => ids[m]),
  }));
  const workOrders: Array<Record<string, any>> = [];
  const comments: Array<{ wo: number; content: string }> = [];
  const calls: string[] = [];
  let nextWo = 5000;

  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push(`${method} ${u.pathname}`);
    if (opts.down) throw new TypeError("fetch failed");
    if (opts.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, opts.delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if ((init.headers as Record<string, string>).Authorization !== "Bearer good-key") return new Response('"Invalid token"', { status: 401 });
    const p = u.pathname.replace("/v1", "");
    if (method === "GET" && p === "/assets") return json(200, { assets, nextCursor: null });
    if (method === "GET" && p.startsWith("/assets/external/")) {
      const a = assets.find((x) => x.externalId === decodeURIComponent(p.split("/").pop()!));
      return a ? json(200, { asset: a }) : json(404, { error: "Asset Not Found" });
    }
    if (method === "GET" && p === "/parts") return json(200, { parts, nextCursor: null });
    if (method === "GET" && p.startsWith("/parts/external/")) {
      const x = parts.find((q) => q.externalId === decodeURIComponent(p.split("/").pop()!));
      return x ? json(200, { part: x }) : json(404, { error: "Part Not Found" });
    }
    if (method === "POST" && p === "/workorders") {
      const body = JSON.parse(String(init.body));
      if (!body.title) return json(400, { errors: [{ error: "title is required" }] });
      const dup = workOrders.find((w) => w.externalId && w.externalId === body.externalId);
      if (dup) return json(409, { conflictingMxId: dup.id, isDeleted: false });
      const wo = { ...body, id: nextWo++, status: "OPEN", createdAt: new Date().toISOString() };
      workOrders.push(wo);
      return json(200, { id: wo.id });
    }
    if (method === "GET" && p === "/workorders") {
      const asset = Number(u.searchParams.get("assets"));
      return json(200, { workOrders: workOrders.filter((w) => w.assetId === asset), nextCursor: null });
    }
    const m = /^\/workorders\/(\d+)\/comments$/.exec(p);
    if (method === "POST" && m) {
      const id = Number(m[1]);
      if (!workOrders.some((w) => w.id === id)) return json(404, { error: "Work Order Not Found" });
      comments.push({ wo: id, content: JSON.parse(String(init.body)).content });
      return json(201, { id: 1 });
    }
    return json(404, { error: "no route" });
  }) as unknown as typeof fetch;

  return { fetchImpl, workOrders, comments, calls, opts };
}

function tmpStore() {
  return new Store(fs.mkdtempSync(path.join(os.tmpdir(), "md-cmms-")));
}

const WO: Omit<WorkOrderInput, "idempotencyKey"> = {
  machineId: "VMC-2",
  faultSummary: "Alarm 2001 spindle overload, cooling fan not spinning",
  partsNeeded: ["SP-FAN-24V"],
  priority: "high",
  lotoConfirmed: true,
  confirmedVia: "verbal_readback",
};

// ---------- One contract suite, run against every adapter ----------
const adapters: Array<[string, () => CmmsAdapter]> = [
  ["mock", () => new MockCmmsAdapter(tmpStore())],
  ["maintainx (fake API)", () => new MaintainXAdapter({ apiKey: "good-key", fetchImpl: fakeMaintainX().fetchImpl })],
];

describe.each(adapters)("CmmsAdapter contract: %s", (_name, make) => {
  it("finds the fan motor for VMC-2 with stock 2 in bin B-14", async () => {
    const parts = await make().findParts("fan motor", "VMC-2");
    expect(parts[0].partNo).toBe("SP-FAN-24V");
    expect(parts[0].stock).toBe(2);
    expect(parts[0].bin).toBe("B-14");
  });

  it("reports the P4 bearing out of stock with the P5 alternative", async () => {
    const p = await make().getPartStock("SP-BRG-7014");
    expect(p?.stock).toBe(0);
    expect(p?.alternative).toMatch(/SP-BRG-7014-P5/);
  });

  it("filters parts by machine", async () => {
    const parts = await make().findParts("hydraulic filter", "VMC-2");
    expect(parts.find((p) => p.partNo === "SP-HYD-FLT")).toBeUndefined();
  });

  it("resolves an asset by plant machine ID", async () => {
    const a = await make().getAsset("vmc-2");
    expect(a?.machineId).toBe("VMC-2");
    expect(await make().getAsset("NOPE-9")).toBeNull();
  });

  it("creates a work order once per idempotency key", async () => {
    const adapter = make();
    const first = await adapter.createWorkOrder({ ...WO, idempotencyKey: "k-1" });
    const retry = await adapter.createWorkOrder({ ...WO, idempotencyKey: "k-1" });
    expect(first.status).toBe("created");
    expect(retry.status).toBe("duplicate");
    expect(retry.id).toBe(first.id);
    const open = await adapter.getOpenWorkOrders("VMC-2");
    expect(open.filter((w) => w.id === first.id)).toHaveLength(1);
    await adapter.addNote(first.id, "debrief: replaced fan");
  });
});

// ---------- MaintainX specifics ----------
describe("MaintainXAdapter", () => {
  it("maps priority, asset, LOTO and the idempotency key into the request", async () => {
    const fake = fakeMaintainX();
    const mx = new MaintainXAdapter({ apiKey: "good-key", fetchImpl: fake.fetchImpl, titlePrefix: "[TEST] " });
    await mx.createWorkOrder({ ...WO, priority: "emergency_stop", idempotencyKey: "k-9" });
    const sent = fake.workOrders[0];
    expect(sent.title).toBe("[TEST] EMERGENCY STOP – VMC-2: Alarm 2001 spindle overload, cooling fan not spinning");
    expect(sent.priority).toBe("HIGH");
    expect(sent.assetId).toBe(101);
    expect(sent.externalId).toBe("k-9");
    expect(sent.description).toMatch(/LOTO confirmed: yes/);
  });

  it("turns a bad key into a non-retryable auth error", async () => {
    const mx = new MaintainXAdapter({ apiKey: "bad", fetchImpl: fakeMaintainX().fetchImpl });
    await expect(mx.findParts("fan")).rejects.toMatchObject({ kind: "auth", retryable: false });
  });

  it("times out after timeoutMs", async () => {
    const mx = new MaintainXAdapter({ apiKey: "good-key", timeoutMs: 50, fetchImpl: fakeMaintainX({ delayMs: 500 }).fetchImpl });
    const t0 = Date.now();
    await expect(mx.findParts("fan")).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - t0).toBeLessThan(400);
  });
});

// ---------- Resilience: fallback reads, queued writes, no duplicates on retry ----------
describe("ResilientCmms", () => {
  it("answers reads from the local snapshot when MaintainX is down", async () => {
    const down = new MaintainXAdapter({ apiKey: "good-key", fetchImpl: fakeMaintainX({ down: true }).fetchImpl });
    const r = new ResilientCmms(down, { fallback: new MockCmmsAdapter(tmpStore()) });
    const parts = await r.findParts("fan motor", "VMC-2");
    expect(parts[0]).toMatchObject({ partNo: "SP-FAN-24V", source: "fallback" });
    expect(r.getStats().byOp.findParts.fallbacks).toBe(1);
  });

  it("queues a work order on timeout and syncs it once when MaintainX is back", async () => {
    const fake = fakeMaintainX({ delayMs: 500 });
    const mx = new MaintainXAdapter({ apiKey: "good-key", timeoutMs: 50, fetchImpl: fake.fetchImpl });
    const synced: string[] = [];
    let saved: unknown[] = [];
    const r = new ResilientCmms(mx, { saveOutbox: (i) => (saved = i), onSynced: (_wo, res) => synced.push(res.id) });

    const first = await r.createWorkOrder({ ...WO, idempotencyKey: "k-q" });
    expect(first.status).toBe("queued");
    expect(saved).toHaveLength(1);
    // A repeated tool call while queued does not queue twice.
    expect((await r.createWorkOrder({ ...WO, idempotencyKey: "k-q" })).status).toBe("queued");
    expect(r.getOutbox()).toHaveLength(1);

    fake.opts.delayMs = 0; // CMMS recovers
    const flushed = await r.flushOutbox();
    expect(flushed).toEqual({ synced: 1, remaining: 0 });
    expect(synced).toHaveLength(1);
    // The timed-out first attempt may or may not have landed; either way there is exactly one work order.
    expect(fake.workOrders.filter((w) => w.externalId === "k-q")).toHaveLength(1);
  });

  it("does not queue requests the CMMS refuses (bad key)", async () => {
    const r = new ResilientCmms(new MaintainXAdapter({ apiKey: "bad", fetchImpl: fakeMaintainX().fetchImpl }));
    await expect(r.createWorkOrder({ ...WO, idempotencyKey: "k-x" })).rejects.toBeInstanceOf(CmmsError);
    expect(r.getOutbox()).toHaveLength(0);
  });

  it("logs latency per operation", async () => {
    const r = new ResilientCmms(new MockCmmsAdapter(tmpStore()));
    await r.findParts("relay");
    await r.getPartStock("SP-OLR-18A");
    const s = r.getStats();
    expect(s.byOp.findParts.calls).toBe(1);
    expect(s.byOp.getPartStock.calls).toBe(1);
  });
});

it("mock catalog maps every bundled part", () => {
  const parts = tmpStore().listParts().map(toPartStock);
  expect(parts.length).toBeGreaterThanOrEqual(6);
});
