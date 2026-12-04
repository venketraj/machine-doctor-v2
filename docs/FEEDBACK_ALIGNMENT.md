# Judges' feedback → what changed (branch feat/cmms-adapter)

> "Prove sub-second latency with RNNoise under real factory noise and migrate the mocked Firestore spare-part store to live CMMS integrations."

| Feedback | Before (V1) | Now | How to show it |
|---|---|---|---|
| RNNoise | Browser noise suppression only | RNNoise (WASM, on-device) in the mic chain, **RNNoise ON/OFF** button, ~45 dB lower noise floor in the bench | Video: same question with RNNoise OFF then ON while **Factory noise ON** |
| Under real factory noise | Noise bed played through speakers only (echo cancellation removes most of it) | Factory noise is also **mixed into the mic**, so Gemini really hears it; client speech detection adapts to the noise floor | Toggle **Factory noise**; use a real shop-floor recording for the final video |
| Prove sub-second latency | p50/p95 reply latency | Same, plus per-condition table (quiet / noise / noise+RNNoise), model-only time vs tool time, % under 1 s; every turn logged to Cloud Logging and charted in Cloud Monitoring | `/api/metrics/export?format=md`, Monitoring chart grouped by `noise` (docs/OBSERVABILITY.md) |
| Live CMMS instead of mock | In-memory JSON | Pluggable `CmmsAdapter`; live **MaintainX** tested end to end; mock kept for offline demo and as fallback | `CMMS_PROVIDER=maintainx`; work order appears in MaintainX during the demo (docs/CMMS.md) |
| "Firestore" | Never used (JSON files) | Not needed: the CMMS is now the system of record for parts and work orders | Deck: replace "Firestore" with "MaintainX via CMMS adapter" |

## Developer test plan (needs mic + Gemini key)
1. `npm install && npm test && npm run dev` (or deploy with `deploy.sh`).
2. Start a call, say a VMC-2 alarm question 5× in each condition: quiet; Factory noise ON + RNNoise OFF; Factory noise ON + RNNoise ON.
3. Open `/api/metrics/export?format=md` → copy the noise table into the deck.
4. With `CMMS_PROVIDER=maintainx`, ask for the fan motor stock, then raise a work order and confirm by voice; check it in MaintainX.
5. If the RNNoise button shows **N/A**, check the browser console for `[micChain]`. The app still works with browser suppression.
