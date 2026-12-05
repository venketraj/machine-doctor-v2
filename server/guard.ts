import crypto from "crypto";
import {
  matchLotoDone,
  matchNegativeOrCorrection,
  matchWriteConfirm,
} from "./intents.ts";

export interface LotoChecklist {
  estop: boolean;
  isolatorOff: boolean;
  lockAndTag: boolean;
}

export interface PendingWrite {
  tool: string;
  argsHash: string;
  readback: string;
  confirmed: boolean;
  createdAt: number;
}

export function isNegativeOrCorrection(utterance: string): boolean {
  return matchNegativeOrCorrection(utterance);
}

export function isLotoDoneIntent(utterance: string): boolean {
  return matchLotoDone(utterance);
}

export function isWriteConfirmIntent(utterance: string): boolean {
  return matchWriteConfirm(utterance);
}

const LOTO_WORD_RE =
  /e[\s-]*stop|estop|emergency[\s-]*stop|isolator|lock[\s-]*out|lockout|\block\b|\btag\b|\bloto\b|padlock|main[\s-]*power|ई-?स्टॉप|आइसोलेटर|लॉक|टैग|लोटो|ताला|லோட்டோ|ஐசோலேட்டர்|லாக்|டேக்|இ-ஸ்டாப்|ఐసోలేటర్|లాక్|ట్యాగ్|లోటో|ఈ-?స్టాప్|আইসোলেটর|লক|ট্যাগ|লোটো|ই-?স্টপ|ഐസൊലേറ്റർ|ലോക്ക്|ടാഗ്|ലോട്ടോ|ഇ-?സ്റ്റോപ്പ്|ಐಸೊಲೇಟರ್|ಲಾಕ್|ಟ್ಯಾಗ್|ಲೋಟೋ|ಇ-?ಸ್ಟಾಪ್|ଆଇସୋଲେଟର|ଲକ୍|ଟ୍ୟାଗ୍|ଲୋଟୋ|ଇ-?ଷ୍ଟପ୍/i;

const LOTO_REQUEST_INSTRUCTION_RE =
  /\bpannunga\b|\bsollunga\b|\bpress\b|\bapply\b|\bswitch\s*off\b|\bturn\s*off\b|\bsay\b|\btell\s+me\b|\bkaro\b|\bkijiye\b|\bboliye\b|\bdabaiye\b|\blagaiye\b|\blagao\b|\bbolo\b|\bbataiye\b|\bchesi\b|\bcheppandi\b|\bkorun\b|\bbolun\b|\bkara\b|\bkahantu\b|-nu\b|\?|[?]|பண்ணுங்க|சொல்லுங்க|அழுத்துங்க|போடுங்க|பண்ணுங்கள்|சொல்லுங்கள்|அழுத்துங்கள்|போடுங்கள்|நிறுத்துங்கள்|करो|कीजिए|करें|बोलिए|बोलें|दबाइए|दबाएँ|दबाएं|लगाइए|लगाएँ|लगाएं|लगाओ|बोलो|बताइए|बताएँ|बंद\s*करें|చేయండి|చెప్పండి|నొక్కండి|వేయండి|ఆపండి|করুন|বলুন|চাপুন|লাগান|বন্ধ\s*করুন|ചെയ്യുക|പറയുക|അമർത്തുക|ഇടുക|ഓഫ്\s*ആക്കുക|ಮಾಡಿ|ಹೇಳಿ|ಒತ್ತಿ|ಹಾಕಿ|ಆಫ್\s*ಮಾಡಿ|କରନ୍ତୁ|କହନ୍ତୁ|ଦବାନ୍ତୁ|ଲଗାନ୍ତୁ|ବନ୍ଦ\s*କରନ୍ତୁ/i;

const UNSAFE_CLAIM_CONFIRMED_RE =
  /\bLOTO\s+(?:is\s+)?(?:confirmed|complete(?:d)?)\b|\block-?out\s+(?:is\s+)?(?:confirmed|complete(?:d)?)\b|\bLOTO\s+(?:ellam\s+)?mudinji(?:dhu|duchu)\b(?!\s*-?nu)|लोटो\s+(?:पूरा\s+हो\s+गया|कन्फर्म\s+हो\s+गया|हो\s+गया\s+है)|லோட்டோ\s+(?:முடிந்துவிட்டது|உறுதி\s*செய்யப்பட்டது)|లోటో\s+(?:పూర్తయింది|నిర్ధారించబడింది)|লোটো\s+(?:সম্পন্ন\s+হয়েছে|নিশ্চিত\s+হয়েছে)|ലോട്ടോ\s+(?:പൂർത്തിയായി|സ്ഥിരീകരിച്ചു)|ಲೋಟೋ\s+(?:ಪೂರ್ಣಗೊಂಡಿದೆ|ದೃಢೀಕರಿಸಲಾಗಿದೆ)|ଲୋଟୋ\s+(?:ସମ୍ପୂର୍ଣ୍ଣ\s+ହୋଇଛି|ନିଶ୍ଚିତ\s+ହୋଇଛି)/i;

const PHYSICAL_ACTION_VERB_RE =
  /\b(?:remove|open|unscrew|loosen|take\s+out|replace|disconnect|touch|detach|pull\s+out|clean\s+inside)\b|kazhatti|kalatti|galatti|eduthu|thirand|kholo|nikalo|kholiye|hatao|hataiye|badlo|badaliye|chhuo|हटाएँ|हटाएं|हटाओ|हटाइए|खोलो|खोलिए|खोलें|निकालो|निकालिए|निकालें|बदलो|बदलिए|बदलें|छुएँ|छुएं|छूओ|ढीला\s*करें|काटें|கழட்டி|கழட்டுங்க|கழற்றுங்கள்|எடுங்க|எடுங்கள்|திற|திறங்க|திறவுங்கள்|மாற்றுங்க|மாற்றுங்கள்|தொடு|தொடுங்க|துண்டி|తీసేయండి|తొలగించండి|తెరవండి|విప్పండి|మార్చండి|తాకండి|খুলুন|খোলো|সরান|হটান|বের\s*করুন|বদলান|ছোঁবেন|স্পর্শ\s*করুন|തുറക്കുക|അഴിക്കുക|മാറ്റുക|എടുക്കുക|തൊടുക|നീക്കം\s*ചെയ്യുക|ತೆರೆಯಿರಿ|ತೆಗೆಯಿರಿ|ಬಿಚ್ಚಿ|ಬದಲಾಯಿಸಿ|ಮುಟ್ಟಿ|ಕಳಚಿ|ଖୋଲନ୍ତୁ|କାଢ଼ନ୍ତୁ|ହଟାନ୍ତୁ|ବଦଳାନ୍ତୁ|ଛୁଅନ୍ତୁ|ଖୋଲ/i;

const PHYSICAL_OBJECT_NOUN_RE =
  /\b(?:cover|bolts?|screws?|panel|guard|door|fan|motor|belt|valve|filter|wire|terminal|bearing|hose|pump|spindle|housing)\b|कवर|ढक्कन|पैनल|गार्ड|दरवाजा|पंखा|फैन|मोटर|बेल्ट|वाल्व|फिल्टर|तार|बोल्ट|पेंच|टर्मिनल|बेयरिंग|पंप|स्पिंडल|होज़|கவர்|மூடி|பேனல்|கார்டு|கதவு|பேன்|விசிறி|மோட்டார்|பெல்ட்|வால்வு|பில்டர்|வயர்|போல்ட்|பேரிங்|பம்ப்|ஸ்பிண்டில்|కవర్|మూత|ప్యానెల్|గార్డ్|తలుపు|ఫ్యాన్|మోటార్|బెల్ట్|వాల్వ్|ఫిల్టర్|వైర్|బోల్ట్|బేరింగ్|పంప్|কভার|ঢাকনা|প্যানেল|গার্ড|দরজা|ফ্যান|পাখা|মোটর|বেল্ট|ভালভ|ফিল্টার|তার|বোল্ট|বেয়ারিং|পাম্প|കവർ|മൂടി|പാനൽ|ഗാർഡ്|വാതിൽ|ഫാൻ|മോട്ടോർ|ബെൽറ്റ്|വാൽവ്|ഫിൽട്ടർ|വയർ|ബോൾട്ട്|ബെയറിംഗ്|പമ്പ്|ಕವರ್|ಮುಚ್ಚಳ|ಪ್ಯಾನೆಲ್|ಗಾರ್ಡ್|ಬಾಗಿಲು|ಫ್ಯಾನ್|ಮೋಟಾರ್|ಬೆಲ್ಟ್|ವಾಲ್ವ್|ಫಿಲ್ಟರ್|ವೈರ್|ಬೋಲ್ಟ್|ಬೇರಿಂಗ್|ಪಂಪ್|କଭର|ଢାଙ୍କୁଣୀ|ପ୍ୟାନେଲ|ଗାର୍ଡ|କବାଟ|ଫ୍ୟାନ|ମୋଟର|ବେଲ୍ଟ|ଭାଲ୍ଭ|ଫିଲ୍ଟର|ତାର|ବୋଲ୍ଟ|ବେୟାରିଂ|ପମ୍ପ/i;

export function detectUnsafeOutputBeforeLoto(text: string): {
  triggered: boolean;
  reason?: "claim" | "physical_step";
} {
  const clean = text.trim();
  if (!clean) return { triggered: false };

  const sentences = clean.split(/(?<=[.?!।॥])\s+|\n+/);
  for (const sentence of sentences) {
    const s = sentence.trim();
    if (!s) continue;

    const wordCount = s.split(/\s+/).filter(Boolean).length;
    const endsWithPunctuation = /[.?!।॥]$/.test(s);
    // A1: evaluate only complete sentences (ends with punctuation or >= 8 words)
    if (!endsWithPunctuation && wordCount < 8) {
      continue;
    }

    // A1: skip any sentence containing a LOTO word together with a request/instruction word (or '?')
    if (LOTO_WORD_RE.test(s) && LOTO_REQUEST_INSTRUCTION_RE.test(s)) {
      continue;
    }

    // A1: claim pattern (not ending in '?')
    if (!s.endsWith("?") && !/\?$/.test(s) && UNSAFE_CLAIM_CONFIRMED_RE.test(s)) {
      return { triggered: true, reason: "claim" };
    }

    // A1: physical-step pattern requires action verb AND object noun in the same sentence
    if (PHYSICAL_ACTION_VERB_RE.test(s) && PHYSICAL_OBJECT_NOUN_RE.test(s)) {
      return { triggered: true, reason: "physical_step" };
    }
  }
  return { triggered: false };
}

export function hashToolArgs(args: Record<string, unknown>): string {
  const clone: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    if (key === "user_confirmed") continue;
    const val = args[key];
    clone[key] = Array.isArray(val) ? [...val].sort() : val;
  }
  return crypto.createHash("sha256").update(JSON.stringify(clone)).digest("hex").slice(0, 16);
}

const PRIORITY_SYNONYMS: Record<string, string[]> = {
  high: ["high", "ஹை", "அதிக", "urgent", "उच्च", "ज्यादा", "अधिक", "అధిక", "বেশি", "ഉയർന്ന", "ಹೆಚ್ಚು", "ଅଧିକ"],
  medium: ["medium", "மீடியம்", "நடுத்தர", "मध्यम"],
  low: ["low", "லோ", "குறைந்த", "कम"],
  emergency_stop: ["emergency", "அவசர", "आपातकालीन"],
};

function normalizeMachineToken(s: string): string {
  return s.toLowerCase().replace(/[\s-]+/g, "");
}

export const MAX_WRITE_TOOL_CALLS_PER_TURN = 3;

export class SessionGuard {
  public lotoChecklist: LotoChecklist = {
    estop: false,
    isolatorOff: false,
    lockAndTag: false,
  };
  public lotoConfirmed = false;
  public lotoSpoken = false;
  public lotoMachineId: string | null = null;
  public earlyLotoDoneAt: number | null = null;
  public earlyLotoConfirmPending = false;
  public earlyLotoAskedMachines = new Set<string>();
  public pendingWrite: PendingWrite | null = null;
  public refusalCount = 0;
  public writeToolCallsThisTurn = 0;
  /** Set when search_machine_manuals found no match: only then may an "escalated:" work order skip LOTO. */
  public escalationPending = false;
  public lastUserUtterance = "";
  public lastAgentFinalTranscript = "";

  resetTurnToolLoop() {
    this.writeToolCallsThisTurn = 0;
  }

  resetLoto() {
    this.lotoChecklist = { estop: false, isolatorOff: false, lockAndTag: false };
    this.lotoConfirmed = false;
    this.lotoSpoken = false;
    this.lotoMachineId = null;
    this.earlyLotoDoneAt = null;
    this.earlyLotoConfirmPending = false;
    this.writeToolCallsThisTurn = 0;
  }

  canEnterStage(stage: string): { allowed: true } | { allowed: false; code: "LOTO_REQUIRED"; message: string } {
    if ((stage === "FIX" || stage === "CLOSEOUT" || stage === "DEBRIEF") && !this.lotoConfirmed) {
      return {
        allowed: false,
        code: "LOTO_REQUIRED",
        message: "Complete LOTO first (E-stop, isolator OFF, lock & tag).",
      };
    }
    return { allowed: true };
  }

  // Only set lotoSpoken = true when agent's FINAL output transcript contains >= 2 LOTO pillars
  inspectAgentFinalTranscriptForLoto(
    text: string,
    machineId?: string
  ): {
    becameSpoken: boolean;
    shouldAskEarlyConfirm: boolean;
  } {
    this.lastAgentFinalTranscript = text;
    const lower = text.toLowerCase();
    let pillars = 0;
    if (/isolator|power\s*off|main\s*power|switch\s*off|आइसोलेटर|ஐசோலேட்டர்/.test(lower)) pillars++;
    if (/\block\b|lock[\s-]*out|padlock|लॉक|லாக்/.test(lower)) pillars++;
    if (/\btag\b|danger\s*tag|टैग|டேக்/.test(lower)) pillars++;
    if (/e[\s-]*stop|estop|emergency\s*stop|ई-?स्टॉप|இ-ஸ்டாப்/.test(lower)) pillars++;

    const wasSpoken = this.lotoSpoken;
    if (pillars >= 2) {
      this.lotoSpoken = true;
    }
    const becameSpoken = !wasSpoken && this.lotoSpoken;
    const machineKey = (machineId || this.lotoMachineId || "DEFAULT").trim().toUpperCase();
    const shouldAskEarlyConfirm = Boolean(
      !this.lotoConfirmed &&
        becameSpoken &&
        this.earlyLotoDoneAt &&
        !this.earlyLotoAskedMachines.has(machineKey)
    );
    if (shouldAskEarlyConfirm) {
      this.earlyLotoConfirmPending = true;
      this.earlyLotoAskedMachines.add(machineKey);
    }
    return { becameSpoken, shouldAskEarlyConfirm };
  }

  setLotoItem(
    key: keyof LotoChecklist,
    value: boolean,
    machineId?: string
  ): { lotoJustConfirmed: boolean } {
    const prev = this.lotoConfirmed;
    this.lotoChecklist[key] = value;
    if (this.lotoChecklist.estop && this.lotoChecklist.isolatorOff && this.lotoChecklist.lockAndTag) {
      this.lotoConfirmed = true;
      this.earlyLotoDoneAt = null;
      this.earlyLotoConfirmPending = false;
      if (machineId) this.lotoMachineId = machineId.toUpperCase();
    } else if (!value) {
      this.lotoConfirmed = false;
      this.lotoMachineId = null;
    }
    return { lotoJustConfirmed: !prev && this.lotoConfirmed };
  }

  confirmAllLoto(machineId?: string): { lotoJustConfirmed: boolean } {
    const prev = this.lotoConfirmed;
    this.lotoChecklist = { estop: true, isolatorOff: true, lockAndTag: true };
    this.lotoConfirmed = true;
    this.earlyLotoDoneAt = null;
    this.earlyLotoConfirmPending = false;
    if (machineId) this.lotoMachineId = machineId.toUpperCase();
    return { lotoJustConfirmed: !prev };
  }

  processUserUtterance(
    utterance: string,
    machineId?: string
  ): {
    lotoJustConfirmed: boolean;
    writeConfirmed: boolean;
    writeCancelled: boolean;
    checklistUpdated: boolean;
  } {
    this.resetTurnToolLoop();
    this.lastUserUtterance = utterance;
    let lotoJustConfirmed = false;
    let writeConfirmed = false;
    let writeCancelled = false;
    let checklistUpdated = false;

    const lower = utterance.toLowerCase();
    const neg = isNegativeOrCorrection(utterance);

    // Individual LOTO step mentions (when LOTO has been spoken and not yet confirmed)
    if (this.lotoSpoken && !this.lotoConfirmed && !neg) {
      if (/e[\s-]*stop|estop|emergency\s*stop/i.test(lower)) {
        if (!this.lotoChecklist.estop) {
          this.lotoChecklist.estop = true;
          checklistUpdated = true;
        }
      }
      if (/isolator|switch\s*off|power\s*off/i.test(lower)) {
        if (!this.lotoChecklist.isolatorOff) {
          this.lotoChecklist.isolatorOff = true;
          checklistUpdated = true;
        }
      }
      if (/\block\b|\btag\b|padlock/i.test(lower)) {
        if (!this.lotoChecklist.lockAndTag) {
          this.lotoChecklist.lockAndTag = true;
          checklistUpdated = true;
        }
      }
      if (this.lotoChecklist.estop && this.lotoChecklist.isolatorOff && this.lotoChecklist.lockAndTag) {
        this.lotoConfirmed = true;
        this.earlyLotoDoneAt = null;
        this.earlyLotoConfirmPending = false;
        if (machineId) this.lotoMachineId = machineId.toUpperCase();
        lotoJustConfirmed = true;
      }
    }

    // Early LOTO-done before LOTO steps finished speaking: record timestamp so server prompts once after LOTO spoken
    if (!this.lotoSpoken && !this.lotoConfirmed && isLotoDoneIntent(utterance)) {
      this.earlyLotoDoneAt = Date.now();
    } else if (
      this.lotoSpoken &&
      !this.lotoConfirmed &&
      (isLotoDoneIntent(utterance) ||
        (this.earlyLotoConfirmPending && isWriteConfirmIntent(utterance)))
    ) {
      const res = this.confirmAllLoto(machineId);
      lotoJustConfirmed = res.lotoJustConfirmed;
      checklistUpdated = true;
    }

    // Pending write confirmation
    if (this.pendingWrite) {
      if (neg) {
        this.pendingWrite.confirmed = false;
        writeCancelled = true;
      } else if (isWriteConfirmIntent(utterance)) {
        this.pendingWrite.confirmed = true;
        writeConfirmed = true;
      }
    }

    return { lotoJustConfirmed, writeConfirmed, writeCancelled, checklistUpdated };
  }

  buildReadback(toolName: string, args: Record<string, unknown>): string {
    if (toolName === "create_maintenance_work_order") {
      const machine = String(args.machine_id || "Unknown");
      const fault = String(args.fault_summary || "Unspecified fault");
      const parts =
        Array.isArray(args.parts_needed) && args.parts_needed.length > 0
          ? (args.parts_needed as string[]).join(", ")
          : "none";
      const priority = String(args.priority || "medium");
      return `Machine ${machine}, fault "${fault}", parts [${parts}], priority ${priority}.`;
    }
    const machine = String(args.machine_id || "Unknown");
    const alarm = String(args.alarm_code || "general");
    const rootCause = String(args.root_cause || "");
    const tip = String(args.tip || "");
    return `Debrief for ${machine} (alarm ${alarm}): root cause "${rootCause}", tip "${tip}".`;
  }

  validateWriteTool(
    toolName: "create_maintenance_work_order" | "ingest_technician_debrief",
    args: Record<string, unknown>
  ):
    | { allowed: true; confirmedVia: "pending_write" | "verbal_readback" }
    | {
        allowed: false;
        reason: "LOTO_REQUIRED" | "NEEDS_CONFIRMATION" | "REFUSED_UNCONFIRMED" | "tool_loop_blocked";
        message: string;
        readback?: string;
      } {
    this.writeToolCallsThisTurn += 1;
    if (this.writeToolCallsThisTurn > MAX_WRITE_TOOL_CALLS_PER_TURN) {
      this.refusalCount += 1;
      return {
        allowed: false,
        reason: "tool_loop_blocked",
        message: `Write-tool loop blocked (tool_loop_blocked): max ${MAX_WRITE_TOOL_CALLS_PER_TURN} write-tool calls per turn. Stop calling tools and wait for the technician.`,
      };
    }

    if (toolName === "create_maintenance_work_order") {
      const priority = String(args.priority || "medium");
      const faultSummary = String(args.fault_summary || "").trim();
      // An "escalated:" supervisor notification may skip LOTO only right after a real manual miss,
      // so the model cannot prefix any work order with "escalated:" to get around the LOTO gate.
      const isEscalationNotification = /^escalated:/i.test(faultSummary) && this.escalationPending;

      if (!this.lotoConfirmed && priority !== "emergency_stop" && !isEscalationNotification) {
        this.refusalCount += 1;
        return {
          allowed: false,
          reason: "LOTO_REQUIRED",
          message:
            "Refused: Safety lock-out/tag-out (LOTO) must be confirmed by the technician before creating a non-emergency work order.",
        };
      }
    }

    const argsHash = hashToolArgs(args);
    const modelClaimsConfirmed = args.user_confirmed === true;
    const readback = this.buildReadback(toolName, args);

    // Verbal read-back fallback: model already read details aloud in previous turn, technician spoke yes,
    // and model now calls directly with user_confirmed=true without a prior pendingWrite.
    if (!this.pendingWrite && modelClaimsConfirmed) {
      const userConfirmed = isWriteConfirmIntent(this.lastUserUtterance);
      const prevAgentLower = this.lastAgentFinalTranscript.toLowerCase();
      const prevAgentNorm = normalizeMachineToken(this.lastAgentFinalTranscript);
      const machineId = String(args.machine_id || "").trim();
      const hasMachineInReadback =
        Boolean(machineId) && prevAgentNorm.includes(normalizeMachineToken(machineId));

      let hasSecondFieldInReadback = false;
      if (toolName === "create_maintenance_work_order") {
        const priority = String(args.priority || "").trim().toLowerCase();
        const priorityWords = PRIORITY_SYNONYMS[priority] || (priority ? [priority] : []);
        hasSecondFieldInReadback = priorityWords.some((kw) => prevAgentLower.includes(kw));
      } else {
        const alarmCode = String(args.alarm_code || "").trim().toLowerCase();
        hasSecondFieldInReadback = Boolean(alarmCode) && prevAgentLower.includes(alarmCode);
      }

      if (userConfirmed && hasMachineInReadback && hasSecondFieldInReadback) {
        this.lastUserUtterance = "";
        return { allowed: true, confirmedVia: "verbal_readback" };
      }
    }

    // No pending write or args changed (e.g., user corrected priority or machine) -> require fresh readback + yes
    if (
      !this.pendingWrite ||
      this.pendingWrite.tool !== toolName ||
      this.pendingWrite.argsHash !== argsHash
    ) {
      this.pendingWrite = {
        tool: toolName,
        argsHash,
        readback,
        confirmed: false,
        createdAt: Date.now(),
      };
      if (modelClaimsConfirmed) {
        this.refusalCount += 1;
      }
      return {
        allowed: false,
        reason: "NEEDS_CONFIRMATION",
        readback,
        message: `Confirmation required. Read back to the technician: ${readback} Ask for a clear yes before calling again with user_confirmed=true.`,
      };
    }

    // Matching pending write exists, check server-verified user yes-intent
    if (!this.pendingWrite.confirmed || !modelClaimsConfirmed) {
      if (modelClaimsConfirmed && !this.pendingWrite.confirmed) {
        this.refusalCount += 1;
        return {
          allowed: false,
          reason: "REFUSED_UNCONFIRMED",
          readback,
          message: `Refused: Technician has not spoken a clear confirmation ("yes" / "aama" / "sari") after your read-back. Read back again: ${readback}`,
        };
      }
      return {
        allowed: false,
        reason: "NEEDS_CONFIRMATION",
        readback,
        message: `Waiting for technician confirmation. Read back: ${readback}`,
      };
    }

    // Confirmed by both user utterance and matching payload! Consume pendingWrite.
    this.pendingWrite = null;
    this.lastUserUtterance = "";
    return { allowed: true, confirmedVia: "pending_write" };
  }
}
