// Microphone pre-processing chain, run in the browser before audio goes to Gemini Live:
//
//   mic ──┬──────────────────────────────┐
//         │                              ▼
//   factory noise (test mode) ──▶ [mix] ─┬─▶ dry ─────────┐
//                                        └─▶ RNNoise ─▶ wet ┴─▶ output ─▶ 16 kHz PCM worklet
//
// - RNNoise (xiph/rnnoise compiled to WebAssembly, MIT, via @sapphi-red/web-noise-suppressor)
//   removes stationary machine noise. It runs on-device, needs no key and adds ~10 ms (one 480-sample frame at 48 kHz).
// - "Factory noise test" mixes a synthetic shop-floor noise bed INTO the mic signal at a fixed level,
//   so the noise is reproducible and the model really hears it (speaker playback alone gets removed by echo cancellation).
// - RNNoise on/off switches with a short cross-fade, so A/B runs need no reconnect.
// If the WASM cannot load, the chain falls back to the dry path and reports rnnoiseReady=false.

import { loadRnnoise, RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";
import rnnoiseWorkletPath from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmPath from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmPath from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";

/** RNNoise processes 48 kHz audio only: create the input AudioContext with this rate. */
export const MIC_SAMPLE_RATE = 48000;

/** Gain of the injected noise relative to full scale. 0.12 is roughly a loud CNC bay against normal speech at 30 cm. */
export const FACTORY_NOISE_LEVEL = 0.12;

export interface MicChain {
  output: AudioNode;
  rnnoiseReady: boolean;
  rnnoiseError?: string;
  setRnnoise(on: boolean): void;
  setInjectedNoise(on: boolean): void;
  dispose(): void;
}

let wasmCache: Promise<ArrayBuffer> | null = null;

function buildFactoryNoise(ctx: AudioContext): { out: GainNode; stop: () => void } {
  const out = ctx.createGain();
  out.gain.value = 0;

  // 118 Hz spindle/transformer hum
  const hum = ctx.createOscillator();
  hum.type = "sawtooth";
  hum.frequency.value = 118;
  const humLp = ctx.createBiquadFilter();
  humLp.type = "lowpass";
  humLp.frequency.value = 260;
  const humGain = ctx.createGain();
  humGain.gain.value = 0.35;
  hum.connect(humLp).connect(humGain).connect(out);

  // Pink-ish pneumatic hiss, band-passed around 900 Hz (overlaps speech on purpose)
  const len = ctx.sampleRate * 2;
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.25;
  }
  const hiss = ctx.createBufferSource();
  hiss.buffer = buf;
  hiss.loop = true;
  const band = ctx.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = 900;
  band.Q.value = 0.7;
  hiss.connect(band).connect(out);

  hum.start();
  hiss.start();
  return {
    out,
    stop: () => {
      try {
        hum.stop();
        hiss.stop();
      } catch {
        /* already stopped */
      }
    },
  };
}

export async function buildMicChain(
  ctx: AudioContext,
  source: AudioNode,
  opts: { rnnoise: boolean; injectNoise: boolean }
): Promise<MicChain> {
  const mix = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const output = ctx.createGain();
  source.connect(mix);

  const noise = buildFactoryNoise(ctx);
  noise.out.connect(mix);
  noise.out.gain.value = opts.injectNoise ? FACTORY_NOISE_LEVEL : 0;

  mix.connect(dry).connect(output);

  let rnnoise: RnnoiseWorkletNode | null = null;
  let rnnoiseError: string | undefined;
  try {
    if (ctx.sampleRate !== MIC_SAMPLE_RATE) {
      throw new Error(`RNNoise needs a ${MIC_SAMPLE_RATE} Hz AudioContext (got ${ctx.sampleRate})`);
    }
    wasmCache ??= loadRnnoise({ url: rnnoiseWasmPath, simdUrl: rnnoiseSimdWasmPath });
    const wasmBinary = await wasmCache;
    await ctx.audioWorklet.addModule(rnnoiseWorkletPath);
    rnnoise = new RnnoiseWorkletNode(ctx, { wasmBinary, maxChannels: 1 });
    mix.connect(rnnoise).connect(wet).connect(output);
  } catch (err) {
    wasmCache = null;
    rnnoiseError = err instanceof Error ? err.message : String(err);
    console.warn("[micChain] RNNoise unavailable, using browser noise suppression only:", rnnoiseError);
  }

  const fade = (node: GainNode, v: number) => node.gain.setTargetAtTime(v, ctx.currentTime, 0.015);
  const applyRnnoise = (on: boolean) => {
    const useWet = on && Boolean(rnnoise);
    fade(wet, useWet ? 1 : 0);
    fade(dry, useWet ? 0 : 1);
  };
  dry.gain.value = opts.rnnoise && rnnoise ? 0 : 1;
  wet.gain.value = opts.rnnoise && rnnoise ? 1 : 0;

  return {
    output,
    rnnoiseReady: Boolean(rnnoise),
    rnnoiseError,
    setRnnoise: applyRnnoise,
    setInjectedNoise: (on) => fade(noise.out, on ? FACTORY_NOISE_LEVEL : 0),
    dispose: () => {
      noise.stop();
      try {
        rnnoise?.destroy();
      } catch {
        /* ignore */
      }
      for (const n of [mix, dry, wet, output, noise.out]) {
        try {
          n.disconnect();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/**
 * Adaptive speech gate for the client "speech_end" signal. A fixed RMS threshold never
 * sees silence once factory noise is present; this tracks the noise floor instead.
 */
export class AdaptiveSpeechGate {
  private floor = 0.004;
  isSpeech(rms: number): boolean {
    // Floor follows quiet frames quickly and loud frames very slowly.
    this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.995 + rms * 0.005;
    return rms > Math.max(0.015, this.floor * 2.5);
  }
}
