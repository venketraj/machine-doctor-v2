# Machine Doctor V5 — AI Studio handoff (read this first)

This repo is V1 plus the changes that answer the judges' feedback:
> "prove sub-second latency with RNNoise under real factory noise and migrate the mocked Firestore spare-part store to live CMMS integrations."

Everything below is already implemented and tested (`docs/TEST_REPORT.md`). Your job in AI Studio is to **import, configure, run, verify and record**, not to rebuild.

---

## 1. The single prompt to paste into AI Studio Build (after importing this repo)

```
You are working on the imported Machine Doctor repo. Read AI_STUDIO_HANDOFF.md, docs/FEEDBACK_ALIGNMENT.md,
docs/CMMS.md, docs/OBSERVABILITY.md and docs/TEST_REPORT.md first. The code is complete and tested.
Do NOT rewrite, rename, restructure or "simplify" any of: server/cmms/*, server/log.ts, server/metrics.ts,
server/rag.ts, server/guard.ts, server/tools.ts, src/lib/micChain.ts, public/pcm-capture-worklet.js.
Keep the Node/Express + ws server (server.ts) as the backend; Gemini calls must stay server-side.
Tasks:
1. Install dependencies and make `npm run lint`, `npm test` and `npm run build` pass. If anything fails,
   fix only the root cause and tell me exactly what you changed and why.
2. Make sure the app reads these secrets/env vars: GEMINI_API_KEY (required), CMMS_PROVIDER
   ("mock" or "maintainx"), MAINTAINX_API_KEY (only when maintainx), CMMS_TITLE_PREFIX (optional),
   ADMIN_CODE (optional), LOG_FORMAT (optional). Do not hard-code any key.
3. Start the app and open /api/selftest. All checks must pass. Then open /api/cmms/status and confirm the provider.
4. Confirm the header shows the "RNNoise ON" button and the "Factory noise" button, and that the microphone
   AudioContext runs at 48 kHz (required by RNNoise).
5. Report back: the results of steps 1-4 and anything that did not match AI_STUDIO_HANDOFF.md section 3.
```

## 2. Setup in AI Studio
1. **Build → Import from GitHub** → pick this repo. If private repos aren't offered, make the repo public, or download the ZIP and upload it.
2. **Secrets panel:** `GEMINI_API_KEY`. For the live CMMS also add `CMMS_PROVIDER=maintainx` and `MAINTAINX_API_KEY` (from Venket; never commit it). Leave `CMMS_PROVIDER` unset for the offline mock demo.
3. Paste the prompt from §1. Wait for its report.
4. Deploy to Cloud Run (AI Studio deploy or `deploy.sh`). After the first deploy, run the two `gcloud logging metrics create` commands in `docs/OBSERVABILITY.md`.

## 3. Acceptance benchmarks (all must be true before recording)
| # | Criterion | How to check | Target |
|---|---|---|---|
| A1 | Build health | `npm run lint && npm test && npm run build` | 0 errors, all tests pass (47) |
| A2 | Self-test | `/api/selftest` | 10/10 pass |
| A3 | RNNoise active | Header shows **RNNoise ON** (not N/A); console has no `[micChain]` warning | ON |
| A4 | Noise really reaches the model | Factory noise ON → mic level meter moves even when silent | yes |
| A5 | Sub-second reply under noise | `/api/metrics/export?format=md` → "Factory noise, RNNoise" row | p50 < 1000 ms, ≥ 5 turns |
| A6 | RNNoise helps | Same table: "Factory noise, RNNoise" vs "browser NS only": fewer misheard turns, equal or lower p50 | documented |
| A7 | Grounded answer | Ask about VMC-2 alarm 2001 → citation ACME-VMC-850 p.12/13 | cited |
| A8 | Refuses to guess | "Coolant-ku best brand enna?" → "manual la illa", supervisor offer | no guess |
| A9 | LOTO gate | Ask for fix steps before LOTO → blocked until E-stop, isolator, lock & tag | blocked |
| A10 | Live CMMS read | With `CMMS_PROVIDER=maintainx`: "fan motor stock?" → 2, bin B-14 | live |
| A11 | Live CMMS write | Read-back, "aama podunga" → WO appears in MaintainX within seconds, once | 1 WO |
| A12 | Barge-in | Interrupt the agent mid-sentence → it stops and listens | stops |
| A13 | Code-switching | Tanglish question → Tanglish answer; English CMMS record | yes |
| A14 | Logs in Google Cloud | Logs Explorer `jsonPayload.event="turn_latency"` shows entries | entries |
| A15 | Cost per call | Metrics export "Avg cost per call" | recorded for the deck |

## 4. Recording protocol (the evidence)
1. Reset numbers: Supervisor view → **Reset Metrics** (or `POST /api/admin/reset-demo` `{ "scope": "metrics" }`).
2. Ask the same 5 questions (VMC-2 alarm 2001, fan motor stock, LOTO, fix steps, raise WO) in each condition:
   a. quiet room; b. **Factory noise ON + RNNoise OFF**; c. **Factory noise ON + RNNoise ON**.
   For the final video, play a real shop-floor recording from a second device near the mic as well.
3. Immediately save `/api/metrics/export?format=md` and `/api/cmms/status` (in-app data resets on redeploy).
4. Screenshot the Cloud Monitoring p50/p95 chart grouped by `noise` (kept 30 days).
5. Show the new work order in MaintainX in the video.

## 5. What changed vs V1 (file map)
| Area | Files |
|---|---|
| Live CMMS (MaintainX) + mock + resilience | `server/cmms/{types,mock,maintainx,resilient,index}.ts`, `server/tools.ts`, `server/store.ts`, `scripts/cmms_*.ts`, `docs/CMMS.md` |
| RNNoise + factory noise into mic | `src/lib/micChain.ts`, `src/components/TechnicianCopilot.tsx`, `bench/rnnoise/` |
| Latency by noise condition | `server/liveSession.ts`, `server/metrics.ts` |
| Google Cloud Logging / Monitoring | `server/log.ts`, `ops/*.yaml`, `docs/OBSERVABILITY.md` |
| RAG ranking fix | `server/rag.ts` |
| Tests | `tests/cmms.test.ts`, `tests/metrics_noise.test.ts`, `tests/flow.test.ts` |

Firestore is intentionally not used: MaintainX is the system of record for parts and work orders.
