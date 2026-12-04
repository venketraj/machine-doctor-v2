# CMMS integration (pluggable adapter)

Judges' ask: "migrate the mocked spare-part store to live CMMS integrations."
Machine Doctor's voice tools now call one `CmmsAdapter` interface and never a vendor API directly.

```
Gemini Live tool call ─▶ server/tools.ts ─▶ cmms (ResilientCmms)
                                              ├─ MaintainXAdapter  (CMMS_PROVIDER=maintainx, live REST API)
                                              └─ MockCmmsAdapter   (CMMS_PROVIDER=mock, bundled JSON; also the offline fallback)
```

| File | Role |
|---|---|
| `server/cmms/types.ts` | `CmmsAdapter` interface, vendor-neutral `Asset`, `PartStock`, `WorkOrder` shapes, shared part ranking |
| `server/cmms/mock.ts` | Adapter over `data/*.json` |
| `server/cmms/maintainx.ts` | MaintainX REST v1 adapter (bearer key) |
| `server/cmms/resilient.ts` | Latency log, read fallback, write outbox with retry |
| `server/cmms/index.ts` | Picks the adapter from `CMMS_PROVIDER` |
| `GET /api/cmms/status` | Provider, p50/p95 per call, fallbacks, queued work orders |

## Safety and reliability
- **Writes only after the spoken read-back.** V1's argument lock in `guard.ts` is unchanged: the CMMS is called only after the technician says yes to the same arguments.
- **Idempotency key** per confirmed request (`md-<session>-<args hash>`), sent as MaintainX `externalId`. MaintainX answers 409 with the existing ID on a repeat, so a retry never creates a duplicate.
- **2 s timeout** (`CMMS_TIMEOUT_MS`). Reads then answer from the local snapshot and the agent tells the technician to confirm at the store. Writes are queued in `data/runtime/cmms_outbox.json` and retried every 30 s with the same key; the technician hears "saved, will sync".
- Requests MaintainX refuses (bad key, bad input) are not queued; the order stays local and the supervisor is told.
- Every call is logged with its latency (stdout JSON + `/api/cmms/status`).
- Voice debriefs are added as a comment on the machine's latest live work order.

## MaintainX mapping
| Machine Doctor | MaintainX |
|---|---|
| machine ID `VMC-2` | Asset `externalId` |
| part no `SP-FAN-24V` | Part `externalId`; stock = `inStockQuantity`; bin = `locations[0].area` |
| aliases / approved alternative | Part description (`Aliases: …`, `Approved alternative: …`) |
| priority low/medium/high/emergency_stop | `LOW`/`MEDIUM`/`HIGH`/`HIGH` (+ "EMERGENCY STOP" in title) |
| work order | `POST /workorders` (type `REACTIVE`, `assetId`, `externalId`) |
| debrief | `POST /workorders/{id}/comments` |

API access needs a MaintainX Premium/Enterprise plan or trial. Key: Settings > Integrations > API Keys. On Cloud Run, keep it in Secret Manager.

## Run it
```bash
# offline demo (default)
CMMS_PROVIDER=mock npm run dev

# live MaintainX
npx tsx scripts/cmms_seed_maintainx.ts          # once: demo machines + parts (idempotent)
npx tsx scripts/cmms_smoke.ts --create-test-wo  # live check
CMMS_PROVIDER=maintainx MAINTAINX_API_KEY=... npm run dev
```
`npm test` runs one contract suite against both adapters (MaintainX against an in-memory fake with the real JSON shapes), plus timeout, fallback, outbox and duplicate tests.

## Live test, 4 Dec 2026 (MaintainX trial, called from India)
| Check | Result |
|---|---|
| Resolve asset VMC-2 | pass, 660–840 ms |
| "fan motor" on VMC-2 → SP-FAN-24V, stock 2, bin B-14 | pass, 706 ms cold, <1 ms warm (cached catalog) |
| SP-BRG-7014 → stock 0 + P5 alternative | pass, ~1,060 ms (always fresh) |
| Part list filtered by machine | pass |
| Wrong key → auth error, not retried | pass |
| Create work order (HIGH, asset linked, REACTIVE) | pass, 450–680 ms |
| Retry with same key → same ID (409), no duplicate | pass |
| Open work orders for VMC-2 | pass, 268 ms |
| Debrief note as comment | pass, 725 ms |
| Forced timeout → queued → flushed once CMMS back → exactly one work order | pass |

Two test work orders titled `[TEST] Machine Doctor – …` were created in the trial account and can be deleted.
