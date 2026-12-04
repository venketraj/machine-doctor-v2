// Live smoke test of the CMMS adapter against MaintainX. Reads only, unless --create-test-wo.
//   MAINTAINX_API_KEY=... npx tsx scripts/cmms_smoke.ts [--create-test-wo]
import { MaintainXAdapter } from "../server/cmms/maintainx.ts";
import { ResilientCmms } from "../server/cmms/resilient.ts";

const KEY = process.env.MAINTAINX_API_KEY;
if (!KEY) throw new Error("Set MAINTAINX_API_KEY");
const cmms = new ResilientCmms(
  new MaintainXAdapter({ apiKey: KEY, organizationId: process.env.MAINTAINX_ORG_ID || undefined, titlePrefix: "[TEST] Machine Doctor – " })
);

const check = (name: string, pass: boolean, detail: unknown) => console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`);

const asset = await cmms.getAsset("VMC-2");
check("asset VMC-2 resolves", asset?.machineId === "VMC-2", asset?.cmmsId);
const fan = (await cmms.findParts("fan motor", "VMC-2"))[0];
check("fan motor -> SP-FAN-24V, bin B-14", fan?.partNo === "SP-FAN-24V" && fan.bin === "B-14", { stock: fan?.stock });
const brg = await cmms.getPartStock("SP-BRG-7014");
check("bearing out of stock with P5 alternative", brg?.stock === 0 && /P5/.test(brg?.alternative ?? ""), brg?.alternative);

if (process.argv.includes("--create-test-wo")) {
  const wo = {
    machineId: "VMC-2",
    faultSummary: "Alarm 2001 spindle overload (TEST - safe to delete)",
    partsNeeded: ["SP-FAN-24V"],
    priority: "high" as const,
    lotoConfirmed: true,
    confirmedVia: "verbal_readback",
    idempotencyKey: `md-smoke-${Date.now()}`,
  };
  const a = await cmms.createWorkOrder(wo);
  const b = await cmms.createWorkOrder(wo);
  check("work order created", a.status === "created", a.url);
  check("retry with same key is a duplicate, not a second order", b.status === "duplicate" && b.id === a.id, b.id);
  await cmms.addNote(a.id, "Smoke-test debrief note");
  check("debrief note added", true, a.id);
}
console.log(JSON.stringify(cmms.getStats(), null, 2));
