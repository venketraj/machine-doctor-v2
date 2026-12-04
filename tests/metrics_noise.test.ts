import { describe, expect, it } from "vitest";
import { metricsBus, noiseCondition } from "../server/metrics.ts";

describe("Latency by noise condition", () => {
  it("labels mic conditions", () => {
    expect(noiseCondition()).toBe("clean");
    expect(noiseCondition({ rnnoise: true, injectedNoise: false })).toBe("clean_rnnoise");
    expect(noiseCondition({ rnnoise: false, injectedNoise: true })).toBe("noise_browser_ns");
    expect(noiseCondition({ rnnoise: true, injectedNoise: true })).toBe("noise_rnnoise");
  });

  it("reports p50, model-only time and share under 1 s per condition", () => {
    metricsBus.resetMetrics();
    for (const ms of [600, 700, 800, 1200]) {
      metricsBus.recordTurnLatency("t1", ms, true, "client_vad", { rnnoise: true, injectedNoise: true, toolMs: 100 });
    }
    metricsBus.recordTurnLatency("t1", 1500, false, "client_vad", { rnnoise: false, injectedNoise: true });
    const rows = Object.fromEntries(metricsBus.getNoiseBreakdown().map((r) => [r.noise, r]));
    expect(rows.noise_rnnoise).toMatchObject({ turns: 4, p50Ms: 700, modelOnlyP50Ms: 600, underOneSecondPct: 75 });
    expect(rows.noise_browser_ns.turns).toBe(1);
    expect(metricsBus.getMarkdownReport()).toContain("Factory noise, RNNoise | 4 | 700 ms");
    metricsBus.resetMetrics();
  });
});
