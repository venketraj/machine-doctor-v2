// Picks the CMMS from CMMS_PROVIDER (mock | maintainx). The voice agent's tools
// only ever call `cmms` and never a vendor API directly.
import fs from "fs";
import path from "path";
import { store } from "../store.ts";
import { MaintainXAdapter } from "./maintainx.ts";
import { MockCmmsAdapter, toPartStock } from "./mock.ts";
import { OutboxItem, ResilientCmms } from "./resilient.ts";
import { CmmsAdapter, CmmsProviderName } from "./types.ts";

export * from "./types.ts";
export { ResilientCmms } from "./resilient.ts";

const OUTBOX_FILE = path.resolve(process.cwd(), "data/runtime/cmms_outbox.json");

export function cmmsProviderFromEnv(): CmmsProviderName {
  const v = (process.env.CMMS_PROVIDER || "mock").trim().toLowerCase();
  return v === "maintainx" ? "maintainx" : "mock";
}

function buildInner(provider: CmmsProviderName, mock: MockCmmsAdapter): CmmsAdapter {
  if (provider === "maintainx") {
    const apiKey = (process.env.MAINTAINX_API_KEY || "").trim();
    if (!apiKey) {
      console.warn("[cmms] CMMS_PROVIDER=maintainx but MAINTAINX_API_KEY is empty; using mock CMMS.");
      return mock;
    }
    return new MaintainXAdapter({
      apiKey,
      organizationId: (process.env.MAINTAINX_ORG_ID || "").trim() || undefined,
      baseUrl: process.env.MAINTAINX_BASE_URL || undefined,
      timeoutMs: Number(process.env.CMMS_TIMEOUT_MS || "2000") || 2000,
      titlePrefix: process.env.CMMS_TITLE_PREFIX || "",
      catalog: store.listParts().map(toPartStock),
    });
  }
  return mock;
}

function loadOutbox(): OutboxItem[] {
  try {
    if (fs.existsSync(OUTBOX_FILE)) return JSON.parse(fs.readFileSync(OUTBOX_FILE, "utf-8"));
  } catch {
    /* corrupt file: start empty */
  }
  return [];
}

function saveOutbox(items: OutboxItem[]) {
  try {
    fs.mkdirSync(path.dirname(OUTBOX_FILE), { recursive: true });
    fs.writeFileSync(OUTBOX_FILE, JSON.stringify(items, null, 2));
  } catch {
    /* read-only container: keep in memory */
  }
}

const mockAdapter = new MockCmmsAdapter(store);
const inner = buildInner(cmmsProviderFromEnv(), mockAdapter);

export const cmms = new ResilientCmms(inner, {
  fallback: inner === mockAdapter ? undefined : mockAdapter,
  loadOutbox,
  saveOutbox,
  onSynced: (wo, result) => {
    const local = store.findWorkOrderByKey(wo.idempotencyKey);
    if (local) {
      store.updateWorkOrderCmms(local.wo_id, {
        cmms_provider: result.provider,
        cmms_id: result.id,
        cmms_url: result.url,
        cmms_sync: "synced",
      });
    }
    console.log(JSON.stringify({ cmms: "outbox_synced", key: wo.idempotencyKey, id: result.id }));
  },
  onLog: (e) => {
    if (process.env.CMMS_LOG !== "off") console.log(JSON.stringify({ cmms: e.op, provider: e.provider, ms: e.ms, outcome: e.outcome, error: e.error }));
  },
});

if (inner instanceof MaintainXAdapter) {
  inner
    .warmUp()
    .then(() => console.log("[cmms] MaintainX catalog warmed up"))
    .catch((e) => console.warn(`[cmms] MaintainX warm-up failed: ${(e as Error).message}`));
}

if (cmms.provider !== "mock") {
  const t = setInterval(() => {
    if (cmms.getOutbox().length) cmms.flushOutbox().catch(() => undefined);
  }, 30_000);
  t.unref?.();
}
