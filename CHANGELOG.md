# Changelog

## V5.0 — Judges' feedback: live CMMS, RNNoise, latency proof, Cloud Logging
- Pluggable `CmmsAdapter` with live **MaintainX** integration (idempotent work orders, 2 s timeout, read fallback, write outbox) and the mock kept for offline demos.
- **RNNoise** (WASM, on-device) in the mic chain with ON/OFF switch; factory noise now mixed into the mic; adaptive client speech gate.
- Reply latency tagged by noise condition with tool vs model time; per-condition table in the metrics export.
- Structured JSON logs for Google Cloud Logging + log-based latency metrics (`ops/`).
- Fixed RAG ranking so alarm 2001 cites manual pages 12/13 first.
- See `AI_STUDIO_HANDOFF.md` and `docs/TEST_REPORT.md`.

## V4.0 — Safety Polish, 10-Language Copilot, Document Upload & Machine Vitals Theme
- **Part A — Safety & UX Fixes**:
  - Updated live safety monitor (`detectUnsafeOutputBeforeLoto`) to evaluate complete sentences only, exempt multilingual LOTO instruction/question sentences, require verb + object pairs for physical-step blocks, ignore `[SAFETY OVERRIDE]` turns, and enforce an 8 s intervention cooldown.
  - Scoped early-LOTO prompt once per machine and cleared pending flags on LOTO confirmation or machine switch.
  - Extracted machine + alarm entities after photo turns so Vision photos (`IM-1`, `VMC-3`, etc.) automatically switch active machine context and reset LOTO.
  - Tagged photo turn latencies with `latency_source: "photo"`, excluded them from voice p50/p95, and surfaced **Vision reply p50** separately in Mission Control.
  - Fixed mobile initial scroll position (`scrollRestoration = "manual"`, top-docked orb) and replaced emoji icons with `lucide-react` vector icons.
  - Added `POST /api/admin/reset-demo` (`workorders` -> resets counter to `WO-0043`; `metrics` -> clears session metrics) protected by `ADMIN_CODE` / non-production check, with Mission Control confirmation dialogs.
- **Part B — 8 Indian Languages + Code-Mixed Modes + Auto Detection**:
  - Created shared 10-mode language registry (`src/i18n/languages.ts`), multilingual safety/confirmation lexicons (`server/intents.ts`), and full UI string translations (`src/i18n/strings.ts`) with on-demand Google Fonts Noto Sans loading.
  - Added Unicode script auto-detection (`Auto` mode) emitting `"Detected: <Language>"`, `speechConfig.languageCode` BCP-47 wiring with fallback, concise system prompt + per-language context cards, English-translated manual queries/CMMS records, Supervisor session language column, and dynamic Judge View detected-languages checklist.
- **Part C — Document & Manual Upload**:
  - Added `POST /api/documents/analyze` using `TEXT_MODEL` (`gemini-4-hydrogen`) for PDF/TXT/MD uploads up to 15 MB, transcript document bubbles, and live `[DOCUMENT]` turn injection.
  - Added Knowledge Lab `"Add manual"` upload (`POST /api/manuals/upload`) with `[[PAGE n]]` extraction (max 30 pages), embedding indexing, and `data/runtime/uploaded_chunks.json` persistence.
- **Part D — "Machine Vitals" Theme**:
  - Added full-width **Heartbeat ECG Line** under the top bar (idle/listening/speaking speeds + 600 ms red flatline on safety intervention).
  - Added **Machine Vitals** card with `CRITICAL / SERIOUS / STABLE / RECOVERED` triage badge, mini ECG traces, and strict `"—"` fallback when telemetry is unknown.
  - Added printable **Diagnosis Report ("Rx")** modal with English CMMS record, optional technician-language notes column, print-to-PDF stylesheet, and Web Share / clipboard copy.

## V1.1 — Safety, Stage, Latency, Tests & Holo-Industrial HUD
- Split `isLotoDoneIntent` vs `isWriteConfirmIntent` and fixed `"E-stop"` false-negative `"stop"` match.
- Scoped LOTO confirmation per machine (`lotoMachineId`) with automatic LOTO reset and `DIAGNOSE` re-entry on machine switch.
- Added single-yes `verbal_readback` fallback, `AudioWorkletProcessor` audio pipeline, `data/runtime/*.json` persistence, and Holo-Industrial HUD.

## V1.0 — Initial Build
- Core Gemini Live (`gemini-3.8-live`) WebSocket bridge, RAG engine (`gemini-embedding-2`), 4 tools, seeded synthetic manuals, and initial Technician + Supervisor UI.
