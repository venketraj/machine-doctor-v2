# Live review: machine-doctor.ai.studio (5 Dec 2026)

Reviewed: developer repo `main` @ 619f54f, and the deployed app driven end to end over its own WebSocket (typed turns, real Gemini Live, real MaintainX).

## Repo
- All V5 parts are present and merged onto the V4 base (10 languages, Vitals, document upload) plus a new write-tool loop breaker (max 3 per turn).
- `npm run lint` clean · 50/50 tests · `/api/selftest` 11/11 · build OK (RNNoise WASM bundled) · no keys in the repo.

## Live app
| Check | Result |
|---|---|
| `/api/health` | ok, `gemini-3.8-live`, Gemini key present |
| `/api/selftest` | all pass |
| `/api/cmms/status` | provider **maintainx** |
| RNNoise assets | `rnnoise*.wasm` served as `application/wasm`, worklet served; header shows **RNNoise ON** + **Factory noise** |
| Gemini Live connect | ~0.5 s to `live_connected` |
| Alarm 2001 question (Tanglish) | cites **ACME-VMC-850 page 12**, then asks for LOTO first ✅ |
| "Fan motor stock?" | **live MaintainX**: SP-FAN-24V, stock 2, bin B-14 (6 ms, cached) ✅ |
| "Coolant best brand?" | "Idhu manual la illa. Naan guess panna maatten…" + escalation ✅ |
| Work order before LOTO | read-back only; LOTO checklist → confirmed ✅ |
| "Aama, podunga" | **WO-0046 synced to MaintainX #132525218** (547 ms), once ✅ |
| Cost | ₹0.64 per short call (7 turns) |

### Measured reply latency (typed turns, server-side, quiet)
| Turn type | Latency |
|---|---|
| No tool | **721 ms** ✅ |
| Part stock (CMMS) | 889 ms ✅ |
| Manual search (RAG) | 1,334 ms ❌ (RAG 431 ms incl. embedding call) |
| Work-order read-back / create | 1,101 / 1,283 ms ❌ |
| p50 all | 1,101 ms · "Under 1 s" 40% |

Tool turns need two model round trips (tool call → tool response → speech), so they sit above 1 s. Voice turns add audio upload; measure them with the mic protocol in AI_STUDIO_HANDOFF.md.

## Issues found → fixed on branch `review-fixes-dec5`
1. **LOTO bypass via "escalated:"** — before LOTO the model raised a normal work order as `escalated: …` to skip the LOTO gate. Now an `escalated:` work order skips LOTO only right after a real manual miss (`no_match`). Test added.
2. **Latency samples lost on interruption** — 2 of 7 turns had no latency recorded because Gemini's `interrupted` event cleared the new turn's start time. Now kept when the turn started in the last 5 s.
3. **RAG latency** — queries with a known alarm code skip the ~300–400 ms embedding round trip (alarm boost already pins pages 12/13); other query embeddings are cached. Expected manual-search turn ≈ 0.9–1.0 s.
4. **Tests polluted the live dashboard** — running `npm test` inside the AI Studio container wrote WO-0043…0045 (mock) into the app's `data/runtime`. Tests now write to a temp dir (`vitest.config.ts`, `MD_RUNTIME_DIR`).

After these fixes: 51/51 tests, self-test 11/11, build OK.

## Before recording
- Pull `review-fixes-dec5`, redeploy, then Supervisor → **Reset WOs** and **Reset Metrics**.
- Remove old `[TEST]` work orders in MaintainX.
- Run the 3-condition mic protocol; target "Factory noise, RNNoise" p50 < 1 s for no-tool turns and ≈1 s for tool turns. Say so honestly in the deck ("sub-second conversational replies; ~1 s when a tool is called").
