# Observability on Google Cloud (no extra services)

Machine Doctor uses what Cloud Run already provides. Nothing new to host or pay for beyond normal Cloud Logging usage.

1. **Cloud Logging.** `server/log.ts` writes one JSON object per line. On Cloud Run, Cloud Logging parses it automatically:
   `severity` becomes the log level, `message` the summary, and every other field is queryable as `jsonPayload.<field>`.
   Each line carries `sessionId` as a log label, so one call's whole story can be filtered in Logs Explorer.
2. **Log-based metrics → Cloud Monitoring.** Two distribution metrics turn those log lines into latency charts (p50/p95/p99), with no code.
3. **Log Analytics (optional).** SQL over the same logs for the deck tables.

Locally, logs print as readable text. Set `LOG_FORMAT=json` to see what Cloud Run receives.

## Events
| `event` | When | Key fields |
|---|---|---|
| `server_started` | boot | `backend`, `liveModel`, `cmmsProvider` |
| `turn_latency` | first audio of each reply | `replyLatencyMs`, `toolMs`, `modelMs`, `noise`, `hadToolCall`, `language`, `underOneSecond` |
| `audio_conditions` | RNNoise / factory-noise switch | `rnnoise`, `injectedNoise` |
| `cmms_call` | every CMMS call | `op`, `provider`, `latencyMs`, `outcome` (ok / fallback / queued / error) |
| `cmms_outbox_synced` | queued work order reached the CMMS | `key`, `cmmsId` |
| `gemini_live_*`, `tool_response_failed` | errors | `sessionId`, message |

`noise` is one of `clean`, `clean_rnnoise`, `noise_browser_ns`, `noise_rnnoise`.

## One-time setup (after deploying to Cloud Run)
```bash
gcloud logging metrics create machine_doctor_turn_latency --config-from-file=ops/turn-latency-metric.yaml
gcloud logging metrics create machine_doctor_cmms_latency --config-from-file=ops/cmms-latency-metric.yaml
```
Then in **Monitoring > Metrics Explorer**, pick `logging/user/machine_doctor_turn_latency`, aggregate by 50th/95th percentile, group by `noise`. Save it to a dashboard. That chart is the "sub-second under factory noise" proof for the video and deck.

Logs Explorer queries:
```
jsonPayload.event="turn_latency" AND jsonPayload.noise="noise_rnnoise"
jsonPayload.event="cmms_call" AND jsonPayload.outcome!="ok"
severity>=ERROR
```

Log Analytics (upgrade the `_Default` bucket once, then **Log Analytics**):
```sql
SELECT JSON_VALUE(json_payload.noise) AS noise,
       COUNT(*) AS turns,
       APPROX_QUANTILES(CAST(JSON_VALUE(json_payload.replyLatencyMs) AS INT64), 100)[OFFSET(50)] AS p50_ms,
       APPROX_QUANTILES(CAST(JSON_VALUE(json_payload.replyLatencyMs) AS INT64), 100)[OFFSET(95)] AS p95_ms
FROM `PROJECT_ID.global._Default._AllLogs`
WHERE JSON_VALUE(json_payload.event) = 'turn_latency'
GROUP BY noise
```

## In the app
- `GET /api/metrics/export?format=md`: Markdown report, now with a **Reply Latency by Noise Condition** table (p50, p95, model-only p50, % under 1 s).
- `GET /api/cmms/status`: CMMS latency per operation, fallbacks, queued work orders.

## What "latency" means here
Measured on the server from end of the technician's speech (client VAD signal) to the first audio chunk back from Gemini Live.
It excludes the browser↔Cloud Run hop (tens of ms in-region). `modelMs` = `replyLatencyMs − toolMs`, i.e. Gemini's own share.
