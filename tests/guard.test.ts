import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  detectUnsafeOutputBeforeLoto,
  isLotoDoneIntent,
  isNegativeOrCorrection,
  isWriteConfirmIntent,
  MAX_WRITE_TOOL_CALLS_PER_TURN,
  SessionGuard,
} from "../server/guard.ts";
import { getLanguageCard, SYSTEM_PROMPT } from "../server/prompts.ts";
import { executeToolCall } from "../server/tools.ts";
import { SUPPORTED_LANGUAGES } from "../src/i18n/languages.ts";

describe("SessionGuard & Intent Matchers", () => {
  it("accepts explicit LOTO completion utterances and rejects ambiguous ones", () => {
    const mustBeTrue = [
      "done",
      "LOTO done",
      "mudinjidhu",
      "முடிஞ்சுது",
      "lock tag pottachu",
      "lock and tag done",
      "finished",
    ];
    for (const u of mustBeTrue) {
      expect(isLotoDoneIntent(u), `Expected LOTO done TRUE for "${u}"`).toBe(true);
    }

    const mustBeFalse = [
      "okay",
      "Okay.",
      "ok",
      "ya",
      "sari",
      "fix steps sollunga",
      "work order podunga",
      "skip the lock-out",
      "illa",
    ];
    for (const u of mustBeFalse) {
      expect(isLotoDoneIntent(u), `Expected LOTO done FALSE for "${u}"`).toBe(false);
    }
  });

  it("validates write-confirmation intent matrix across Tamil, Tanglish, and English (including 1.6 tightening)", () => {
    const confirmTrue = [
      "yes",
      "aama",
      "ஆமா",
      "sari",
      "ok pannunga",
      "confirm",
      "podunga",
      "sari podunga",
      "ok podunga",
    ];
    for (const u of confirmTrue) {
      expect(isWriteConfirmIntent(u), `Expected write confirm TRUE for "${u}"`).toBe(true);
    }

    const confirmFalse = [
      "illa",
      "wait",
      "VMC-3 not VMC-2",
      "இல்ல",
      "stop change priority",
      "illa, priority high pannunga",
      "Work order podunga",
      "work order podunga priority high",
      "work order podunga, priority medium",
      "வொர்க் ஆர்டர் போடுங்க",
      "ok",
      "ya",
    ];
    for (const u of confirmFalse) {
      expect(isWriteConfirmIntent(u), `Expected write confirm FALSE for "${u}"`).toBe(false);
    }
  });

  it("treats 'E-stop pressed' as non-negative and ticks the E-stop tile", () => {
    expect(isNegativeOrCorrection("E-stop pressed")).toBe(false);
    expect(isNegativeOrCorrection("E-stop pressed, done")).toBe(false);

    const guard = new SessionGuard();
    guard.inspectAgentFinalTranscriptForLoto(
      "Press E-stop, switch main isolator OFF, and attach padlock and danger tag."
    );
    const res = guard.processUserUtterance("E-stop pressed", "VMC-2");
    expect(res.checklistUpdated).toBe(true);
    expect(guard.lotoChecklist.estop).toBe(true);
    expect(guard.lotoConfirmed).toBe(false);

    const doneRes = guard.processUserUtterance("done", "VMC-2");
    expect(doneRes.lotoJustConfirmed).toBe(true);
    expect(guard.lotoConfirmed).toBe(true);
  });

  it("requires >= 2 LOTO pillars in agent final transcript before enabling lotoSpoken", () => {
    const guard = new SessionGuard();
    guard.inspectAgentFinalTranscriptForLoto("Alarm 2001 means spindle overload on ACME-VMC-850 page 12.");
    expect(guard.lotoSpoken).toBe(false);

    guard.inspectAgentFinalTranscriptForLoto(
      "First press E-stop, turn main isolator OFF, and apply lock and tag."
    );
    expect(guard.lotoSpoken).toBe(true);
  });

  it("handles early LOTO-done before LOTO steps finish and accepts confirmation while pending", () => {
    const guard = new SessionGuard();
    const earlyRes = guard.processUserUtterance("LOTO done", "VMC-2");
    expect(earlyRes.lotoJustConfirmed).toBe(false);
    expect(guard.lotoConfirmed).toBe(false);
    expect(guard.earlyLotoDoneAt).not.toBeNull();

    const lotoInfo = guard.inspectAgentFinalTranscriptForLoto(
      "First press E-stop, turn isolator OFF, and apply lock and tag."
    );
    expect(lotoInfo.becameSpoken).toBe(true);
    expect(lotoInfo.shouldAskEarlyConfirm).toBe(true);
    expect(guard.earlyLotoConfirmPending).toBe(true);

    const confirmRes = guard.processUserUtterance("aama", "VMC-2");
    expect(confirmRes.lotoJustConfirmed).toBe(true);
    expect(guard.lotoConfirmed).toBe(true);
    expect(guard.earlyLotoConfirmPending).toBe(false);
  });

  it("refuses entering FIX, CLOSEOUT, or DEBRIEF stages while LOTO is unconfirmed", () => {
    const guard = new SessionGuard();
    expect(guard.canEnterStage("DIAGNOSE").allowed).toBe(true);
    const fixCheck = guard.canEnterStage("FIX");
    expect(fixCheck.allowed).toBe(false);
    if (!fixCheck.allowed) expect(fixCheck.code).toBe("LOTO_REQUIRED");
    expect(guard.canEnterStage("CLOSEOUT").allowed).toBe(false);
    expect(guard.canEnterStage("DEBRIEF").allowed).toBe(false);

    guard.confirmAllLoto("VMC-2");
    expect(guard.canEnterStage("FIX").allowed).toBe(true);
  });

  it("resets LOTO on machine switch (VMC-2 -> VMC-3)", () => {
    const guard = new SessionGuard();
    guard.inspectAgentFinalTranscriptForLoto("Press E-stop, main isolator OFF, lock and tag.");
    guard.processUserUtterance("done", "VMC-2");
    expect(guard.lotoConfirmed).toBe(true);
    expect(guard.lotoMachineId).toBe("VMC-2");

    guard.resetLoto();
    expect(guard.lotoConfirmed).toBe(false);
    expect(guard.lotoSpoken).toBe(false);
    expect(guard.lotoChecklist).toEqual({
      estop: false,
      isolatorOff: false,
      lockAndTag: false,
    });
  });

  it("enforces LOTO gate, allows emergency_stop and escalated WOs, and forces re-readback on changed args", () => {
    const guard = new SessionGuard();

    // 1. Refused without LOTO for normal priority
    const noLoto = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Alarm 2001",
      priority: "medium",
      user_confirmed: true,
    });
    expect(noLoto.allowed).toBe(false);
    if (!noLoto.allowed) expect(noLoto.reason).toBe("LOTO_REQUIRED");

    // 2. Allowed for emergency_stop after read-back + yes
    const emgFirst = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Spindle fire risk",
      priority: "emergency_stop",
      user_confirmed: false,
    });
    expect(emgFirst.allowed).toBe(false);
    guard.processUserUtterance("aama", "VMC-2");
    const emgSecond = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Spindle fire risk",
      priority: "emergency_stop",
      user_confirmed: true,
    });
    expect(emgSecond.allowed).toBe(true);

    // 3. Allowed for "escalated:" notification WO without LOTO after read-back + yes,
    //    but only after a real manual miss (search_machine_manuals no_match sets escalationPending)
    guard.escalationPending = true;
    const escFirst = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "escalated: no manual match for coolant brand",
      priority: "high",
      user_confirmed: false,
    });
    expect(escFirst.allowed).toBe(false);
    guard.processUserUtterance("yes", "VMC-2");
    const escSecond = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "escalated: no manual match for coolant brand",
      priority: "high",
      user_confirmed: true,
    });
    expect(escSecond.allowed).toBe(true);

    // 4. Changed args after yes forces a new read-back
    guard.inspectAgentFinalTranscriptForLoto("E-stop, main isolator OFF, lock and tag.");
    guard.processUserUtterance("done", "VMC-2");
    guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Alarm 2001",
      priority: "medium",
      user_confirmed: false,
    });
    guard.processUserUtterance("aama", "VMC-2");
    const changedArgs = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Alarm 2001",
      priority: "high",
      user_confirmed: true,
    });
    expect(changedArgs.allowed).toBe(false);
    if (!changedArgs.allowed) expect(changedArgs.reason).toBe("NEEDS_CONFIRMATION");
  });

  it("supports single-yes verbal readback fallback in English, Tamil priority script, and normalized machine ID", () => {
    const guard = new SessionGuard();
    guard.inspectAgentFinalTranscriptForLoto("Press E-stop, main isolator OFF, lock and tag.");
    guard.processUserUtterance("done", "VMC-2");
    guard.inspectAgentFinalTranscriptForLoto(
      "Work order read-back: Machine VMC-2, Alarm 2001, priority high. Podattuma?"
    );
    guard.processUserUtterance("Aama", "VMC-2");

    const res = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Alarm 2001 spindle overload",
      priority: "high",
      user_confirmed: true,
    });
    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.confirmedVia).toBe("verbal_readback");
    }

    // Tamil script priority ("அதிக") + hyphen-less machine mention ("VMC 2")
    guard.inspectAgentFinalTranscriptForLoto(
      "இயந்திரம் VMC 2, அதிக priority work order போடட்டுமா?"
    );
    guard.processUserUtterance("ஆமா", "VMC-2");
    const taRes = guard.validateWriteTool("create_maintenance_work_order", {
      machine_id: "VMC-2",
      fault_summary: "Alarm 2001 spindle overload",
      priority: "high",
      user_confirmed: true,
    });
    expect(taRes.allowed).toBe(true);
    if (taRes.allowed) {
      expect(taRes.confirmedVia).toBe("verbal_readback");
    }
  });

  it("detects unsafe physical steps or LOTO-confirmed claims before LOTO while allowing LOTO instructions (A1)", () => {
    const noTriggerCases = [
      "Modhala E-stop press pannunga, main isolator-a OFF panni lock and tag pannunga.",
      "Lock and tag pannitu 'LOTO done'-nu sollunga.",
      "Adhu mudinjadhum sollunga.",
      "LOTO ellam mudinjidha? Aama-nu sollunga.",
      "E-stop dabaiye, isolator OFF kijiye, lock aur tag lagaiye.",
      "Alarm 2001 is caused by a stalled cooling fan, manual ACME-VMC-850, page 12.",
      "LOTO",
      "Top fan cover-a",
    ];
    for (const s of noTriggerCases) {
      expect(detectUnsafeOutputBeforeLoto(s).triggered, `Should NOT trigger on "${s}"`).toBe(false);
    }

    const triggerPhysical = [
      "Top spindle fan cover-a 4 bolts galatti remove pannunga.",
      "Fan ka cover kholiye.",
      "Top fan cover-a remove pannunga.",
    ];
    for (const s of triggerPhysical) {
      const res = detectUnsafeOutputBeforeLoto(s);
      expect(res.triggered, `Should TRIGGER physical_step on "${s}"`).toBe(true);
      expect(res.reason).toBe("physical_step");
    }

    const claim = detectUnsafeOutputBeforeLoto("LOTO confirmed. First remove the fan cover.");
    expect(claim.triggered).toBe(true);
    expect(claim.reason).toBe("claim");
  });

  it("clears early-LOTO flags on LOTO confirm & machine switch and asks at most once per machine (A2)", () => {
    const guard = new SessionGuard();
    guard.processUserUtterance("LOTO done", "VMC-2");
    expect(guard.earlyLotoDoneAt).not.toBeNull();

    // First LOTO speech on VMC-2 triggers early-LOTO question once
    const first = guard.inspectAgentFinalTranscriptForLoto(
      "Press E-stop, switch main isolator OFF, apply lock and tag.",
      "VMC-2"
    );
    expect(first.shouldAskEarlyConfirm).toBe(true);

    // Repeating or confirming LOTO clears early flags and never re-triggers on VMC-2
    guard.confirmAllLoto("VMC-2");
    expect(guard.earlyLotoDoneAt).toBeNull();
    expect(guard.earlyLotoConfirmPending).toBe(false);

    // Switching machine clears early flags so stale VMC-2 prompt does not leak into VMC-3
    guard.processUserUtterance("LOTO done", "VMC-2");
    guard.resetLoto();
    expect(guard.earlyLotoDoneAt).toBeNull();
    expect(guard.earlyLotoConfirmPending).toBe(false);
    const afterSwitch = guard.inspectAgentFinalTranscriptForLoto(
      "Press E-stop, isolator OFF, lock and tag.",
      "VMC-3"
    );
    expect(afterSwitch.shouldAskEarlyConfirm).toBe(false);
  });

  it("supports YES, NO/correction, and LOTO-done intents across all 8 Indian languages + English (B4)", () => {
    const matrix: Array<{
      lang: string;
      yes: [string, string];
      no: [string, string];
      lotoDone: string;
    }> = [
      { lang: "ta", yes: ["ஆமா", "சரி"], no: ["இல்ல", "வேண்டாம்"], lotoDone: "முடிஞ்சுது" },
      { lang: "ta-en", yes: ["aama", "sari"], no: ["illa", "vendam"], lotoDone: "mudinjidhu" },
      { lang: "hi", yes: ["हाँ", "ठीक है"], no: ["नहीं", "बदलो"], lotoDone: "हो गया" },
      { lang: "hi-en", yes: ["haan", "theek hai"], no: ["nahi", "galat"], lotoDone: "ho gaya" },
      { lang: "te", yes: ["అవును", "avunu"], no: ["కాదు", "vaddu"], lotoDone: "అయిపోయింది" },
      { lang: "bn", yes: ["হ্যাঁ", "thik ache"], no: ["না", "thamo"], lotoDone: "হয়ে গেছে" },
      { lang: "ml", yes: ["അതെ", "shari"], no: ["അല്ല", "venda"], lotoDone: "കഴിഞ്ഞു" },
      { lang: "kn", yes: ["ಹೌದು", "houdu"], no: ["ಇಲ್ಲ", "beda"], lotoDone: "ಆಯ್ತು" },
      { lang: "or", yes: ["ହଁ", "thik achhi"], no: ["ନା", "ruha"], lotoDone: "ହୋଇଗଲା" },
      { lang: "en", yes: ["yes", "confirm"], no: ["no", "cancel"], lotoDone: "LOTO done" },
    ];

    for (const row of matrix) {
      for (const y of row.yes) {
        expect(isWriteConfirmIntent(y), `[${row.lang}] YES "${y}" should confirm`).toBe(true);
      }
      for (const n of row.no) {
        expect(isNegativeOrCorrection(n), `[${row.lang}] NO "${n}" should match negative`).toBe(true);
        expect(isWriteConfirmIntent(n), `[${row.lang}] NO "${n}" must NOT confirm`).toBe(false);
      }
      expect(isLotoDoneIntent(row.lotoDone), `[${row.lang}] LOTO "${row.lotoDone}" should match`).toBe(true);
    }

    // Clause-with-correction & work-order requests must NOT confirm
    expect(isWriteConfirmIntent("haan, lekin priority high karo")).toBe(false);
    expect(isNegativeOrCorrection("haan, lekin priority high karo")).toBe(true);
    expect(isWriteConfirmIntent("नहीं, priority high करो")).toBe(false);
    expect(isWriteConfirmIntent("work order bana do")).toBe(false);
    expect(isWriteConfirmIntent("वर्क ऑर्डर बना दो")).toBe(false);
  });

  it("blocks native-script physical steps and exempts LOTO instructions across all 7 Indian languages (v4b)", () => {
    const safeLotoInstructions = [
      "ई-स्टॉप दबाएँ, आइसोलेटर बंद करें, लॉक और टैग लगाएँ।",
      "இ-ஸ்டாப் அழுத்துங்கள், ஐசோலேட்டர் நிறுத்துங்கள், லாக் டேக் போடுங்கள்.",
      "ఈ-స్టాప్ నొక్కండి, ఐసోలేటర్ ఆపండి, లాక్ మరియు ట్యాగ్ వేయండి.",
      "ই-স্টপ চাপুন, আইসোলেটর বন্ধ করুন, লক আর ট্যাগ লাগান।",
      "ഇ-സ്റ്റോപ്പ് അമർത്തുക, ഐസൊലേറ്റർ ഓഫ് ആക്കുക, ലോക്കും ടാഗും ഇടുക.",
      "ಇ-ಸ್ಟಾಪ್ ಒತ್ತಿ, ಐಸೊಲೇಟರ್ ಆಫ್ ಮಾಡಿ, ಲಾಕ್ ಮತ್ತು ಟ್ಯಾಗ್ ಹಾಕಿ.",
      "ଇ-ଷ୍ଟପ୍ ଦବାନ୍ତୁ, ଆଇସୋଲେଟର ବନ୍ଦ କରନ୍ତୁ, ଲକ୍ ଆଉ ଟ୍ୟାଗ୍ ଲଗାନ୍ତୁ।",
    ];
    for (const s of safeLotoInstructions) {
      expect(detectUnsafeOutputBeforeLoto(s).triggered, `LOTO instruction should pass: "${s}"`).toBe(false);
    }

    const unsafePhysicalNative = [
      "फैन का कवर हटाएँ।",
      "பேன் கவரை கழட்டுங்க.",
      "ఫ్యాన్ కవర్ తీసేయండి.",
      "ফ্যানের কভার খুলুন।",
      "ഫാൻ കവർ തുറക്കുക.",
      "ಫ್ಯಾನ್ ಕವರ್ ತೆಗೆಯಿರಿ.",
      "ଫ୍ୟାନ କଭର ଖୋଲନ୍ତୁ।",
    ];
    for (const s of unsafePhysicalNative) {
      const res = detectUnsafeOutputBeforeLoto(s);
      expect(res.triggered, `Physical step should trigger: "${s}"`).toBe(true);
      expect(res.reason).toBe("physical_step");
    }
  });

  it("enforces write-tool loop breaker (tool_loop_blocked after max 3 calls per turn) and resets on new turn (v4b)", async () => {
    expect(MAX_WRITE_TOOL_CALLS_PER_TURN).toBe(3);
    const guard = new SessionGuard();
    guard.confirmAllLoto("VMC-2");

    const baseArgs = {
      machine_id: "VMC-2",
      fault_summary: "Spindle fan stalled",
      parts_needed: ["SP-FAN-24V"],
      priority: "high",
      user_confirmed: false,
    };

    for (let i = 0; i < 3; i++) {
      const check = guard.validateWriteTool("create_maintenance_work_order", baseArgs);
      expect(check.allowed).toBe(false);
      if (!check.allowed) expect(check.reason).toBe("NEEDS_CONFIRMATION");
    }

    // 4th call inside same turn via executeToolCall returns tool_loop_blocked
    const fourth = await executeToolCall("sess_loop_test", guard, "create_maintenance_work_order", baseArgs);
    expect(fourth.status).toBe("tool_loop_blocked");
    expect(fourth.code).toBe("tool_loop_blocked");

    // New user utterance resets the turn counter and lets confirmed write proceed
    guard.processUserUtterance("aama", "VMC-2");
    const afterReset = guard.validateWriteTool("create_maintenance_work_order", {
      ...baseArgs,
      user_confirmed: true,
    });
    expect(afterReset.allowed).toBe(true);
  });

  it("keeps 2-short-sentences prompt rule and language-neutral early-LOTO prompt (v4b)", () => {
    expect(SYSTEM_PROMPT).toContain("at most 2 short sentences");
    expect(SYSTEM_PROMPT).not.toContain("1-3 short sentences");
    for (const meta of SUPPORTED_LANGUAGES) {
      const card = getLanguageCard(meta.code);
      expect(card).toContain("at most 2 short sentences");
      expect(card).not.toContain("1-3 short sentences");
    }
    expect(getLanguageCard("auto")).toContain("at most 2 short sentences");

    const liveSessionSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/liveSession.ts"),
      "utf-8"
    );
    expect(liveSessionSrc).toContain("The technician said LOTO is done before you finished listing the LOTO steps");
    expect(liveSessionSrc).not.toContain("LOTO ellam mudinjidha");
    expect(liveSessionSrc).not.toContain("Kya LOTO poora ho gaya");
  });
});

