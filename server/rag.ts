import crypto from "crypto";
import { errMessage, log } from "./log.ts";
import fs from "fs";
import path from "path";
import { CONFIG, getGenAI } from "./config.ts";

export interface ManualChunk {
  id: string;
  doc_id: string;
  title: string;
  page: number;
  machine_ids: string[];
  alarm_codes: string[];
  source: "manual" | "debrief" | "uploaded";
  text: string;
  contentHash: string;
  embedding?: number[];
}

export interface SearchHit {
  doc_id: string;
  page: number;
  score: number;
  text: string;
  source: "manual" | "debrief" | "uploaded";
  machine_ids: string[];
  alarm_codes: string[];
}

export interface SearchResult {
  status: "ok" | "no_match";
  hits: SearchHit[];
  searchLatencyMs: number;
  usedEmbeddings: boolean;
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function trimWords(text: string, maxWords = 195): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text.trim();
  return `${words.slice(0, maxWords).join(" ")}...`;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

const STOP_WORDS = new Set([
  "the", "is", "are", "a", "an", "in", "on", "at", "for", "to", "of", "and",
  "or", "with", "how", "what", "why", "which", "enna", "la", "ku", "da", "il",
  "aagala", "vandhurukku", "paarunga", "irukka", "sollunga", "pannunga",
]);

// Light bilingual keyword expansion so lexical fallback also handles Tanglish/Tamil terms
const SYNONYM_MAP: Record<string, string[]> = {
  spindle: ["spindle", "motor", "shaft", "overload", "vmc", "2001"],
  overload: ["overload", "2001", "thermal", "trip", "current", "fan", "relay"],
  fan: ["fan", "cooling", "sp-fan-24v", "airflow", "mesh", "b-14"],
  bearing: ["bearing", "sp-brg-7014", "grinding", "noise", "play"],
  hydraulic: ["hydraulic", "pressure", "3010", "oil", "filter", "valve", "im-1", "bar"],
  pressure: ["pressure", "hydraulic", "3010", "80", "bar", "relief"],
  loto: ["loto", "lock", "lock-out", "tag", "isolator", "e-stop", "safety", "sop"],
  safety: ["safety", "loto", "isolator", "e-stop", "lock", "tag"],
  lockout: ["loto", "lock", "tag", "isolator", "e-stop"],
  "ஸ்பிண்டில்": ["spindle", "2001", "overload", "fan"],
  "அலாரம்": ["alarm", "2001", "3010"],
  "பிரஷர்": ["pressure", "hydraulic", "3010"],
};

function lexicalScore(query: string, chunk: ManualChunk): number {
  const rawTokens = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));

  if (rawTokens.length === 0) return 0;

  const expanded = new Set<string>(rawTokens);
  for (const tok of rawTokens) {
    const syns = SYNONYM_MAP[tok];
    if (syns) syns.forEach((s) => expanded.add(s));
  }

  const hay = `${chunk.doc_id} ${chunk.title} ${chunk.alarm_codes.join(" ")} ${chunk.text}`.toLowerCase();
  let matches = 0;
  for (const tok of expanded) {
    if (hay.includes(tok)) {
      matches += tok.match(/^\d{3,4}$/) ? 2.5 : 1;
    }
  }
  return Math.min(1, matches / Math.max(2, rawTokens.length * 1.4));
}

class RagEngine {
  private chunks: ManualChunk[] = [];
  private cachePath = path.resolve(process.cwd(), ".cache/embeddings.json");
  private queryEmbeddingCache = new Map<string, number[]>();
  private uploadedChunksPath = path.resolve(process.env.MD_RUNTIME_DIR || path.join(process.cwd(), "data/runtime"), "uploaded_chunks.json");
  private embeddingCache: Record<string, number[]> = {};
  private initialized = false;

  constructor() {
    this.loadKnowledgeFiles();
  }

  private loadCache() {
    try {
      if (fs.existsSync(this.cachePath)) {
        this.embeddingCache = JSON.parse(fs.readFileSync(this.cachePath, "utf-8"));
      }
    } catch {
      this.embeddingCache = {};
    }
  }

  private saveCache() {
    try {
      const dir = path.dirname(this.cachePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.cachePath, JSON.stringify(this.embeddingCache));
    } catch {
      // Non-fatal in read-only or ephemeral containers
    }
  }

  loadKnowledgeFiles() {
    this.loadCache();
    this.chunks = [];
    const knowledgeDir = path.resolve(process.cwd(), "data/knowledge");
    if (!fs.existsSync(knowledgeDir)) return;

    const files = fs.readdirSync(knowledgeDir).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      const raw = fs.readFileSync(path.join(knowledgeDir, file), "utf-8");
      const lines = raw.split(/\r?\n/);
      let docId = file.replace(/\.md$/, "");
      let title = docId;
      let machineIds = ["ALL"];
      let bodyStartIdx = 0;

      for (let i = 0; i < Math.min(lines.length, 10); i++) {
        const line = lines[i].trim();
        if (line.startsWith("[[PAGE")) {
          bodyStartIdx = i;
          break;
        }
        if (line.startsWith("doc_id:")) docId = line.slice(7).trim();
        else if (line.startsWith("title:")) title = line.slice(6).trim();
        else if (line.startsWith("machine_id:")) {
          machineIds = line
            .slice(11)
            .split(",")
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean);
        }
        bodyStartIdx = i + 1;
      }

      const body = lines.slice(bodyStartIdx).join("\n");
      const pageRegex = /\[\[PAGE\s+(\d+)\]\]/g;
      const matches: { page: number; start: number; end: number }[] = [];
      let m: RegExpExecArray | null;
      while ((m = pageRegex.exec(body)) !== null) {
        matches.push({ page: parseInt(m[1], 10), start: m.index, end: m.index + m[0].length });
      }

      for (let i = 0; i < matches.length; i++) {
        const cur = matches[i];
        const nextStart = i + 1 < matches.length ? matches[i + 1].start : body.length;
        const pageText = body.slice(cur.end, nextStart).trim();
        const alarmMatch = /^Alarms:\s*(.+)$/m.exec(pageText);
        const alarmCodes = alarmMatch
          ? alarmMatch[1].split(",").map((a) => a.trim()).filter(Boolean)
          : [];
        const source: "manual" | "debrief" = docId.includes("DEBRIEF") ? "debrief" : "manual";
        const contentHash = sha256(`${docId}:${cur.page}:${pageText}`);
        const chunk: ManualChunk = {
          id: `${docId}-p${cur.page}`,
          doc_id: docId,
          title,
          page: cur.page,
          machine_ids: machineIds,
          alarm_codes: alarmCodes,
          source,
          text: pageText,
          contentHash,
          embedding: this.embeddingCache[contentHash],
        };
        this.chunks.push(chunk);
      }
    }

    this.loadUploadedChunks();
  }

  private loadUploadedChunks() {
    try {
      if (!fs.existsSync(this.uploadedChunksPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.uploadedChunksPath, "utf-8")) as ManualChunk[];
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!item?.id || !item?.doc_id || !item?.text) continue;
        this.chunks.push({
          ...item,
          source: "uploaded",
          embedding: item.embedding || this.embeddingCache[item.contentHash],
        });
      }
    } catch {
      // Ignore corrupt uploaded_chunks.json on startup
    }
  }

  private saveUploadedChunks() {
    try {
      const dir = path.dirname(this.uploadedChunksPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const uploaded = this.chunks
        .filter((c) => c.source === "uploaded")
        .map(({ embedding: _emb, ...rest }) => rest);
      fs.writeFileSync(this.uploadedChunksPath, JSON.stringify(uploaded, null, 2));
    } catch {
      // Non-fatal in read-only environments
    }
  }

  async ensureEmbeddings(): Promise<void> {
    if (this.initialized) return;
    if (!process.env.GEMINI_API_KEY) return;

    const missing = this.chunks.filter((c) => !c.embedding || c.embedding.length === 0);
    if (missing.length === 0) {
      this.initialized = true;
      return;
    }

    try {
      const ai = getGenAI();
      await Promise.all(
        missing.map(async (chunk) => {
          const text = `${chunk.title} | Machines: ${chunk.machine_ids.join(",")} | Alarms: ${chunk.alarm_codes.join(",")}\n${chunk.text}`;
          const response = await ai.models.embedContent({
            model: CONFIG.embedModel,
            contents: text,
          });
          const vec = response.embeddings?.[0]?.values;
          if (vec && vec.length > 0) {
            chunk.embedding = vec;
            this.embeddingCache[chunk.contentHash] = vec;
          }
        })
      );
      this.saveCache();
      this.initialized = true;
    } catch (err) {
      log.warn("rag_embedding_fallback", `Embedding warm-up skipped; lexical scoring in use: ${errMessage(err)}`);
    }
  }

  resetDebriefChunks() {
    this.loadKnowledgeFiles();
    this.initialized = false;
  }

  async addUploadedManualChunks(input: {
    docId: string;
    title: string;
    machineIds?: string[];
    pages: Array<{ page: number; text: string }>;
  }): Promise<ManualChunk[]> {
    const cleanDocId = input.docId.trim().toUpperCase() || "UPLOADED-MANUAL";
    const machineIds =
      input.machineIds && input.machineIds.length > 0
        ? input.machineIds.map((m) => m.trim().toUpperCase()).filter(Boolean)
        : ["ALL"];

    // Replace existing uploaded manual with same docId
    this.chunks = this.chunks.filter(
      (c) => !(c.source === "uploaded" && c.doc_id === cleanDocId)
    );

    const added: ManualChunk[] = [];
    const limitedPages = input.pages.slice(0, 30);

    for (const p of limitedPages) {
      const cleanText = p.text.trim();
      if (!cleanText) continue;

      const alarmMatches = new Set<string>();
      const explicitLine = /^Alarms:\s*(.+)$/m.exec(cleanText);
      if (explicitLine) {
        explicitLine[1]
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean)
          .forEach((a) => alarmMatches.add(a));
      }
      const inlineRegex = /\b(?:alarm\s*(?:code)?\s*[:#-]?\s*)(\d{3,4})\b/gi;
      let am: RegExpExecArray | null;
      while ((am = inlineRegex.exec(cleanText)) !== null) {
        alarmMatches.add(am[1]);
      }

      // Split oversized page text into <= 1600-char subchunks while keeping exact page number
      const subChunks: string[] = [];
      if (cleanText.length <= 1600) {
        subChunks.push(cleanText);
      } else {
        let buf = "";
        for (const line of cleanText.split(/\r?\n/)) {
          if (buf.length + line.length + 1 > 1600 && buf.trim()) {
            subChunks.push(buf.trim());
            buf = "";
          }
          buf += (buf ? "\n" : "") + line;
        }
        if (buf.trim()) subChunks.push(buf.trim());
      }

      for (let idx = 0; idx < subChunks.length; idx++) {
        const chunkText = subChunks[idx];
        const contentHash = sha256(`${cleanDocId}:${p.page}:${idx}:${chunkText}`);
        const chunk: ManualChunk = {
          id: `${cleanDocId}-p${p.page}-c${idx}`,
          doc_id: cleanDocId,
          title: input.title || cleanDocId,
          page: p.page,
          machine_ids: machineIds,
          alarm_codes: Array.from(alarmMatches),
          source: "uploaded",
          text: chunkText,
          contentHash,
          embedding: this.embeddingCache[contentHash],
        };

        if (!chunk.embedding && process.env.GEMINI_API_KEY) {
          try {
            const ai = getGenAI();
            const res = await ai.models.embedContent({
              model: CONFIG.embedModel,
              contents: `${chunk.title} | Machines: ${machineIds.join(",")} | Page ${p.page}\n${chunkText}`,
            });
            const vec = res.embeddings?.[0]?.values;
            if (vec && vec.length > 0) {
              chunk.embedding = vec;
              this.embeddingCache[contentHash] = vec;
            }
          } catch {
            // Keep lexical fallback if embedding call fails
          }
        }

        this.chunks.push(chunk);
        added.push(chunk);
      }
    }

    if (added.some((c) => c.embedding)) {
      this.saveCache();
    }
    this.saveUploadedChunks();
    return added;
  }

  async addDebriefChunk(input: {
    debrief_id: string;
    machine_id: string;
    alarm_code: string;
    text: string;
  }): Promise<ManualChunk> {
    const pageNum = this.chunks.filter((c) => c.source === "debrief").length + 1;
    const contentHash = sha256(`${input.debrief_id}:${input.text}`);
    const chunk: ManualChunk = {
      id: input.debrief_id,
      doc_id: "TECHNICIAN-DEBRIEF",
      title: `Technician Note (${input.machine_id})`,
      page: pageNum,
      machine_ids: [input.machine_id.toUpperCase()],
      alarm_codes: input.alarm_code ? [input.alarm_code.trim()] : [],
      source: "debrief",
      text: input.text,
      contentHash,
    };

    if (process.env.GEMINI_API_KEY) {
      try {
        const ai = getGenAI();
        const res = await ai.models.embedContent({
          model: CONFIG.embedModel,
          contents: input.text,
        });
        const vec = res.embeddings?.[0]?.values;
        if (vec && vec.length > 0) {
          chunk.embedding = vec;
          this.embeddingCache[contentHash] = vec;
          this.saveCache();
        }
      } catch {
        // Keep lexical fallback if embedding call fails
      }
    }

    this.chunks.push(chunk);
    return chunk;
  }

  async search(
    query: string,
    machineId?: string,
    alarmCode?: string,
    k = 3
  ): Promise<SearchResult> {
    const start = Date.now();
    await this.ensureEmbeddings();

    const normMachine = machineId?.trim().toUpperCase();
    const normAlarm = alarmCode?.trim();
    let queryVec: number[] | null = null;
    let usedEmbeddings = false;

    // Latency: an exact alarm code already pins the right pages (alarm boost + lexical), so skip the
    // ~300-400 ms embedding round trip for those queries; other queries reuse cached embeddings.
    const alarmCodeKnown =
      Boolean(normAlarm && this.chunks.some((c) => c.alarm_codes.includes(normAlarm))) ||
      this.chunks.some((c) => c.alarm_codes.some((code) => query.includes(code)));
    if (!alarmCodeKnown && process.env.GEMINI_API_KEY && this.chunks.some((c) => c.embedding?.length)) {
      const cacheKey = query.trim().toLowerCase();
      const cached = this.queryEmbeddingCache.get(cacheKey);
      if (cached) {
        queryVec = cached;
        usedEmbeddings = true;
      } else {
        try {
          const ai = getGenAI();
          const res = await ai.models.embedContent({
            model: CONFIG.embedModel,
            contents: query,
          });
          const vec = res.embeddings?.[0]?.values;
          if (vec && vec.length > 0) {
            queryVec = vec;
            usedEmbeddings = true;
            if (this.queryEmbeddingCache.size > 200) this.queryEmbeddingCache.clear();
            this.queryEmbeddingCache.set(cacheKey, vec);
          }
        } catch {
          // Fallback to lexical scoring
        }
      }
    }

    const candidates = this.chunks.filter((chunk) => {
      if (!normMachine || normMachine === "ALL") return true;
      return chunk.machine_ids.includes("ALL") || chunk.machine_ids.includes(normMachine);
    });

    const scored = candidates.map((chunk) => {
      const lex = lexicalScore(query, chunk);
      const sem = queryVec && chunk.embedding ? Math.max(0, cosineSimilarity(queryVec, chunk.embedding)) : 0;
      let baseScore = usedEmbeddings ? sem * 0.65 + lex * 0.35 : lex;

      // Exact alarm code boost
      const alarmMatched =
        (normAlarm && chunk.alarm_codes.includes(normAlarm)) ||
        chunk.alarm_codes.some((code) => query.includes(code));
      if (alarmMatched) {
        baseScore += 0.28;
      }
      // Slight boost for technician debriefs when alarm matches so newly learned tips surface
      if (chunk.source === "debrief" && alarmMatched) {
        baseScore += 0.08;
      }

      return {
        chunk,
        score: Number(Math.min(0.99, baseScore).toFixed(3)),
        // Rank on the unclamped score: several pages can saturate the 0.99 display cap,
        // and the alarm-code page must still win over a generic overview page.
        // Manual pages for the exact alarm rank first (page-cited OEM procedure), technician notes next.
        rawScore: baseScore + (chunk.source === "manual" && alarmMatched ? 0.1 : 0),
        lex,
        alarmMatched,
      };
    });

    scored.sort((a, b) => b.rawScore - a.rawScore);
    const top = scored.slice(0, k);
    const best = top[0];

    // Strict grounding threshold: reject out-of-domain questions like "best coolant brand"
    const hasRelevantHit =
      best &&
      ((best.score >= 0.45 && (best.lex >= 0.15 || best.alarmMatched)) ||
        best.alarmMatched);

    const searchLatencyMs = Date.now() - start;

    if (!hasRelevantHit) {
      return {
        status: "no_match",
        hits: [],
        searchLatencyMs,
        usedEmbeddings,
      };
    }

    return {
      status: "ok",
      hits: top
        .filter((item) => item.score >= 0.32)
        .map((item) => ({
          doc_id: item.chunk.doc_id,
          page: item.chunk.page,
          score: item.score,
          text: trimWords(item.chunk.text, 195),
          source: item.chunk.source,
          machine_ids: item.chunk.machine_ids,
          alarm_codes: item.chunk.alarm_codes,
        })),
      searchLatencyMs,
      usedEmbeddings,
    };
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  getKnowledgeStats() {
    const manualDocs = new Set<string>();
    const debriefDocs = new Set<string>();
    const uploadedDocs = new Set<string>();
    let manualChunks = 0;
    let debriefChunks = 0;
    let uploadedChunks = 0;
    for (const c of this.chunks) {
      if (c.source === "debrief") {
        debriefChunks++;
        debriefDocs.add(c.id);
      } else if (c.source === "uploaded") {
        uploadedChunks++;
        uploadedDocs.add(c.doc_id);
        manualDocs.add(c.doc_id);
      } else {
        manualChunks++;
        manualDocs.add(c.doc_id);
      }
    }
    return {
      totalChunks: this.chunks.length,
      manualChunks: manualChunks + uploadedChunks,
      debriefChunks,
      uploadedChunks,
      manualCount: manualDocs.size,
      debriefCount: debriefDocs.size,
      uploadedCount: uploadedDocs.size,
    };
  }

  listKnowledgeDocs() {
    const map = new Map<
      string,
      {
        doc_id: string;
        title: string;
        source: "manual" | "debrief" | "uploaded";
        pages: Set<number>;
        chunkCount: number;
        machine_ids: Set<string>;
      }
    >();

    for (const c of this.chunks) {
      if (c.source === "debrief") continue;
      let entry = map.get(c.doc_id);
      if (!entry) {
        entry = {
          doc_id: c.doc_id,
          title: c.title,
          source: c.source,
          pages: new Set<number>(),
          chunkCount: 0,
          machine_ids: new Set<string>(),
        };
        map.set(c.doc_id, entry);
      }
      entry.pages.add(c.page);
      entry.chunkCount++;
      c.machine_ids.forEach((m) => entry!.machine_ids.add(m));
    }

    return Array.from(map.values()).map((d) => ({
      doc_id: d.doc_id,
      title: d.title,
      source: d.source,
      pageCount: d.pages.size,
      chunkCount: d.chunkCount,
      machine_ids: Array.from(d.machine_ids),
    }));
  }

  getChunkByDocPage(docId: string, page: number): SearchHit | null {
    const hit = this.chunks.find(
      (c) => c.doc_id.toUpperCase() === docId.trim().toUpperCase() && c.page === page
    );
    if (!hit) return null;
    return {
      doc_id: hit.doc_id,
      page: hit.page,
      score: 1,
      text: hit.text,
      source: hit.source,
      machine_ids: hit.machine_ids,
      alarm_codes: hit.alarm_codes,
    };
  }
}

export const ragEngine = new RagEngine();
