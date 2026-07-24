// questions.js — assembles a biweekly run from three streams.
// ---------------------------------------------------------------------------
//   • canary    : a fixed core set, unchanged every cycle → real trend line
//   • real      : mined from Chatbase conversation logs, cleaned + deduped +
//                 frequency-ranked, biased toward answers Apollo scored low
//   • generated : fresh questions written from the reference KB (new info)
//
// De-duplication: every question carries a normalized hash. Real/generated
// questions asked in recent runs are excluded so cycles don't repeat; the
// canary is exempt (it's supposed to repeat).
// ---------------------------------------------------------------------------

import { getConversations, extractUserTurns, ask } from "./api.js";

export const DEFAULT_MIX = { canary: 15, real: 25, generated: 10 };
const LOW_SCORE = 0.5;        // Apollo self-score below this = "struggled"
const MIN_Q_LEN = 8;

// --- normalization + hashing (for dedup) -----------------------------------

export function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function hashQuestion(s) {
  // djb2 over the normalized form → stable short base36 hash.
  const n = normalize(s);
  let h = 5381;
  for (let i = 0; i < n.length; i++) h = (((h << 5) + h) + n.charCodeAt(i)) | 0;
  return "q" + (h >>> 0).toString(36);
}

// --- lightweight category classifier (drives the per-category trend) --------

const CATEGORY_RULES = [
  ["Calibration/MoCap", /calibrat|vicon|evoke|mocap|masking|wave|origin|dead spot|tracker|strobe/],
  ["Headset/HMD", /htc|vf3|vfv|vive|headset|kiosk|ipd|ath|lens|ssvr|rom/],
  ["Props", /prop|wand|pistol|gun|gatling|trigger|brain|gauntlet|shield/],
  ["Vests/Haptics", /vest|tactsuit|bhaptics|haptic/],
  ["Silica/Software", /silica|unity|spc|streaming|health check|decoder|latency|nomad|virtualhere/],
  ["Power/Servers", /power|apc|pdu|synology|beelink|n100|ups|tripp|server|kvm|reboot|boot/],
  ["Video/DGE", /dge|video|render|selfie|photo book|trailer|recap|souvenir/],
  ["Bookings/Guest", /book|reservation|refund|cancel|gift card|waiver|height|birthday|check.?in|cash|pric/],
  ["Experiences", /deadwood|ufl|dragonfire|rebel moon|squid|dinosaur|amber sky|phobia|davy jones/],
  ["Staff/Admin", /schedul|rippling|shift|credential|mystery shop|sku|inventory|order|rma/],
];

export function classify(question) {
  const q = String(question || "").toLowerCase();
  for (const [name, re] of CATEGORY_RULES) if (re.test(q)) return name;
  return "General";
}

// --- default canary set (seeded once; user-editable in the UI) --------------
// Drawn from Apollo's real traffic + core guest-facing facts, spread across
// categories, so a regression in any fundamental shows up on the trend line.

export const SEED_CANARY = [
  "How do I calibrate a room?",
  "What is the target calibration number for Vicon cameras?",
  "How do I reset a wand prop?",
  "What do the gun prop LED colors mean?",
  "When should a battery be swapped on a headset?",
  "How do I know if a headset is in Kiosk Mode?",
  "What is the 5-10-5 power cycle rule for an HTC?",
  "What do the vest LED indicators mean?",
  "How do I pair a TactSuit Pro vest?",
  "What is the bootup sequence after a power failure?",
  "What should I do if a guest is experiencing tracking issues during their game?",
  "What is our refund policy?",
  "How much can I put onto a gift card?",
  "Do we accept cash?",
  "What is the height requirement to play?",
  "What is DGE?",
  "How do I create a dummy/test session?",
  "What are the premium weapons for Deadwood Valley?",
  "How long do we have to gear up a guest once they are signed in?",
  "What is Kiosk Mode and why does it matter?",
].map((question) => ({ question, category: classify(question) }));

// --- stream 2: mine real questions from conversation logs -------------------

/**
 * @returns {Promise<{questions:Array, meta:object}>}
 * questions: [{question, source:'real', category, freq, apolloScore}]
 */
export async function mineReal(cfg, { want = 25, excludeHashes = new Set(), maxPages = 6, prioritizeLowScore = true, onStatus, signal } = {}) {
  const meta = { pagesFetched: 0, turns: 0, unique: 0, error: null };
  let turns = [];
  for (let page = 0; page < maxPages; page++) {
    if (signal?.aborted) break;
    onStatus?.(`Mining real questions — page ${page + 1}…`);
    const r = await getConversations(cfg, { page, size: 100, signal });
    if (!r.ok) { meta.error = r.error; break; }
    meta.pagesFetched++;
    const t = extractUserTurns(r.conversations);
    turns = turns.concat(t);
    if (r.conversations.length < 100) break; // last page
  }
  meta.turns = turns.length;

  // Collapse duplicates by normalized hash; keep frequency + lowest Apollo score.
  const byHash = new Map();
  for (const t of turns) {
    const q = t.question;
    if (!q || q.length < MIN_Q_LEN || !/[a-z]/i.test(q)) continue;
    const hash = hashQuestion(q);
    const cur = byHash.get(hash);
    if (cur) {
      cur.freq++;
      if (t.apolloScore != null && (cur.apolloScore == null || t.apolloScore < cur.apolloScore)) cur.apolloScore = t.apolloScore;
    } else {
      byHash.set(hash, { question: q, hash, freq: 1, apolloScore: t.apolloScore });
    }
  }
  meta.unique = byHash.size;

  // Exclude questions asked in recent runs.
  let pool = [...byHash.values()].filter((x) => !excludeHashes.has(x.hash));

  // Rank: struggled-first (lowest score), then most-frequent.
  const struggled = (x) => x.apolloScore != null && x.apolloScore < LOW_SCORE;
  pool.sort((a, b) => {
    if (prioritizeLowScore && struggled(a) !== struggled(b)) return struggled(a) ? -1 : 1;
    if (prioritizeLowScore && struggled(a) && struggled(b)) return a.apolloScore - b.apolloScore;
    if (b.freq !== a.freq) return b.freq - a.freq;
    return (a.apolloScore ?? 1) - (b.apolloScore ?? 1);
  });

  const questions = pool.slice(0, want).map((x) => ({
    question: x.question, source: "real", category: classify(x.question),
    freq: x.freq, apolloScore: x.apolloScore, hash: x.hash,
  }));
  return { questions, meta };
}

// --- stream 3: generate fresh questions from the reference KB ---------------

/** Turn a KB section name like "_39_OPERATIONS__CLEANING..." into a category. */
function sectionCategory(name) {
  const cat = classify(name);
  return cat !== "General" ? cat : "General";
}

function parseGeneratedList(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim()) // strip numbering/bullets
    .filter((l) => l.length >= MIN_Q_LEN && /[a-z]/i.test(l))
    .filter((l) => !/^(here are|sure|okay|questions?:)/i.test(l)); // drop preamble lines
}

/**
 * @returns {Promise<{questions:Array, meta:object}>}
 * questions: [{question, source:'generated', category}]
 */
export async function generateFromKB(cfg, referenceIndex, { want = 10, excludeHashes = new Set(), onStatus, signal } = {}) {
  const meta = { sectionsUsed: 0, error: null };
  if (!referenceIndex || !referenceIndex.ready || !referenceIndex.chunks.length) {
    meta.error = "no reference KB loaded";
    return { questions: [], meta };
  }
  // Group chunks into sections and shuffle for variety each run.
  const bySection = new Map();
  for (const c of referenceIndex.chunks) {
    if (!bySection.has(c.doc)) bySection.set(c.doc, []);
    bySection.get(c.doc).push(c.text);
  }
  const sections = [...bySection.entries()]
    .map(([name, texts]) => ({ name, text: texts.join(" ").slice(0, 1500) }))
    .filter((s) => s.text.length > 120)
    .sort(() => Math.random() - 0.5);

  const perSection = 3;
  const seen = new Set(excludeHashes);
  const out = [];
  for (const sec of sections) {
    if (out.length >= want || signal?.aborted) break;
    onStatus?.(`Generating from KB — ${out.length}/${want}…`);
    const prompt =
      "You are helping quality-check a store-operations assistant for Sandbox VR. " +
      `Based ONLY on the knowledge-base excerpt below, write ${perSection} short, realistic questions ` +
      "a store staff member might ask about this topic. Vary the phrasing. " +
      "Output ONLY the questions, one per line, no numbering, no preamble.\n\n" +
      `EXCERPT (${sec.name}):\n${sec.text}`;
    const r = await ask(cfg, prompt, { temperature: 0.8, signal });
    if (!r.ok || !r.text) { meta.error = r.error || meta.error; continue; }
    meta.sectionsUsed++;
    for (const q of parseGeneratedList(r.text)) {
      const h = hashQuestion(q);
      if (seen.has(h)) continue;
      seen.add(h);
      out.push({ question: q, source: "generated", category: sectionCategory(sec.name), hash: h });
      if (out.length >= want) break;
    }
  }
  return { questions: out.slice(0, want), meta };
}

// --- assemble the whole run -------------------------------------------------

/**
 * @param {object} p
 *   cfg, referenceIndex
 *   mix              {canary, real, generated}
 *   canary           [{question, category}]  (already loaded from storage)
 *   excludeHashes    Set of recently-asked hashes
 *   prioritizeLowScore
 *   onStatus(msg)
 *   signal
 * @returns {Promise<{questions:Array, report:object}>}
 */
export async function assemble({ cfg, referenceIndex, mix = DEFAULT_MIX, canary = [], excludeHashes = new Set(), prioritizeLowScore = true, onStatus, signal }) {
  const chosen = new Set();           // hashes already placed into this run
  const questions = [];
  const report = { canary: 0, real: 0, generated: 0, notes: [] };

  // 1) Canary (always included, never deduped against history).
  for (const it of canary.slice(0, mix.canary)) {
    const h = hashQuestion(it.question);
    if (chosen.has(h)) continue;
    chosen.add(h);
    questions.push({ question: it.question, source: "canary", category: it.category || classify(it.question), hash: h });
  }
  report.canary = questions.length;
  if (!canary.length && mix.canary > 0) report.notes.push("No canary questions saved yet — add some in the core-set editor.");

  // Exclude both recent history AND anything already chosen this run.
  const exclude = new Set([...excludeHashes, ...chosen]);

  // 2) Real.
  if (mix.real > 0) {
    const { questions: real, meta } = await mineReal(cfg, { want: mix.real, excludeHashes: exclude, prioritizeLowScore, onStatus, signal });
    real.forEach((q) => { if (!chosen.has(q.hash)) { chosen.add(q.hash); exclude.add(q.hash); questions.push(q); } });
    report.real = real.length;
    if (meta.error) report.notes.push(`Real-question mining: ${meta.error}`);
    if (real.length < mix.real) report.notes.push(`Only ${real.length}/${mix.real} fresh real questions available (rest were recently tested or logs are thin).`);
  }

  // 3) Generated from KB.
  if (mix.generated > 0) {
    const { questions: gen, meta } = await generateFromKB(cfg, referenceIndex, { want: mix.generated, excludeHashes: exclude, onStatus, signal });
    gen.forEach((q) => { if (!chosen.has(q.hash)) { chosen.add(q.hash); questions.push(q); } });
    report.generated = gen.length;
    if (meta.error) report.notes.push(`KB generation: ${meta.error}`);
    if (gen.length < mix.generated) report.notes.push(`Only ${gen.length}/${mix.generated} generated questions (need a reference KB loaded for this stream).`);
  }

  return { questions, report };
}
