# Machine Doctor

Hands-free multilingual voice, vision, and document maintenance copilot for factory technicians, powered by Gemini Live native speech-to-speech (`gemini-3.8-live`) and Gemini document analysis (`gemini-4-hydrogen`).

> **Synthetic Data Notice:** All machine records (`VMC-2`, `VMC-3`, `IM-1`), spare parts inventory, work orders, and seed maintenance manuals (`ACME-VMC-850`, `APEX-IM-150`, `PLANT-SAFETY-SOP`) in `data/` are synthetic prototype datasets.

## V5 (judges' feedback) — start here
Read **[AI_STUDIO_HANDOFF.md](AI_STUDIO_HANDOFF.md)** (single AI Studio prompt, setup, acceptance benchmarks, recording protocol) and **[docs/TEST_REPORT.md](docs/TEST_REPORT.md)**.
Live CMMS: [docs/CMMS.md](docs/CMMS.md) · RNNoise + latency + logging: [docs/FEEDBACK_ALIGNMENT.md](docs/FEEDBACK_ALIGNMENT.md), [docs/OBSERVABILITY.md](docs/OBSERVABILITY.md).

## Supported Languages (10 Modes + Auto)

Language availability follows Google's official Gemini Live API language support table (which lists Tamil, Hindi, Telugu, Bengali, Marathi, and English (India) across audio models, and Kannada, Malayalam, Odia, Gujarati, Punjabi, and Urdu on 3.x audio models). Assamese is not listed in the Gemini Live API table and is intentionally omitted.

| Code | Label | Script | Mode | Tier |
| --- | --- | --- | --- | --- |
| `ta` | தமிழ் | Tamil | native script | Core (demo-tested) |
| `ta-en` | Tanglish | Latin | code-mixed | Core |
| `en` | English | Latin | — | Core |
| `hi` | हिन्दी | Devanagari | native script | Core |
| `hi-en` | Hinglish | Latin | code-mixed | Core |
| `te` | తెలుగు | Telugu | native script | Supported |
| `bn` | বাংলা | Bengali | native script | Supported |
| `ml` | മലയാളം | Malayalam | native script | Beta |
| `kn` | ಕನ್ನಡ | Kannada | native script | Beta |
| `or` | ଓଡ଼ିଆ | Odia | native script | Beta |

- **Auto mode** (optional toggle in picker): detects user script automatically and mirrors the technician's language while emitting a `"Detected: <Language>"` chip.
- **Beta badge**: `ml`, `kn`, and `or` are marked `"Beta — verify before field use"` in the UI and have not been live-tested end to end by the team.
- **English CMMS records**: All work order `fault_summary` values, debrief records, Supervisor Mission Control views, and Diagnosis Report clinical sections remain in English regardless of session spoken language.

## Features Added in V4

- **Document Upload (`POST /api/documents/analyze`)**: Copilot Upload accepts PDF, TXT, and MD files (up to 15 MB) alongside photos. Server calls `TEXT_MODEL` (`gemini-4-hydrogen`) to extract machine IDs, alarm codes, readings, parts, and top page-cited lines, injects them into the Live session, and displays a document bubble (`FileText` icon + page count + `Analysed`).
- **Knowledge Lab Manual Upload (`POST /api/manuals/upload`)**: Extracts `[[PAGE n]]` chunks (up to 30 pages per file) using `gemini-4-hydrogen`, embeds with `gemini-embedding-2`, persists to `data/runtime/uploaded_chunks.json`, and makes uploaded manuals immediately searchable by voice with `"User-uploaded"` badges.
- **Machine Vitals Theme**: Full-width animated ECG Heartbeat line under the top bar (slow idle, fast speaking, 600 ms red flatline on safety intervention), **Machine Vitals** card (`CRITICAL / SERIOUS / STABLE / RECOVERED` triage badge + mini ECG traces; always displays `"—"` when telemetry is unknown), and printable **Diagnosis Report ("Rx")** modal with print-to-PDF and Web Share.
- **Demo Reset (`POST /api/admin/reset-demo`)**: Supervisor Mission Control includes confirmation-gated **Reset WOs (→ WO-0043)** and **Reset Metrics** controls protected by `x-admin-code` (`ADMIN_CODE`, or allowed in non-production when unset).

## Architecture

```
Browser (React + AudioWorklet 16kHz PCM16 + 24kHz Player + Camera/HMI + Vitals HUD)
   │  WebSocket (/ws/session) & REST (/api/documents/analyze, /api/manuals/upload)
   ▼
Express + ws Server (server.ts)
   ├── LiveBridgeSession (server/liveSession.ts) ──► Gemini Live (gemini-3.8-live, v1beta / Vertex)
   ├── Document Analyzer (server/documents.ts)   ──► Gemini Text/PDF (gemini-4-hydrogen)
   ├── SessionGuard (server/guard.ts + intents)  ──► LOTO Gate + 8-Language Read-Back Guard
   ├── RAG Engine (server/rag.ts)                ──► Page-chunked & uploaded manuals (gemini-embedding-2)
   ├── Store (server/store.ts)                   ──► Seed JSON + data/runtime/*.json persistence
   └── MetricsBus (server/metrics.ts)            ──► SSE (/api/dashboard/stream) & Export
```

## Stack & Models

- **Runtime**: Node.js 22, TypeScript, Express, `ws`, React 19, Vite, Tailwind CSS v4, `motion`, `lucide-react`
- **Live Voice & Vision**: `gemini-3.8-live` via `@google/genai` (`v1beta` Gemini API key by default, or Vertex AI when `USE_VERTEX=true`)
- **Document & PDF Analysis / Manual Extraction (`TEXT_MODEL`)**: `gemini-4-hydrogen`
- **Embeddings (`EMBED_MODEL`)**: `gemini-embedding-2` cached in `.cache/embeddings.json`
- **Persistence**: In-memory store persisted to `data/runtime/*.json` (Firestore is not used; parts and work orders live in the CMMS via `server/cmms`)

## Run Locally

```bash
npm install
cp .env.example .env   # set GEMINI_API_KEY
npm run dev
```

Open `http://localhost:3000`.

## Test & Verify

```bash
npm test          # Vitest suite (guard, documents, rag, store)
npm run lint      # TypeScript check
npm run build     # Production Vite bundle
```

Health & runtime verification endpoints:
- `GET /api/health`
- `GET /api/selftest`
- `GET /api/manuals/list`
- `GET /api/metrics/export` (`?format=md` for Markdown report)

## Optional environment variables (Cloud Run & Local)

Only `GEMINI_API_KEY`, `APP_URL`, and `LIVE_MODEL` are listed in `.env.example`. All other settings fall back to safe defaults in `server/config.ts` when unset or empty:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LIVE_MODEL` | `gemini-3.8-live` | Gemini Live native audio & vision model |
| `TEXT_MODEL` | `gemini-4-hydrogen` | Non-live Gemini model for PDF/document analysis & manual page extraction |
| `EMBED_MODEL` | `gemini-embedding-2` | Embedding model for manual & debrief search |
| `VOICE_NAME` | `Zephyr` | Prebuilt Gemini Live voice |
| `USD_INR` | `88` | Conversion rate for Supervisor ₹ cost metrics |
| `PORT` | `3000` | HTTP & WebSocket server listening port |
| `DEMO_ACCESS_CODE` | `""` (disabled) | Optional shared pass-code (`?code=`) for `/ws/session` |
| `ADMIN_CODE` | `""` (dev-only fallback) | Header secret (`x-admin-code`) protecting `POST /api/admin/reset-demo` |
| `USE_VERTEX` | `false` | Set `true` to route `@google/genai` through Vertex AI |
| `GCP_PROJECT` | `""` | Google Cloud project ID when `USE_VERTEX=true` |
| `GCP_LOCATION` | `us-central1` | Vertex AI & Cloud Run region |
| `RATE_LIMIT_PER_MIN` | `12` | Max new WS sessions per IP per minute |
| `MAX_CONCURRENT_PER_IP` | `6` | Max concurrent WS sessions per IP |

## Deploy to Cloud Run

1. One-time Secret Manager setup & IAM grant for the Cloud Run runtime service account:

```bash
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create gemini-api-key --data-file=-
PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT" --format='value(projectNumber)')"
gcloud secrets add-iam-policy-binding gemini-api-key \
  --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

2. Deploy with session affinity and `--min-instances 1` (`data/runtime/*.json` lives only for the lifetime of the container instance, so `--min-instances 1` preserves runtime work orders, uploaded manuals, debriefs, and metrics throughout a live demo):

```bash
chmod +x deploy.sh
./deploy.sh
```

## Known Limitations

- Requires HTTPS or `localhost` for browser microphone/camera access (falls back to **Text-only mode** and **HMI Simulator** when mic/camera are unavailable).
- Native speech transcription accuracy for regional and Beta languages (`ml`, `kn`, `or`) depends on ambient floor noise and speaker clarity.
- Pricing rates in `server/config.ts` use draft estimates (`USD_INR=88`) until verified against final Vertex/Gemini Live billing.

## Measured Metrics

See [`docs/METRICS.md`](docs/METRICS.md) (generated from `/api/metrics/export?format=md`).

## Handback (from `07_ACCEPTANCE_CHECKLIST.md`)

- **Working model IDs and backend/region:** `gemini-3.8-live` (Live audio/vision), `gemini-4-hydrogen` (`TEXT_MODEL`), `gemini-embedding-2` (`EMBED_MODEL`); `v1beta` Gemini API key (optional `USE_VERTEX=true` for Vertex `us-central1`)
- **Voice used:** `Zephyr`
- **Retrieval option shipped:** Option A (in-memory cosine + lexical boost over `data/knowledge/*.md` + `data/runtime/uploaded_chunks.json` with `gemini-embedding-2` cache)
- **Measured:** p50 `TO MEASURE` ms, p95 `TO MEASURE` ms, avg cost Rs `TO MEASURE` per call, over `TO MEASURE` calls
- **Not finished / known bugs:** Firestore replaced with `data/runtime/*.json` persistence; Beta languages (`ml`, `kn`, `or`) not field-tested; see `NOTES_FOR_REVIEWER.md`
- **Deviations from this kit:** See `NOTES_FOR_REVIEWER.md`
