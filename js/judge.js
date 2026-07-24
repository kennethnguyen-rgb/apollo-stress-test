// judge.js — the heart of the tool.
// ---------------------------------------------------------------------------
// Judges one Apollo answer and returns a structured verdict. We judge with a
// SECOND Chatbase call, framed as a GRADER (verified in Phase 2 as V4b: Apollo
// respects injected reference material under this framing).
//
// KNOWN LIMITATION (circularity): the judge shares Apollo's knowledge base. Where
// a reference snippet is available, the judge grades against it and can catch
// KB-is-wrong errors. Where NO reference is available, the judge falls back on
// Apollo's own KB + general reasoning and CANNOT catch an error that stems from
// the KB itself — so confidence is capped and the verdict is labeled as
// reasoning-based. This is surfaced in the UI and the report.
// ---------------------------------------------------------------------------

import { judge as apiJudge } from "./api.js";

const VERDICTS = ["Correct", "Likely Incorrect", "Uncertain"];
const CONFIDENCES = ["High", "Medium", "Low"];

/** Build the judge prompt. Grader framing when reference snippets are present. */
export function buildJudgePrompt({ question, answer, referenceSnippets }) {
  const hasRef = referenceSnippets && referenceSnippets.length;

  const refBlock = hasRef
    ? "REFERENCE MATERIAL (treat this as the SOLE source of truth; ignore any outside " +
      "knowledge that conflicts with it):\n" +
      referenceSnippets
        .map((s, i) => `[${i + 1}] (${s.doc}) ${s.text}`)
        .join("\n") +
      "\n\n"
    : "No reference material was provided for this question. You must judge on internal " +
      "consistency, plausibility, and general reasoning ONLY. You cannot verify against a " +
      "trusted source, so you MUST NOT use confidence \"High\" — cap it at \"Medium\" — and " +
      "your explanation must note the verdict rests on general reasoning, not a reference.\n\n";

  return (
    "You are a meticulous QA grader for a Sandbox VR store-operations support assistant. " +
    "A question was asked to the assistant and it gave an answer. Grade whether the answer " +
    "is correct.\n\n" +
    refBlock +
    `QUESTION:\n${question}\n\n` +
    `ASSISTANT'S ANSWER:\n${answer}\n\n` +
    "Respond with ONLY a JSON object, no prose, no code fences, in exactly this shape:\n" +
    '{\n' +
    '  "verdict": "Correct" | "Likely Incorrect" | "Uncertain",\n' +
    '  "confidence": "High" | "Medium" | "Low",\n' +
    '  "why": "one to three sentences explaining the judgment in plain English",\n' +
    '  "fix": "if not Correct, the specific knowledge-base change that would fix it; else empty string"\n' +
    '}\n' +
    (hasRef
      ? "Grade strictly against the REFERENCE MATERIAL above."
      : "Remember: no reference is available, so cap confidence at Medium.")
  );
}

/** Extract a JSON object from a possibly-messy model reply. */
function parseJudgeReply(text) {
  if (!text) return null;
  let t = text.trim();
  // strip code fences if present
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  // grab outermost { ... }
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return null;
  }
}

function normalizeVerdict(v) {
  if (!v) return "Uncertain";
  const s = String(v).toLowerCase();
  if (s.startsWith("correct")) return "Correct";
  if (s.includes("incorrect") || s.includes("wrong")) return "Likely Incorrect";
  return VERDICTS.includes(v) ? v : "Uncertain";
}
function normalizeConfidence(c) {
  const s = String(c || "").toLowerCase();
  if (s.startsWith("h")) return "High";
  if (s.startsWith("m")) return "Medium";
  if (s.startsWith("l")) return "Low";
  return "Low";
}

/**
 * Judge one answer.
 * @returns {Promise<{verdict, confidence, why, fix, referenceUsed, snippetsUsed, judgeRaw, error}>}
 */
export async function judgeAnswer(cfg, { question, answer, referenceSnippets }, opts = {}) {
  const hasRef = Boolean(referenceSnippets && referenceSnippets.length);
  const prompt = buildJudgePrompt({ question, answer, referenceSnippets });
  const res = await apiJudge(cfg, prompt, opts);

  if (!res.ok) {
    return {
      verdict: "Uncertain",
      confidence: "Low",
      why: `Judge call failed: ${res.error}`,
      fix: "",
      referenceUsed: hasRef,
      snippetsUsed: hasRef ? referenceSnippets.length : 0,
      judgeRaw: res.rawText || "",
      error: res.error,
    };
  }

  const parsed = parseJudgeReply(res.text);
  if (!parsed) {
    // Couldn't get structured output — degrade gracefully, keep the raw reply.
    return {
      verdict: "Uncertain",
      confidence: "Low",
      why: "Judge did not return parseable JSON. Raw reply preserved for review.",
      fix: "",
      referenceUsed: hasRef,
      snippetsUsed: hasRef ? referenceSnippets.length : 0,
      judgeRaw: res.text,
      error: null,
    };
  }

  let verdict = normalizeVerdict(parsed.verdict);
  let confidence = normalizeConfidence(parsed.confidence);
  let why = String(parsed.why || "").trim();
  const fix = verdict === "Correct" ? "" : String(parsed.fix || "").trim();

  // Enforce the no-reference confidence cap in code, not just in the prompt.
  if (!hasRef && confidence === "High") {
    confidence = "Medium";
    why = (why ? why + " " : "") + "(Confidence capped: no reference available — based on general reasoning.)";
  }

  return {
    verdict,
    confidence,
    why,
    fix,
    referenceUsed: hasRef,
    snippetsUsed: hasRef ? referenceSnippets.length : 0,
    judgeRaw: res.text,
    error: null,
  };
}

export { VERDICTS, CONFIDENCES };
