// Seeds a MaintainX account with the demo machines and spare parts from data/*.json.
// Idempotent: uses MaintainX's upsert-by-external-ID endpoints, so re-running updates, never duplicates.
//   MAINTAINX_API_KEY=... npx tsx scripts/cmms_seed_maintainx.ts
import fs from "fs";
import path from "path";

const KEY = process.env.MAINTAINX_API_KEY;
if (!KEY) throw new Error("Set MAINTAINX_API_KEY");
const BASE = process.env.MAINTAINX_BASE_URL || "https://api.getmaintainx.com/v1";
const headers: Record<string, string> = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
if (process.env.MAINTAINX_ORG_ID) headers["x-organization-id"] = process.env.MAINTAINX_ORG_ID;

async function mx(method: string, p: string, body?: unknown) {
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(data)}`);
  return data as any;
}

const read = (f: string) => JSON.parse(fs.readFileSync(path.resolve("data", f), "utf-8"));
const machines = read("machines.json");
const parts = read("spare_parts.json");

const { locations } = await mx("GET", "/locations?limit=200");
const locationId: number = locations[0].id; // the account's default location ("General" on a new trial)

const assetIds: Record<string, number> = {};
for (const m of machines) {
  const { asset } = await mx("PATCH", `/assets/external/${encodeURIComponent(m.machine_id)}`, {
    name: `${m.machine_id} · ${m.name}`,
    description: `Machine Doctor demo asset (synthetic). ${m.bay}. Power ${m.power}. Isolator ${m.isolator_id}.`,
    locationId,
    barcode: m.machine_id,
  });
  assetIds[m.machine_id] = asset.id;
  console.log(`asset ${m.machine_id} -> ${asset.id}`);
}

for (const p of parts) {
  const description = [
    `Machine Doctor demo part (synthetic). Part no ${p.part_no}. Bin ${p.bin}.`,
    `Aliases: ${p.aliases.join(", ")}.`,
    p.alternative ? `Approved alternative: ${p.alternative}` : "",
  ].filter(Boolean).join(" ");
  const { part } = await mx("PATCH", `/parts/external/${encodeURIComponent(p.part_no)}`, {
    name: `${p.part_no} · ${p.name}`,
    description,
    barcode: p.part_no,
    unitCost: p.unit_cost_inr * 100, // MaintainX stores cost in minor units
    assetIds: p.machines.map((m: string) => assetIds[m]).filter(Boolean),
    partTypes: ["Spare"],
    // PATCH takes {addedUpdated: [...]}, POST takes a plain array
    locations: { addedUpdated: [{ locationId, availableQuantity: p.stock, minimumQuantity: 1, area: p.bin }] },
  });
  console.log(`part ${p.part_no} -> ${part.id} (stock ${part.inStockQuantity})`);
}
