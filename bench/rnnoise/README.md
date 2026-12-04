# RNNoise bench

Plays a spoken sentence through the app's real mic chain (`src/lib/micChain.ts`), with and
without the factory-noise injection and with RNNoise off and on, then measures speech level
vs. the noise floor in the pause after the sentence.

```bash
npx vite build --config bench/rnnoise/vite.config.mjs
npx vite preview --outDir dist-bench   # open the URL, wait ~30 s for RESULT
```

Result on 4 Dec 2026 (headless Chrome, synthetic shop-floor noise at level 0.12):

| | Speech level | Noise floor in pause | Speech-to-noise |
|---|---|---|---|
| RNNoise off | 0.100 | 0.0297 | 10.5 dB |
| RNNoise on | 0.094 | 0.00017 | 54.9 dB |

Speech is kept (level −6%) and the noise floor drops by ~45 dB. The bench noise is stationary
(hum + hiss), which RNNoise handles best; impacts and air blasts on a real floor will be suppressed
less. Record a real shop-floor clip for the demo video.
