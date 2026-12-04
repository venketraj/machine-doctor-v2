# Machine Doctor V5 — Full Test Report (4 Dec 2026)

Scope: everything that can be tested without a microphone and a Gemini API key. The live voice round trip
(Gemini Live audio, barge-in, Tamil/Tanglish speech) must be tested by the developer in AI Studio. See
`AI_STUDIO_HANDOFF.md` §4.

## Summary
| Area | Result |
|---|---|
| TypeScript (`npm run lint`) | ✅ 0 errors |
| Unit + integration tests (`npm test`) | ✅ 47 / 47 (7 files) |
| Production build (`npm run build`) | ✅ (RNNoise WASM + worklet bundled) |
| Server smoke (`NODE_ENV=production`) | ✅ `/`, `/api/health`, `/api/selftest` 10/10, `/api/cmms/status`, `/api/manuals/*`, `/api/metrics/export` |
| Live MaintainX (trial account) | ✅ 21 / 21 |
| RNNoise bench (headless Chrome) | ✅ noise floor −45 dB, speech level kept |
| Cloud Logging format | ✅ JSON lines with `severity`, `message`, `event` on Cloud Run / `LOG_FORMAT=json` |
| Gemini Live voice round trip | ⏳ needs mic + key (developer) |

## Bug fixed during this check
**RAG ranking (V1):** for "spindle overload alarm 2001" the manual's page 1 overview tied with pages 12/13 at the
0.99 display cap, and page 1 was cited first. That was the one failing V1 test. Ranking now uses the unclamped score, and
alarm-matched manual pages rank above technician notes. Pages 12 and 13 are now cited first, with the debrief note third.

## Unit + integration tests (47)
| File | Tests | Covers |
|---|---|---|
| `tests/guard.test.ts` | LOTO intents, write-confirm matrix (Tamil/Tanglish/English), stage gate, safety monitor |
| `tests/rag.test.ts` | Alarm 2001 → pages 12/13; off-manual → `no_match`; IM-1 3010; new debrief searchable |
| `tests/store.test.ts`, `tests/documents.test.ts` | WO numbering, parts lookup, document parsing |
| `tests/cmms.test.ts` (18) | Same contract suite on **mock** and **MaintainX** (in-memory fake with real JSON shapes): part search, machine filter, out-of-stock + alternative, asset lookup, idempotent create, open WOs, notes; MaintainX priority/asset/LOTO mapping; bad key; 2 s timeout; read fallback; queued write synced once; refused write not queued; latency stats |
| `tests/metrics_noise.test.ts` (2) | Noise-condition labels; per-condition p50 / model-only p50 / % under 1 s; Markdown table |
| `tests/flow.test.ts` (6) | Full demo call without Gemini: grounded citation p.12/13 → refuses to guess → part stock via CMMS → WO blocked before LOTO → read-back, then exactly one WO on "aama, podunga" → unconfirmed WO refused |

## Live MaintainX (21/21, called from India, trial account)
| Check | Result |
|---|---|
| Catalog warm-up (assets + parts) | 682 ms |
| Asset VMC-3 | ✅ |
| "fan motor"/VMC-2 → SP-FAN-24V, 2, B-14 · "trip relay"/VMC-3 → SP-OLR-18A, 3, C-07 · "oil filter"/IM-1 → SP-HYD-FLT, 5, D-05 · "relief valve"/IM-1 → SP-HYD-PRV · "p5 bearing" → SP-BRG-7014-P5 | ✅ 0 ms each (cached) |
| Machine filter (no IM-1 parts on VMC-2) | ✅ |
| Stale cache answers instantly, refreshes in background | ✅ 1 ms |
| SP-BRG-7014 stock 0 + P5 alternative (fresh read) | ✅ 266–969 ms |
| Unknown part → null | ✅ |
| Create WO, `emergency_stop` → HIGH, asset VMC-3, "EMERGENCY STOP" in title | ✅ 679–916 ms |
| Retry same key → same ID (MaintainX 409), no duplicate | ✅ |
| Open WOs for VMC-3 | ✅ 524 ms |
| Debrief note as comment · note on missing WO → `not_found` | ✅ |
| Timeout read → local snapshot (`source: fallback`) | ✅ |
| Timeout write → queued → synced once when back | ✅ |
| Wrong key → `auth` error, not queued | ✅ |

Voice-turn impact: part lookups add ~0 ms once warm (catalog cached, refreshed in the background);
a work-order write adds ~0.7–0.9 s, and it only happens after the spoken "yes".

## RNNoise bench (`bench/rnnoise`)
Spoken sentence + synthetic shop-floor noise (118 Hz hum + 900 Hz hiss, level 0.12) through the app's real mic chain.

| | Speech level | Noise floor | Speech-to-noise |
|---|---|---|---|
| RNNoise off | 0.100 | 0.0297 | 10.5 dB |
| RNNoise on | 0.094 | 0.00017 | 54.9 dB |

Limit: stationary noise is RNNoise's best case. Impacts and air blasts will be reduced less. Use a real shop-floor recording for the video.

## Not tested here (needs the developer)
1. Gemini Live audio round trip, barge-in, Tamil/Tanglish speech recognition: needs a mic + `GEMINI_API_KEY`.
2. Latency under noise with real speech: run the 3-condition protocol in `AI_STUDIO_HANDOFF.md`.
3. RNNoise on the target tablet/phone browser (Chrome on Android recommended). The button shows `N/A` if WASM can't load.
4. Cloud Monitoring chart: needs the deployed Cloud Run service (`docs/OBSERVABILITY.md`).
