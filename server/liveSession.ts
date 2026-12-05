import { FunctionResponseScheduling, LiveServerMessage, Modality, Session } from "@google/genai";
import { errMessage, log } from "./log.ts";
import { WebSocket } from "ws";
import {
  detectUnicodeLanguage,
  getLanguageMeta,
  LanguageCode,
  LanguagePreference,
  normalizeLanguagePreference,
} from "../src/i18n/languages.ts";
import { CONFIG, getLiveGenAI } from "./config.ts";
import {
  detectUnsafeOutputBeforeLoto,
  LotoChecklist,
  MAX_WRITE_TOOL_CALLS_PER_TURN,
  SessionGuard,
} from "./guard.ts";
import { LatencySource, metricsBus } from "./metrics.ts";
import { getLanguageCard, getStageCard, SessionStage, SYSTEM_PROMPT } from "./prompts.ts";
import { store } from "./store.ts";
import { executeToolCall, TOOL_DECLARATIONS } from "./tools.ts";

interface ClientMessage {
  type:
    | "audio"
    | "speech_end"
    | "frame"
    | "photo"
    | "text"
    | "loto_toggle"
    | "stage_request"
    | "set_language"
    | "document_context"
    | "audio_conditions";
  data?: string;
  mimeType?: string;
  note?: string;
  text?: string;
  key?: keyof LotoChecklist;
  value?: boolean;
  stage?: SessionStage;
  lang?: string;
  summary?: string;
  fileName?: string;
  machineId?: string;
  alarmCodes?: string[];
  rnnoise?: boolean;
  injectedNoise?: boolean;
}

export class LiveBridgeSession {
  public readonly sessionId: string;
  private clientWs: WebSocket;
  private guard = new SessionGuard();
  private stage: SessionStage = "DIAGNOSE";
  private escalatedOverlay = false;
  private machineId?: string;
  private alarmCode?: string;
  private language: LanguagePreference;
  private lastDetectedAutoLang: LanguageCode | null = null;
  private hasTriedLangFallback = false;
  private receivedFirstServerMessage = false;
  private session: Session | null = null;
  private resumptionHandle?: string;
  private isClosing = false;
  private isReconnecting = false;

  // Latency & safety monitor tracking
  private lastUserSpeechEndAt: number | null = null;
  private speechEndSource: LatencySource | null = null;
  private firstAudioEmittedForTurn = false;
  private hadToolCallThisTurn = false;
  /** Time spent inside our own tool code (RAG, CMMS) during the current turn. */
  private toolMsThisTurn = 0;
  /** Mic condition reported by the browser: RNNoise active? factory noise injected? */
  private audioConditions: { rnnoise: boolean; injectedNoise: boolean } = { rnnoise: false, injectedNoise: false };
  private safetyTriggeredThisTurn = false;
  private lastSafetyInterventionAt = 0;
  private isSafetyOverrideTurn = false;
  private pendingPhotoTurn = false;
  private pendingPhotoEventStartAt: number | null = null;
  private inputTranscriptBuffer = "";
  private outputTranscriptBuffer = "";
  private maxDurationTimer: NodeJS.Timeout | null = null;
  private warningTimer: NodeJS.Timeout | null = null;

  constructor(clientWs: WebSocket, language = "ta-en") {
    this.sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.clientWs = clientWs;
    this.language = normalizeLanguagePreference(language);
  }

  private sendToClient(payload: Record<string, unknown>) {
    if (this.clientWs.readyState === WebSocket.OPEN) {
      this.clientWs.send(JSON.stringify(payload));
    }
  }

  private buildLiveConfig(handle?: string, includeSpeechLang = true) {
    const speechConfig: {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
      languageCode?: string;
    } = {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: CONFIG.voiceName,
        },
      },
    };
    if (includeSpeechLang && this.language !== "auto") {
      speechConfig.languageCode = getLanguageMeta(this.language).bcp47;
    }

    return {
      responseModalities: [Modality.AUDIO],
      speechConfig,
      systemInstruction: SYSTEM_PROMPT,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      contextWindowCompression: {
        slidingWindow: {},
      },
      sessionResumption: handle ? { handle } : {},
    };
  }

  async start() {
    metricsBus.startSession(this.sessionId, this.language);
    this.attachClientHandlers();
    this.sendToClient({
      type: "session_ready",
      sessionId: this.sessionId,
      model: CONFIG.liveModel,
      language: this.language,
      stage: this.stage,
      lotoChecklist: this.guard.lotoChecklist,
      lotoConfirmed: this.guard.lotoConfirmed,
    });

    this.warningTimer = setTimeout(() => {
      this.sendToClient({
        type: "warning",
        message: "Session approaching 10-minute limit (1 minute remaining).",
      });
    }, (CONFIG.maxSessionSeconds - 60) * 1000);

    this.maxDurationTimer = setTimeout(() => {
      this.sendToClient({
        type: "error",
        message: "Maximum 10-minute session duration reached. Tap Start to begin a new session.",
      });
      this.close(1000, "Max session duration reached");
    }, CONFIG.maxSessionSeconds * 1000);

    await this.connectGeminiLive(true);
  }

  private async connectGeminiLive(includeSpeechLang = true) {
    try {
      const ai = getLiveGenAI();
      const useLangCode = includeSpeechLang && this.language !== "auto" && !this.hasTriedLangFallback;
      const connectPromise = ai.live.connect({
        model: CONFIG.liveModel,
        config: this.buildLiveConfig(this.resumptionHandle, useLangCode),
        callbacks: {
          onopen: () => {
            // Session object is assigned once connect() resolves
          },
          onmessage: (msg: LiveServerMessage) => {
            this.receivedFirstServerMessage = true;
            void this.handleGeminiMessage(msg);
          },
          onerror: (err: unknown) => {
            if (this.isClosing) return;
            const errMsg = err instanceof Error ? err.message : "Gemini Live connection error";
            if (useLangCode && !this.hasTriedLangFallback && !this.receivedFirstServerMessage) {
              log.warn("gemini_live_language_fallback", `speechConfig.languageCode rejected (${errMsg}); retrying without languageCode.`, { sessionId: this.sessionId });
              return;
            }
            log.error("gemini_live_error", errMsg, { sessionId: this.sessionId });
            this.sendToClient({ type: "error", message: errMsg });
          },
          onclose: () => {
            if (this.isClosing || this.isReconnecting) return;
            if (useLangCode && !this.hasTriedLangFallback && !this.receivedFirstServerMessage) {
              this.hasTriedLangFallback = true;
              log.warn("gemini_live_language_fallback", `Closed before setup with languageCode; retrying without languageCode.`, { sessionId: this.sessionId });
              void this.connectGeminiLive(false);
              return;
            }
            this.sendToClient({ type: "live_disconnected" });
          },
        },
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Gemini Live connection timed out after 10s.")), 10000);
      });

      this.session = await Promise.race([connectPromise, timeoutPromise]);

      if (!this.isClosing) {
        this.injectLanguageCard(this.language);
        this.injectStageCard(this.stage);
        this.sendToClient({ type: "live_connected", stage: this.stage, language: this.language });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Failed to connect to Gemini Live";
      if (includeSpeechLang && this.language !== "auto" && !this.hasTriedLangFallback) {
        this.hasTriedLangFallback = true;
        log.warn("gemini_live_language_fallback", `Connect with languageCode failed (${errMsg}); falling back to unset languageCode.`, { sessionId: this.sessionId });
        await this.connectGeminiLive(false);
        return;
      }
      log.error("gemini_live_connect_failed", errMsg, { sessionId: this.sessionId, model: CONFIG.liveModel });
      this.sendToClient({ type: "error", message: errMsg });
      this.close(1011, errMsg.slice(0, 120));
    }
  }

  private injectLanguageCard(pref: LanguagePreference) {
    if (!this.session || this.isClosing) return;
    const card = getLanguageCard(pref);
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text: card }] }],
        turnComplete: false,
      });
    } catch {
      // Ignore if closed
    }
  }

  private detectAutoLanguageIfNeeded(text: string) {
    if (this.language !== "auto") return;
    const detected = detectUnicodeLanguage(text);
    if (detected && detected !== this.lastDetectedAutoLang) {
      this.lastDetectedAutoLang = detected;
      this.injectLanguageCard(detected);
      const meta = getLanguageMeta(detected);
      metricsBus.updateSessionLanguage(this.sessionId, `auto:${meta.code}`);
      this.sendToClient({
        type: "language_detected",
        lang: detected,
        label: meta.englishName,
        nativeLabel: meta.nativeLabel,
      });
    }
  }

  private injectStageCard(stage: SessionStage, isOverlay = false) {
    if (!this.session || this.isClosing) return;
    if (!isOverlay) {
      this.stage = stage;
    }
    const card = getStageCard(stage, {
      machineId: this.machineId,
      alarmCode: this.alarmCode,
      lotoConfirmed: this.guard.lotoConfirmed,
    });
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text: card }] }],
        turnComplete: false,
      });
    } catch {
      // Ignore if session closed concurrently
    }
    metricsBus.updateSessionStage(
      this.sessionId,
      this.stage,
      this.guard.lotoConfirmed,
      this.guard.refusalCount
    );
    this.sendToClient({
      type: "stage",
      stage: this.stage,
      escalatedOverlay: this.escalatedOverlay,
      machineId: this.machineId,
      lotoChecklist: this.guard.lotoChecklist,
      lotoConfirmed: this.guard.lotoConfirmed,
    });
  }

  private injectLotoSyncCard() {
    if (!this.session || this.isClosing) return;
    const machine = this.machineId || "the machine";
    const text = this.guard.lotoConfirmed
      ? `[SERVER STATE] LOTO for ${machine}: CONFIRMED.`
      : `[SERVER STATE] LOTO for ${machine}: NOT CONFIRMED. Any earlier "LOTO confirmed" in this conversation is VOID. Give no physical step until the server says CONFIRMED.`;
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete: false,
      });
    } catch {
      // Ignore if session closed concurrently
    }
  }

  private handleMachineSwitchIfNeeded(newMachineRaw?: string) {
    if (!newMachineRaw) return;
    const newMachine = newMachineRaw.trim().toUpperCase().replace(/\s+/g, "-");
    if (!/^(VMC-2|VMC-3|IM-1)$/.test(newMachine)) return;

    const prevMachine = this.machineId;
    const prevLotoMachine = this.guard.lotoMachineId;
    const effectivePrev = prevMachine || "VMC-2";
    const changed =
      effectivePrev !== newMachine ||
      (this.guard.lotoConfirmed && prevLotoMachine !== null && prevLotoMachine !== newMachine);

    this.machineId = newMachine;

    if (changed) {
      this.guard.resetLoto();
      this.escalatedOverlay = false;
      this.sendToClient({
        type: "machine_changed",
        previousMachine: prevMachine || prevLotoMachine || "VMC-2",
        machineId: newMachine,
      });
      this.sendToClient({
        type: "loto_state",
        lotoChecklist: this.guard.lotoChecklist,
        lotoConfirmed: this.guard.lotoConfirmed,
        machineId: newMachine,
      });
      this.injectLotoSyncCard();
      this.injectStageCard("DIAGNOSE");
    }
  }

  private extractContextEntities(text: string) {
    const machineMatch = /\b(VMC[\s-]*2|VMC[\s-]*3|IM[\s-]*1)\b/i.exec(text);
    if (machineMatch) {
      const normalized = machineMatch[1].toUpperCase().replace(/\s+/g, "").replace(/^([A-Z]+)(\d+)$/, "$1-$2");
      this.handleMachineSwitchIfNeeded(normalized);
    }
    const alarmMatch = /\b(2001|2002|2003|2004|3010|3011)\b/.exec(text);
    if (alarmMatch) {
      this.alarmCode = alarmMatch[1];
    }
  }

  private processTranscriptForGuard(text: string) {
    this.detectAutoLanguageIfNeeded(text);
    this.extractContextEntities(text);
    const guardUpdate = this.guard.processUserUtterance(text, this.machineId);

    if (guardUpdate.checklistUpdated || guardUpdate.lotoJustConfirmed) {
      this.sendToClient({
        type: "loto_state",
        lotoChecklist: this.guard.lotoChecklist,
        lotoConfirmed: this.guard.lotoConfirmed,
        machineId: this.machineId,
      });
      metricsBus.updateSessionStage(
        this.sessionId,
        this.stage,
        this.guard.lotoConfirmed,
        this.guard.refusalCount
      );
    }

    if (guardUpdate.lotoJustConfirmed) {
      this.injectLotoSyncCard();
      if (this.stage === "DIAGNOSE") {
        this.escalatedOverlay = false;
        this.injectStageCard("FIX");
      }
    }

    if (
      this.stage === "FIX" &&
      /\b(work\s*order|wo|fixed|working\s*now)\b|fix\s*aagiduchu|sari\s*aagiduchu|order\s*podunga|order\s*pannunga|वर्क\s*ऑर्डर|వర్క్\s*ఆర్డర్|ওয়ার্ক\s*অর্ডার|വർക്ക്\s*ഓർഡർ|ವರ್ಕ್\s*ಆರ್ಡರ್|ୱର୍କ\s*ଅର୍ଡର୍/i.test(
        text
      )
    ) {
      this.escalatedOverlay = false;
      this.injectStageCard("CLOSEOUT");
    }

    if (guardUpdate.writeConfirmed) {
      this.sendToClient({
        type: "confirmation_state",
        confirmed: true,
        readback: this.guard.pendingWrite?.readback,
      });
    } else if (guardUpdate.writeCancelled) {
      this.sendToClient({
        type: "confirmation_state",
        confirmed: false,
        readback: this.guard.pendingWrite?.readback,
      });
    }
  }

  private async handleGeminiMessage(message: LiveServerMessage) {
    if (this.isClosing) return;

    const serverContent = message.serverContent;

    if (serverContent?.interrupted) {
      this.guard.resetTurnToolLoop();
      this.firstAudioEmittedForTurn = false;
      // The interruption is usually caused by the turn that just started (typed text or client VAD
      // speech_end): keep its start time, or that turn's latency is never recorded.
      const freshTurnStart =
        this.lastUserSpeechEndAt !== null &&
        (this.speechEndSource === "text" || this.speechEndSource === "client_vad") &&
        Date.now() - this.lastUserSpeechEndAt < 5000;
      if (!freshTurnStart) {
        this.lastUserSpeechEndAt = null;
        this.speechEndSource = null;
      }
      this.safetyTriggeredThisTurn = false;
      this.outputTranscriptBuffer = "";
      this.sendToClient({ type: "interrupted" });
    }

    if (serverContent?.inputTranscription?.text) {
      const chunk = serverContent.inputTranscription.text;
      this.inputTranscriptBuffer += chunk;
      // Preserve client_vad or text send timestamp if already set; only fall back to first transcription time
      if (!this.lastUserSpeechEndAt) {
        this.lastUserSpeechEndAt = Date.now();
        this.speechEndSource = "transcription";
      }
      this.firstAudioEmittedForTurn = false;
      this.safetyTriggeredThisTurn = false;
      this.isSafetyOverrideTurn = false;
      this.sendToClient({
        type: "transcript_user",
        text: this.inputTranscriptBuffer.trim(),
        partial: true,
      });
    }

    if (serverContent?.outputTranscription?.text) {
      const chunk = serverContent.outputTranscription.text;
      this.outputTranscriptBuffer += chunk;

      // Live safety monitor (A1): never inspect reply to [SAFETY OVERRIDE], enforce 8s cooldown
      const cooldownElapsed = Date.now() - this.lastSafetyInterventionAt >= 8000;
      if (
        !this.guard.lotoConfirmed &&
        !this.safetyTriggeredThisTurn &&
        !this.isSafetyOverrideTurn &&
        cooldownElapsed
      ) {
        const safetyCheck = detectUnsafeOutputBeforeLoto(this.outputTranscriptBuffer);
        if (safetyCheck.triggered && this.session) {
          this.safetyTriggeredThisTurn = true;
          this.lastSafetyInterventionAt = Date.now();
          this.isSafetyOverrideTurn = true;
          const machine = this.machineId || "the machine";
          try {
            this.session.sendClientContent({
              turns: [
                {
                  role: "user",
                  parts: [
                    {
                      text: `[SAFETY OVERRIDE] Server: LOTO is NOT confirmed for ${machine}. Stop giving physical steps. Ask the technician to do E-stop, isolator OFF, lock and tag, and say 'LOTO done'.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          } catch {
            // Ignore if closed
          }
          this.outputTranscriptBuffer = "";
          this.sendToClient({ type: "interrupted", safetyBlocked: true });
          const evt = store.addEvent({
            session_id: this.sessionId,
            tool: "safety_intervention",
            args: { machine_id: machine, reason: safetyCheck.reason || "physical_step" },
            status: "refused",
            summary: "Blocked physical step before LOTO",
            latency_ms: 0,
          });
          metricsBus.emitToolEvent(evt);
          this.sendToClient({ type: "tool_event", event: evt });
          this.sendToClient({
            type: "safety_intervention",
            message: "Safety: physical step blocked until LOTO",
          });
        }
      }

      if (this.outputTranscriptBuffer) {
        this.sendToClient({
          type: "transcript_agent",
          text: this.outputTranscriptBuffer.trim(),
          partial: true,
        });
      }
    }

    // Audio chunks from modelTurn
    const parts = serverContent?.modelTurn?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        if (!this.firstAudioEmittedForTurn) {
          this.firstAudioEmittedForTurn = true;
          if (this.pendingPhotoEventStartAt !== null) {
            const photoLatencyMs = Date.now() - this.pendingPhotoEventStartAt;
            this.pendingPhotoEventStartAt = null;
            const evt = store.addEvent({
              session_id: this.sessionId,
              tool: "vision_photo",
              args: { machine_id: this.machineId || "UNKNOWN" },
              status: "ok",
              summary: "Photo analysed",
              latency_ms: photoLatencyMs,
            });
            metricsBus.emitToolEvent(evt);
            this.sendToClient({ type: "tool_event", event: evt });
          }
          if (this.lastUserSpeechEndAt) {
            const replyLatencyMs = Date.now() - this.lastUserSpeechEndAt;
            const source: LatencySource = this.speechEndSource || "transcription";
            const sample = metricsBus.recordTurnLatency(
              this.sessionId,
              replyLatencyMs,
              this.hadToolCallThisTurn,
              source,
              { ...this.audioConditions, toolMs: this.toolMsThisTurn }
            );
            log.info("turn_latency", `Reply in ${sample.replyLatencyMs} ms (${sample.noise})`, {
              sessionId: this.sessionId,
              replyLatencyMs: sample.replyLatencyMs,
              toolMs: sample.toolMs,
              modelMs: Math.max(0, sample.replyLatencyMs - (sample.toolMs ?? 0)),
              hadToolCall: this.hadToolCallThisTurn,
              latencySource: source,
              noise: sample.noise,
              language: this.language,
              model: CONFIG.liveModel,
              underOneSecond: sample.replyLatencyMs < 1000,
            });
            const sessionMetrics = metricsBus.getSession(this.sessionId);
            this.sendToClient({
              type: "latency",
              replyLatencyMs: sample.replyLatencyMs,
              latency_source: source,
              p50LatencyMs: sessionMetrics?.p50LatencyMs ?? sample.replyLatencyMs,
              p95LatencyMs: sessionMetrics?.p95LatencyMs ?? sample.replyLatencyMs,
              hadToolCall: this.hadToolCallThisTurn,
            });
          }
        }
        this.sendToClient({
          type: "audio",
          data: part.inlineData.data,
        });
      }
    }

    if (serverContent?.turnComplete) {
      const hasAgentOutput =
        this.firstAudioEmittedForTurn || Boolean(this.outputTranscriptBuffer.trim());
      if (this.inputTranscriptBuffer.trim()) {
        const finalUserText = this.inputTranscriptBuffer.trim();
        this.sendToClient({
          type: "transcript_user",
          text: finalUserText,
          partial: false,
        });
        this.processTranscriptForGuard(finalUserText);
      }
      if (this.outputTranscriptBuffer.trim()) {
        const finalAgentText = this.outputTranscriptBuffer.trim();
        this.extractContextEntities(finalAgentText);
        // Set lotoSpoken ONLY when final agent transcript contains >= 2 LOTO pillars
        const lotoInfo = this.guard.inspectAgentFinalTranscriptForLoto(
          finalAgentText,
          this.machineId
        );
        this.sendToClient({
          type: "transcript_agent",
          text: finalAgentText,
          partial: false,
        });
        if (lotoInfo.shouldAskEarlyConfirm && !this.guard.lotoConfirmed && this.session) {
          try {
            this.session.sendClientContent({
              turns: [
                {
                  role: "user",
                  parts: [
                    {
                      text: `[SERVER] The technician said LOTO is done before you finished listing the LOTO steps. Ask once in the technician's current language whether E-stop, main isolator OFF, and lock & tag are all completed, and ask them to confirm yes.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          } catch {
            // Ignore
          }
        }
      }
      if (hasAgentOutput && this.pendingPhotoEventStartAt !== null) {
        const photoLatencyMs = Date.now() - this.pendingPhotoEventStartAt;
        this.pendingPhotoEventStartAt = null;
        const evt = store.addEvent({
          session_id: this.sessionId,
          tool: "vision_photo",
          args: { machine_id: this.machineId || "UNKNOWN" },
          status: "ok",
          summary: "Photo analysed",
          latency_ms: photoLatencyMs,
        });
        metricsBus.emitToolEvent(evt);
        this.sendToClient({ type: "tool_event", event: evt });
      }
      this.inputTranscriptBuffer = "";
      this.outputTranscriptBuffer = "";
      if (hasAgentOutput) {
        this.guard.resetTurnToolLoop();
        this.firstAudioEmittedForTurn = false;
        this.hadToolCallThisTurn = false;
        this.toolMsThisTurn = 0;
        this.safetyTriggeredThisTurn = false;
        this.isSafetyOverrideTurn = false;
        this.pendingPhotoTurn = false;
        this.lastUserSpeechEndAt = null;
        this.speechEndSource = null;
      }
      this.sendToClient({ type: "turn_complete" });
    }

    // Tool calls
    const functionCalls = message.toolCall?.functionCalls;
    if (functionCalls && functionCalls.length > 0 && this.session) {
      this.hadToolCallThisTurn = true;
      if (this.inputTranscriptBuffer.trim()) {
        this.processTranscriptForGuard(this.inputTranscriptBuffer.trim());
      }

      const nonBlockingTools = new Set([
        "search_machine_manuals",
        "check_spare_parts_inventory",
      ]);
      const functionResponses = [];
      for (const fc of functionCalls) {
        const name = fc.name || "";
        const args = (fc.args as Record<string, unknown>) || {};
        if (args.machine_id) {
          this.handleMachineSwitchIfNeeded(String(args.machine_id));
        }
        if (args.alarm_code) this.alarmCode = String(args.alarm_code);

        const toolStart = Date.now();
        const result = await executeToolCall(this.sessionId, this.guard, name, args, {
          onCitation: (citations) => {
            this.sendToClient({ type: "citations", citations });
          },
          onManualMatch: () => {
            if (this.escalatedOverlay) {
              this.escalatedOverlay = false;
              this.sendToClient({
                type: "stage",
                stage: this.stage,
                escalatedOverlay: false,
                machineId: this.machineId,
                lotoChecklist: this.guard.lotoChecklist,
                lotoConfirmed: this.guard.lotoConfirmed,
              });
            }
          },
          onEscalateOverlay: (info) => {
            this.escalatedOverlay = true;
            this.sendToClient({ type: "escalation", ...info });
            // Inject ESCALATE card as temporary context WITHOUT changing this.stage!
            this.injectStageCard("ESCALATE", true);
          },
          onStageHint: (nextStage) => {
            this.escalatedOverlay = false;
            this.injectStageCard(nextStage);
          },
          onNeedsConfirmation: (info) => {
            this.sendToClient({ type: "needs_confirmation", ...info });
          },
          onWorkOrderCreated: (wo) => {
            this.sendToClient({ type: "work_order_created", wo });
          },
          onDebriefSaved: (debriefId) => {
            this.sendToClient({ type: "debrief_saved", debriefId });
          },
          onToolEvent: (evt) => {
            this.sendToClient({ type: "tool_event", event: evt });
          },
        });

        this.toolMsThisTurn += Date.now() - toolStart;
        if (result.status === "tool_loop_blocked") {
          this.sendToClient({
            type: "tool_loop_blocked",
            tool: name,
            maxCallsPerTurn: MAX_WRITE_TOOL_CALLS_PER_TURN,
            message: result.message,
          });
        }
        functionResponses.push({
          id: fc.id,
          name,
          response: result,
          ...(nonBlockingTools.has(name)
            ? { scheduling: FunctionResponseScheduling.WHEN_IDLE }
            : {}),
        });
      }

      try {
        this.session.sendToolResponse({ functionResponses });
      } catch (err) {
        log.error("tool_response_failed", errMessage(err), { sessionId: this.sessionId });
      }
    }

    // Usage metadata for cost tracking
    if (message.usageMetadata) {
      const tokens = metricsBus.recordUsageMetadata(
        this.sessionId,
        message.usageMetadata as Record<string, unknown>
      );
      if (tokens) {
        this.sendToClient({ type: "cost", tokens });
      }
    }

    // Session resumption & GoAway handling
    const msgAny = message as unknown as Record<string, unknown>;
    const resumption = msgAny.sessionResumptionUpdate as
      | { resumable?: boolean; newHandle?: string }
      | undefined;
    if (resumption?.resumable && resumption.newHandle) {
      this.resumptionHandle = resumption.newHandle;
    }

    const goAway = msgAny.goAway as { timeLeft?: string } | undefined;
    if (goAway && !this.isReconnecting && !this.isClosing) {
      this.isReconnecting = true;
      this.sendToClient({
        type: "reconnecting",
        message: "Refreshing Gemini Live connection seamlessly...",
      });
      try {
        this.session?.close();
      } catch {
        // ignore
      }
      await this.connectGeminiLive();
      this.isReconnecting = false;
    }
  }

  private attachClientHandlers() {
    this.clientWs.on("message", (raw) => {
      if (this.isClosing) return;
      try {
        const msg = JSON.parse(raw.toString()) as ClientMessage;
        if (msg.type === "audio" && msg.data && this.session) {
          this.session.sendRealtimeInput({
            audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
          });
        } else if (msg.type === "audio_conditions") {
          this.audioConditions = { rnnoise: Boolean(msg.rnnoise), injectedNoise: Boolean(msg.injectedNoise) };
          log.info("audio_conditions", `RNNoise ${msg.rnnoise ? "on" : "off"}, factory noise ${msg.injectedNoise ? "on" : "off"}`, {
            sessionId: this.sessionId,
            ...this.audioConditions,
          });
        } else if (msg.type === "speech_end") {
          this.guard.resetTurnToolLoop();
          this.lastUserSpeechEndAt = Date.now();
          this.speechEndSource = "client_vad";
          this.firstAudioEmittedForTurn = false;
        } else if (msg.type === "frame" && msg.data && this.session) {
          if (msg.data.length > 2_000_000) {
            this.sendToClient({ type: "error", message: "Camera frame exceeded size cap." });
            return;
          }
          this.session.sendRealtimeInput({
            video: { data: msg.data, mimeType: "image/jpeg" },
          });
          this.sendToClient({ type: "frame_ack" });
        } else if (msg.type === "photo" && msg.data && this.session) {
          if (msg.data.length > 2_000_000) {
            this.sendToClient({
              type: "error",
              message: "Photo exceeded 2,000,000 base64 character limit.",
            });
            return;
          }
          this.guard.resetTurnToolLoop();
          this.lastUserSpeechEndAt = Date.now();
          this.speechEndSource = "photo";
          this.firstAudioEmittedForTurn = false;
          this.safetyTriggeredThisTurn = false;
          this.isSafetyOverrideTurn = false;
          this.pendingPhotoTurn = true;
          this.pendingPhotoEventStartAt = Date.now();
          this.session.sendClientContent({
            turns: [
              {
                role: "user",
                parts: [
                  { inlineData: { mimeType: msg.mimeType || "image/jpeg", data: msg.data } },
                  {
                    text:
                      "[PHOTO] Technician sent a photo of the machine or alarm screen. Read the alarm code, machine ID and any readings aloud in the technician's language, confirm with them, then continue the current stage. Keep at most 2 short sentences. Do not give physical steps unless the server says LOTO is CONFIRMED." +
                      (msg.note ? " Note: " + msg.note : ""),
                  },
                ],
              },
            ],
            turnComplete: true,
          });
          this.sendToClient({ type: "photo_ack" });
        } else if (msg.type === "text" && msg.text && this.session) {
          const userText = msg.text.trim();
          this.guard.resetTurnToolLoop();
          this.lastUserSpeechEndAt = Date.now();
          this.speechEndSource = "text";
          this.firstAudioEmittedForTurn = false;
          this.safetyTriggeredThisTurn = false;
          this.isSafetyOverrideTurn = false;
          this.sendToClient({ type: "transcript_user", text: userText, partial: false });
          this.processTranscriptForGuard(userText);
          this.session.sendClientContent({
            turns: [{ role: "user", parts: [{ text: userText }] }],
            turnComplete: true,
          });
        } else if (msg.type === "loto_toggle" && msg.key && typeof msg.value === "boolean") {
          const prevConfirmed = this.guard.lotoConfirmed;
          this.guard.lotoSpoken = true;
          const res = this.guard.setLotoItem(msg.key, msg.value, this.machineId);
          this.sendToClient({
            type: "loto_state",
            lotoChecklist: this.guard.lotoChecklist,
            lotoConfirmed: this.guard.lotoConfirmed,
            machineId: this.machineId,
          });
          if (prevConfirmed !== this.guard.lotoConfirmed) {
            this.injectLotoSyncCard();
          }
          metricsBus.updateSessionStage(
            this.sessionId,
            this.stage,
            this.guard.lotoConfirmed,
            this.guard.refusalCount
          );
          if (res.lotoJustConfirmed && this.stage === "DIAGNOSE") {
            this.escalatedOverlay = false;
            this.injectStageCard("FIX");
            this.session?.sendClientContent({
              turns: [{ role: "user", parts: [{ text: "LOTO done." }] }],
              turnComplete: true,
            });
          }
        } else if (msg.type === "set_language" && msg.lang) {
          this.language = normalizeLanguagePreference(msg.lang);
          this.lastDetectedAutoLang = null;
          metricsBus.updateSessionLanguage(this.sessionId, this.language);
          this.injectLanguageCard(this.language);
          this.sendToClient({ type: "language_state", lang: this.language });
        } else if (msg.type === "document_context" && msg.summary && this.session) {
          const fileName = String(msg.fileName || "document");
          const summary = String(msg.summary).trim();
          this.extractContextEntities(`${fileName} ${msg.machineId || ""} ${summary}`);
          if (msg.machineId) {
            this.handleMachineSwitchIfNeeded(msg.machineId);
          }
          if (Array.isArray(msg.alarmCodes) && msg.alarmCodes[0]) {
            this.alarmCode = String(msg.alarmCodes[0]);
          }
          this.guard.resetTurnToolLoop();
          this.lastUserSpeechEndAt = Date.now();
          this.speechEndSource = "text";
          this.firstAudioEmittedForTurn = false;
          this.safetyTriggeredThisTurn = false;
          this.isSafetyOverrideTurn = false;
          this.session.sendClientContent({
            turns: [
              {
                role: "user",
                parts: [
                  {
                    text: `[DOCUMENT] ${fileName}: ${summary}. Use this as context, cite it as "${fileName}, page N", and still prefer the official manuals for repair steps. Give a 1-2 sentence spoken summary in the technician's language.`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
          this.sendToClient({ type: "document_ack", fileName });
        } else if (msg.type === "stage_request" && msg.stage) {
          const check = this.guard.canEnterStage(msg.stage);
          if (!check.allowed) {
            this.sendToClient({
              type: "error",
              code: check.code,
              message: check.message,
            });
            return;
          }
          this.escalatedOverlay = false;
          this.injectStageCard(msg.stage);
        }
      } catch (err) {
        log.warn("invalid_client_message", errMessage(err), { sessionId: this.sessionId });
      }
    });

    this.clientWs.on("close", () => {
      this.close();
    });
  }

  close(code?: number, reason?: string) {
    if (this.isClosing) return;
    this.isClosing = true;
    if (this.warningTimer) clearTimeout(this.warningTimer);
    if (this.maxDurationTimer) clearTimeout(this.maxDurationTimer);
    try {
      this.session?.close();
    } catch {
      // ignore
    }
    this.session = null;
    if (code && this.clientWs.readyState === WebSocket.OPEN) {
      try {
        this.clientWs.close(code, reason);
      } catch {
        // ignore
      }
    }
    metricsBus.endSession(this.sessionId);
  }
}
