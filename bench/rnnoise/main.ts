import { buildMicChain, FACTORY_NOISE_LEVEL } from "../../src/lib/micChain";
const CAP = `class C extends AudioWorkletProcessor{process(i){const c=i[0]&&i[0][0];if(c)this.port.postMessage(c.slice(0));return true}};registerProcessor('cap',C)`;
async function render(speechBuf: ArrayBuffer, noise: boolean, rnnoise: boolean, seconds: number) {
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.resume();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([CAP], { type: "text/javascript" })));
  const speech = await ctx.decodeAudioData(speechBuf.slice(0));
  const b = ctx.createBufferSource(); b.buffer = speech;
  const chain = await buildMicChain(ctx, b, { rnnoise, injectNoise: noise });
  const cap = new AudioWorkletNode(ctx, "cap");
  const chunks: Float32Array[] = [];
  cap.port.onmessage = (e) => chunks.push(e.data);
  const mute = ctx.createGain(); mute.gain.value = 0;
  chain.output.connect(cap).connect(mute).connect(ctx.destination);
  await new Promise((r) => setTimeout(r, 500)); // let the RNNoise worklet finish loading its WASM
  chunks.length = 0;
  b.start();
  await new Promise((r) => setTimeout(r, seconds * 1000));
  chain.dispose(); await ctx.close();
  const d = new Float32Array(chunks.reduce((n, c) => n + c.length, 0)); let o = 0; for (const c of chunks) { d.set(c, o); o += c.length; }
  return { ready: chain.rnnoiseReady, d, speechEnd: Math.floor(speech.duration * 48000) };
}
const rms = (d: Float32Array, a: number, b: number) => { let s = 0; b = Math.min(b, d.length); for (let i = a; i < b; i++) s += d[i] * d[i]; return Math.sqrt(s / Math.max(1, b - a)); };
(async () => {
  try {
    const raw = await (await fetch("./speech.wav")).arrayBuffer();
    const out: Record<string, unknown> = { level: FACTORY_NOISE_LEVEL };
    for (const rn of [false, true]) {
      const clean = await render(raw, false, rn, 7.5);
      const noisy = await render(raw, true, rn, 7.5);
      const e = noisy.speechEnd;
      const sp = rms(noisy.d, 4800, e), floor = rms(noisy.d, e + 9600, noisy.d.length - 4800);
      out[rn ? "rnnoise" : "noRnnoise"] = {
        ready: clean.ready, captured: noisy.d.length,
        speechRmsClean: +rms(clean.d, 4800, e).toFixed(4),
        speechPlusNoiseRms: +sp.toFixed(4),
        noiseFloorInPause: +floor.toFixed(5),
        speechToFloorDb: +(20 * Math.log10(sp / Math.max(1e-6, floor))).toFixed(1),
      };
    }
    document.getElementById("out")!.textContent = "RESULT " + JSON.stringify(out);
  } catch (e) { document.getElementById("out")!.textContent = "ERROR " + (e as Error).stack; }
})();
