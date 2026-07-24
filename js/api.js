// api.js — ISOLATED Chatbase client.
// ---------------------------------------------------------------------------
// This is the ONLY file that knows how to talk to Chatbase. Everything the rest
// of the app does goes through ask()/judge(). If the API shape turns out to be
// different from what the (thin) docs implied, this is the single file to fix.
//
// READ-AND-JUDGE ONLY: there is deliberately no method here that writes to,
// trains, or edits the agent. This client can send a message and read the
// reply. That is all it can do — by construction, not just by convention.
//
// PRIVACY: apiKey + agentId are passed in from settings.js (which reads them
// from localStorage). They are never stored in this module, never logged in
// full, and only ever leave the browser as an HTTPS request to CHATBASE_ENDPOINT.
// ---------------------------------------------------------------------------

// --- VERIFICATION RESULTS (Phase 2, confirmed live against the real API) ------
//
// [V1] CORS ...... ✅ CONFIRMED. Endpoint returns Access-Control-Allow-Origin: *
//      and allows the Authorization header. Direct browser calls work from any
//      static origin (GitHub Pages). No proxy needed.
// [V2] SHAPE ..... ✅ CONFIRMED. Answer is in `text`. This agent returns NO
//      sources/citations array — extractSources() correctly yields []. We still
//      pull sources defensively in case another agent returns them.
// [V3] STREAM .... ✅ CONFIRMED. stream:false returns clean JSON, not SSE.
// [V4] AGENT ID .. ✅ `chatbotId` accepted; round-trip succeeded. Auth errors
//      come back as JSON { "message": "Invalid API Key" } with HTTP 401.
// [V4b] JUDGE .... ✅ CONFIRMED. Apollo respects injected reference material when
//      the judge is framed as a GRADER ("use this reference as the sole source of
//      truth"). judge.js relies on that framing.
// ---------------------------------------------------------------------------

export const CHATBASE_ENDPOINT = "https://www.chatbase.co/api/v1/chat";

// The body key that carries the agent/bot ID. [V4] — change here if wrong.
const AGENT_ID_FIELD = "chatbotId";

// Answer text field names to try, in order of preference. [V2]
const ANSWER_FIELDS = ["text", "message", "answer", "response", "content"];

// Source/citation field names to try, in order. [V2] — pulled defensively.
const SOURCE_FIELDS = ["sources", "citations", "references", "documents", "chunks"];

/**
 * Low-level single call to Chatbase. Returns a normalized result object AND the
 * untouched raw payload so callers (and the verification harness) can inspect
 * everything. Never throws for HTTP errors — returns { ok:false, ... } instead —
 * so the runner can decide about retry/backoff. Only throws for programmer error
 * (missing config).
 *
 * @param {object}   cfg          { apiKey, agentId }
 * @param {Array}    messages     [{ role, content }, ...]
 * @param {object}   [opts]       { temperature=0, signal }
 * @returns {Promise<{ok, status, text, sources, raw, rawText, error, corsSuspected, sse}>}
 */
export async function sendMessage(cfg, messages, opts = {}) {
  if (!cfg || !cfg.apiKey || !cfg.agentId) {
    throw new Error("api.sendMessage: apiKey and agentId are required (set them in Settings).");
  }
  const { temperature = 0, signal } = opts;

  const body = {
    messages,
    [AGENT_ID_FIELD]: cfg.agentId,
    stream: false,          // [V3] we never want SSE here
    temperature,
  };

  let res;
  try {
    res = await fetch(CHATBASE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // A CORS block, a DNS failure, or an offline network all surface here as a
    // TypeError with no response object. We can't tell them apart perfectly from
    // JS, but flag CORS as the likely cause so the harness can say so. [V1]
    return {
      ok: false,
      status: 0,
      text: "",
      sources: [],
      raw: null,
      rawText: "",
      error: `Network/fetch failed: ${err && err.message ? err.message : err}`,
      corsSuspected: isLikelyCorsError(err),
      sse: false,
    };
  }

  const rawText = await res.text();
  const sse = detectSseBody(rawText);

  let raw = null;
  let parseError = null;
  try {
    raw = JSON.parse(rawText);
  } catch (e) {
    parseError = e;
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      text: "",
      sources: [],
      raw,
      rawText,
      error: `HTTP ${res.status} ${res.statusText}${raw ? ": " + safeShort(rawText) : ""}`,
      corsSuspected: false, // we got a response, so CORS allowed it through
      sse,
    };
  }

  if (parseError) {
    return {
      ok: false,
      status: res.status,
      text: "",
      sources: [],
      raw: null,
      rawText,
      error: sse
        ? "Response looks like an SSE stream, not JSON (stream:false may not be honored). [V3]"
        : `Could not parse JSON: ${parseError.message}`,
      corsSuspected: false,
      sse,
    };
  }

  return {
    ok: true,
    status: res.status,
    text: extractAnswer(raw),
    sources: extractSources(raw),
    raw,
    rawText,
    error: null,
    corsSuspected: false,
    sse,
  };
}

/** Ask the Apollo agent one question. */
export function ask(cfg, question, opts = {}) {
  return sendMessage(cfg, [{ role: "user", content: question }], opts);
}

/**
 * Judge call. Same transport as ask(), different intent — we pass a fully-formed
 * judge prompt as a single user message. judge.js owns the prompt text; this just
 * carries it. Kept separate so the judge can later use a different model/config
 * without touching the runner.
 */
export function judge(cfg, judgePrompt, opts = {}) {
  return sendMessage(cfg, [{ role: "user", content: judgePrompt }], opts);
}

// --- conversation logs (for mining real questions) -------------------------
// GET /api/v1/get-conversations — verified to EXIST (returns 401 not 404 with a
// bad key). The exact JSON shape + pagination are UNCONFIRMED until a real-key
// call; extractConversationMessages() pulls user questions defensively so a shape
// surprise degrades gracefully instead of breaking. Read-only: fetches logs, never
// writes.
const CONVERSATIONS_ENDPOINT = "https://www.chatbase.co/api/v1/get-conversations";

/**
 * Fetch recent conversations for the agent.
 * @param {object} cfg   { apiKey, agentId }
 * @param {object} [q]   { startDate:'YYYY-MM-DD', endDate:'YYYY-MM-DD', page, size }
 * @returns {Promise<{ok,status,conversations,raw,rawText,error}>}
 */
export async function getConversations(cfg, q = {}) {
  if (!cfg || !cfg.apiKey || !cfg.agentId) {
    throw new Error("api.getConversations: apiKey and agentId are required.");
  }
  const params = new URLSearchParams({ chatbotId: cfg.agentId });
  if (q.startDate) params.set("startDate", q.startDate);
  if (q.endDate) params.set("endDate", q.endDate);
  if (q.page != null) params.set("page", String(q.page));
  if (q.size != null) params.set("size", String(q.size));
  const url = `${CONVERSATIONS_ENDPOINT}?${params.toString()}`;

  let res;
  try {
    res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${cfg.apiKey}` }, signal: q.signal });
  } catch (err) {
    return { ok: false, status: 0, conversations: [], raw: null, rawText: "",
      error: `Network/fetch failed: ${err?.message || err}`, corsSuspected: isLikelyCorsError(err) };
  }
  const rawText = await res.text();
  let raw = null;
  try { raw = JSON.parse(rawText); } catch { /* leave raw null */ }

  if (!res.ok) {
    return { ok: false, status: res.status, conversations: [], raw, rawText,
      error: `HTTP ${res.status}${raw ? ": " + safeShort(rawText) : ""}` };
  }
  return { ok: true, status: res.status, conversations: extractConversations(raw), raw, rawText, error: null };
}

// Chatbase has returned conversations under a few possible keys over time.
function extractConversations(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  for (const f of ["data", "conversations", "results", "items"]) {
    if (Array.isArray(raw[f])) return raw[f];
  }
  return [];
}

/**
 * Pull just the USER questions out of a conversations payload, defensively across
 * shape variations (messages[], history[], role user/assistant, etc.).
 * @returns {string[]}
 */
export function extractConversationMessages(conversations) {
  return extractUserTurns(conversations).map((t) => t.question);
}

// Clean a raw Slack message into a question: strip the leading ", " @-mention
// artifact and collapse whitespace.
function cleanQuestion(s) {
  return String(s || "")
    .replace(/^[\s,;:>-]+/, "")   // leading punctuation/mention artifact
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Richer extraction for question mining: each user turn plus the score Apollo
 * gave the answer that followed it (its own retrieval confidence — low often
 * means Apollo struggled). Also flags turns that carried an attachment.
 * @returns {Array<{question, apolloScore:(number|null), when:(string|null), hadAttachment:boolean}>}
 */
export function extractUserTurns(conversations) {
  const out = [];
  for (const c of conversations || []) {
    const msgs = c?.messages || c?.history || c?.conversation || c?.chats || [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const role = (m?.role || m?.from || m?.sender || "").toString().toLowerCase();
      const isUser = role.includes("user") || role.includes("human");
      if (!isUser) continue;
      const raw = m?.content ?? m?.text ?? m?.message ?? m?.query ?? "";
      const question = cleanQuestion(raw);
      if (!question) continue;
      // The following assistant turn's score = Apollo's confidence in its answer.
      const next = msgs[i + 1];
      const nextIsAssistant = (next?.role || "").toString().toLowerCase().includes("assistant");
      out.push({
        question,
        apolloScore: nextIsAssistant && typeof next.score === "number" ? next.score : null,
        when: m?.createdAt || null,
        hadAttachment: Array.isArray(m?.attachments) && m.attachments.length > 0,
      });
    }
  }
  return out;
}

// --- defensive extractors -------------------------------------------------

function extractAnswer(raw) {
  if (!raw || typeof raw !== "object") return "";
  for (const f of ANSWER_FIELDS) {
    if (typeof raw[f] === "string" && raw[f].trim()) return raw[f];
  }
  // Some chat APIs nest the reply under choices[0].message.content — try it.
  const nested = raw?.choices?.[0]?.message?.content;
  if (typeof nested === "string" && nested.trim()) return nested;
  return "";
}

function extractSources(raw) {
  if (!raw || typeof raw !== "object") return [];
  for (const f of SOURCE_FIELDS) {
    if (Array.isArray(raw[f]) && raw[f].length) return raw[f];
  }
  return [];
}

// --- diagnostics used by the verification harness -------------------------

/** Heuristic: was a failed fetch likely a CORS block vs. a real network outage? */
export function isLikelyCorsError(err) {
  // Browsers deliberately hide CORS details from JS; a blocked request throws a
  // generic TypeError ("Failed to fetch" / "Load failed" / "NetworkError").
  // navigator.onLine lets us distinguish "browser is offline" from "browser is
  // online but the request was blocked" — the latter strongly implies CORS.
  const online = typeof navigator === "undefined" ? true : navigator.onLine;
  const msg = (err && err.message ? err.message : "").toLowerCase();
  const looksLikeFetchBlock =
    err instanceof TypeError ||
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("networkerror");
  return online && looksLikeFetchBlock;
}

/** Does the body look like Server-Sent Events rather than JSON? [V3] */
export function detectSseBody(rawText) {
  if (typeof rawText !== "string") return false;
  const head = rawText.slice(0, 200).trimStart();
  return head.startsWith("data:") || head.startsWith("event:");
}

function safeShort(s, n = 300) {
  if (typeof s !== "string") return "";
  return s.length > n ? s.slice(0, n) + "…" : s;
}
