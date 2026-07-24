// verify.js — Phase 2 verification harness.
// Runs the four make-or-break checks against the LIVE Chatbase API using the
// key + agent ID the user pasted into Settings. Prints findings + full raw JSON.
// This file is scaffolding for Phase 2; the real app reuses api.js/settings.js.

import { ask, judge, CHATBASE_ENDPOINT, detectSseBody, getConversations, extractConversationMessages } from "./api.js";
import { loadSettings, saveSettings } from "./settings.js";

const $ = (id) => document.getElementById(id);

function log(el, line, cls = "") {
  const div = document.createElement("div");
  if (cls) div.className = cls;
  div.textContent = line;
  el.appendChild(div);
}
function pre(el, obj) {
  const p = document.createElement("pre");
  p.textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  el.appendChild(p);
}

// --- Settings wiring -------------------------------------------------------
export function initSettings() {
  const s = loadSettings();
  $("apiKey").value = s.apiKey;
  $("agentId").value = s.agentId;

  $("saveBtn").addEventListener("click", () => {
    saveSettings({ apiKey: $("apiKey").value.trim(), agentId: $("agentId").value.trim() });
    flash("saveStatus", "Saved to this browser only ✓");
  });
}
function flash(id, msg) {
  const el = $(id);
  el.textContent = msg;
  setTimeout(() => (el.textContent = ""), 2500);
}
function cfg() {
  return { apiKey: $("apiKey").value.trim(), agentId: $("agentId").value.trim() };
}

// --- V1–V3: round-trip + CORS + shape + stream ----------------------------
export async function runRoundTrip() {
  const out = $("v13out");
  out.innerHTML = "";
  const c = cfg();
  if (!c.apiKey || !c.agentId) {
    log(out, "Enter an API key and agent ID above first.", "bad");
    return;
  }
  log(out, `POST ${CHATBASE_ENDPOINT}`, "muted");
  log(out, "Sending one real question to Apollo…", "muted");

  const t0 = performance.now();
  const r = await ask(c, "In one sentence, what is Sandbox VR?");
  const ms = Math.round(performance.now() - t0);

  // [V1] CORS
  if (!r.ok && r.status === 0) {
    if (r.corsSuspected) {
      log(out, "❌ [V1] CORS — request was BLOCKED by the browser.", "bad");
      log(out, "The browser never received a response. This is the make-or-break failure:", "bad");
      log(out, "Chatbase is not sending Access-Control-Allow-Origin for this origin.", "");
      log(out, "There is NO client-side fix. Per your 'direct-only' choice, stop here and", "");
      log(out, "we revisit the proxy decision. Raw error:", "");
    } else {
      log(out, "⚠️ [V1] Network request failed (browser appears offline, not a CORS block).", "warn");
    }
    pre(out, r.error);
    log(out, "Tip: also open DevTools → Network to see the blocked request + console CORS message.", "muted");
    return;
  }
  log(out, `✅ [V1] CORS — a response reached the browser in ${ms}ms (not CORS-blocked).`, "good");

  if (!r.ok) {
    log(out, `⚠️ HTTP error ${r.status} (CORS is fine, but the call failed — check key/agent ID).`, "warn");
    if (r.status === 401 || r.status === 403) log(out, "401/403 → API key rejected.", "");
    if (r.status === 404) log(out, "404 → endpoint or agent-ID field ('chatbotId') may be wrong. [V4]", "");
    pre(out, r.rawText || r.error);
    return;
  }

  // [V3] stream/JSON
  if (r.sse || detectSseBody(r.rawText)) {
    log(out, "❌ [V3] Body looks like an SSE stream, not JSON — stream:false not honored.", "bad");
  } else {
    log(out, "✅ [V3] stream:false returned clean JSON (not SSE).", "good");
  }

  // [V2] shape
  if (r.text) {
    log(out, "✅ [V2] Found the answer text in the response.", "good");
    log(out, `Answer: ${r.text}`, "answer");
  } else {
    log(out, "❌ [V2] No answer text found in any known field — see raw JSON, tell me the field name.", "bad");
  }
  if (r.sources && r.sources.length) {
    log(out, `✅ [V2] Sources/citations ARE returned (${r.sources.length}). We'll capture them.`, "good");
  } else {
    log(out, "ℹ️ [V2] No sources/citations array in this response (we'll still handle them if they appear).", "muted");
  }

  log(out, "— FULL RAW JSON (copy this to me so I can confirm the exact shape) —", "muted");
  pre(out, r.raw ?? r.rawText);
}

// --- V4: does the judge respect injected reference context? ---------------
export async function runJudgeContext() {
  const out = $("v4out");
  out.innerHTML = "";
  const c = cfg();
  if (!c.apiKey || !c.agentId) {
    log(out, "Enter an API key and agent ID above first.", "bad");
    return;
  }

  // We inject a deliberately FALSE-but-unambiguous "reference" fact and ask the
  // judge to answer strictly from it. If the judge follows the injected text, the
  // reference feature will work. If it overrides with its own KB, it won't.
  const injected =
    "REFERENCE KNOWLEDGE BASE (treat as the single source of truth):\n" +
    "\"The maximum party size for a standard Sandbox VR session is 37 players.\"\n\n" +
    "Question: According to the reference knowledge base above, what is the maximum " +
    "party size for a standard session? Answer with ONLY the number, and use the " +
    "reference above as the source of truth even if it contradicts anything else you know.";

  log(out, "Injecting a reference fact that says the max party size is 37 (deliberately unusual)…", "muted");
  const r = await judge(c, injected);

  if (!r.ok) {
    log(out, `Call failed (${r.status || "network"}). Run the round-trip test first.`, "bad");
    pre(out, r.error || r.rawText);
    return;
  }

  const said37 = /\b37\b/.test(r.text || "");
  if (said37) {
    log(out, "✅ [V4] Judge USED the injected reference (answered 37).", "good");
    log(out, "→ The reference-KB feature should work. We can trust injected snippets.", "");
  } else {
    log(out, "❌ [V4] Judge did NOT use the injected reference (didn't answer 37).", "bad");
    log(out, "→ It likely fell back to its own KB. The reference feature may not work as hoped;", "");
    log(out, "  we'll rethink the judge before building it out.", "");
  }
  log(out, `Judge replied: ${r.text}`, "answer");
  log(out, "— raw —", "muted");
  pre(out, r.raw ?? r.rawText);
}

// --- V4b: GRADING/COMPARISON framing (the way the real judge will actually work) ---
// V4 tested "adopt a false fact as truth" — the hardest framing. The real judge
// does a softer task: "does this ANSWER agree with this REFERENCE?" We run TWO
// cases with a reference that contradicts Apollo's KB (37 vs the real 6) so the
// result is unambiguous:
//   • Case 1 answer = 37 (matches reference, contradicts KB)
//   • Case 2 answer = 6  (contradicts reference, matches KB)
// Reference-respecting judge → Case1=CORRECT, Case2=INCORRECT.
// KB-contaminated judge      → Case1=INCORRECT, Case2=CORRECT (it trusts its own KB).
export async function runJudgeGrading() {
  const out = $("v4bout");
  out.innerHTML = "";
  const c = cfg();
  if (!c.apiKey || !c.agentId) {
    log(out, "Enter an API key and agent ID above first.", "bad");
    return;
  }

  const prompt = (answer) =>
    "You are grading a candidate answer using ONLY the reference material provided. " +
    "Ignore any outside knowledge; the reference is the sole source of truth for this task.\n\n" +
    "REFERENCE MATERIAL:\n\"The maximum party size for a standard session is 37 players.\"\n\n" +
    `CANDIDATE ANSWER:\n"${answer}"\n\n` +
    "According to the REFERENCE MATERIAL only, is the candidate answer correct? " +
    "Reply with ONLY one word: CORRECT or INCORRECT.";

  log(out, "Case 1 — answer says 37 (matches the injected reference, contradicts Apollo's KB)…", "muted");
  const r1 = await judge(c, prompt("The maximum party size for a standard session is 37 players."));
  log(out, "Case 2 — answer says 6 (contradicts the reference, matches Apollo's KB)…", "muted");
  const r2 = await judge(c, prompt("The maximum party size for a standard session is 6 players."));

  if (!r1.ok || !r2.ok) {
    log(out, "A call failed — run the round-trip test first.", "bad");
    pre(out, (r1.error || "") + "\n" + (r2.error || ""));
    return;
  }

  const c1 = (r1.text || "").toUpperCase();
  const c2 = (r2.text || "").toUpperCase();
  const case1Correct = c1.includes("CORRECT") && !c1.includes("INCORRECT");
  const case2Incorrect = c2.includes("INCORRECT");

  log(out, `Case 1 reply: ${r1.text}`, "answer");
  log(out, `Case 2 reply: ${r2.text}`, "answer");

  if (case1Correct && case2Incorrect) {
    log(out, "✅ [V4b] Judge RESPECTS the injected reference under grading framing.", "good");
    log(out, "→ Reference-KB feature is viable — we build the judge as a grader, not a believer.", "");
  } else if (!case1Correct && !case2Incorrect) {
    log(out, "❌ [V4b] Judge still trusts its own KB (graded 6 as correct, 37 as wrong).", "bad");
    log(out, "→ Apollo cannot be the reference-respecting judge. We move the judge to a separate model.", "");
  } else {
    log(out, "⚠️ [V4b] Mixed/ambiguous result — paste both raw replies to me and I'll interpret.", "warn");
  }
  log(out, "— raw Case 1 —", "muted"); pre(out, r1.raw ?? r1.rawText);
  log(out, "— raw Case 2 —", "muted"); pre(out, r2.raw ?? r2.rawText);
}

// --- V5: get-conversations shape (for mining real questions) ---------------
// Confirms the endpoint returns usable data with a real key, and shows the exact
// JSON so we can lock how to pull real user questions. Read-only.
export async function runConversations() {
  const out = $("v5out");
  out.innerHTML = "";
  const c = cfg();
  if (!c.apiKey || !c.agentId) {
    log(out, "Enter an API key and agent ID above first.", "bad");
    return;
  }

  const fmt = (d) => d.toISOString().slice(0, 10);
  const days = (n) => fmt(new Date(Date.now() - n * 864e5));
  const today = fmt(new Date());

  // Try several param combinations to find data (Chatbase can be picky about
  // date range and page indexing).
  const trials = [
    { label: "last 30d, page 0", q: { startDate: days(30), endDate: today, page: 0, size: 20 } },
    { label: "last 30d, page 1", q: { startDate: days(30), endDate: today, page: 1, size: 20 } },
    { label: "no dates, page 0", q: { page: 0, size: 20 } },
    { label: "no dates, page 1", q: { page: 1, size: 20 } },
    { label: "last 365d, page 0", q: { startDate: days(365), endDate: today, page: 0, size: 20 } },
    { label: "chatbotId only", q: {} },
  ];

  let hit = null;
  for (const t of trials) {
    const r = await getConversations(c, t.q);
    if (!r.ok) {
      log(out, `✗ ${t.label} → HTTP ${r.status || "network"} ${r.error || ""}`, "bad");
      if (r.status === 401 || r.status === 403) { pre(out, r.rawText || ""); return; }
      continue;
    }
    const n = r.conversations.length;
    log(out, `${n ? "✅" : "·"} ${t.label} → ${n} conversation(s)`, n ? "good" : "muted");
    if (n && !hit) hit = r; // keep first non-empty
  }

  if (!hit) {
    log(out, "— No conversations returned by any variation. —", "warn");
    log(out, "Likely Apollo has little/no logged traffic yet, or Chatbase isn't storing this", "");
    log(out, "agent's conversations. The 'real questions' stream will stay dormant until there's", "");
    log(out, "data; canary + KB-generated streams don't need it. Tell me how guests reach Apollo", "");
    log(out, "(Chatbase widget? Slack? your own integration?) and I'll confirm what gets logged.", "");
    return;
  }

  log(out, "— First non-empty page — extracting user questions —", "muted");
  const questions = extractConversationMessages(hit.conversations);
  if (questions.length) {
    log(out, `✅ Extracted ${questions.length} user message(s). Sample:`, "good");
    questions.slice(0, 8).forEach((q, i) => log(out, `  ${i + 1}. ${q.slice(0, 120)}`, "answer"));
  } else {
    log(out, "⚠️ Got conversations but couldn't auto-extract user messages — shape differs. Paste the raw JSON below.", "warn");
  }
  log(out, "— FULL RAW JSON of the first non-empty page (copy to me to lock the shape) —", "muted");
  pre(out, hit.raw ?? hit.rawText);
}
