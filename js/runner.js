// runner.js — orchestrates a run.
// ---------------------------------------------------------------------------
// For each question: ask Apollo (with retry/backoff), retrieve reference snippets,
// judge (with retry/backoff), persist the result IMMEDIATELY, and emit progress.
// A single failed call never aborts the run or loses prior results — the failure
// is recorded on that one result and the run continues.
// ---------------------------------------------------------------------------

import { ask } from "./api.js";
import { judgeAnswer } from "./judge.js";
import { retrieve } from "./reference.js";
import { saveResult, updateRun, newId } from "./storage.js";

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRetryable(res) {
  // status 0 = network/CORS-style failure; plus explicit retryable HTTP codes.
  return res.status === 0 || RETRYABLE_STATUS.has(res.status);
}

// Exponential backoff with full jitter.
function backoffDelay(attempt, base = 800, cap = 15000) {
  const exp = Math.min(cap, base * 2 ** attempt);
  return Math.random() * exp;
}

/**
 * Call an async fn returning an api-result ({ok,status,...}); retry on retryable
 * failures. onRetry(attempt, res) reports each retry for live progress.
 */
async function withRetry(fn, { maxRetries = 4, signal, onRetry } = {}) {
  let last;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) return { ok: false, status: 0, error: "stopped", aborted: true };
    last = await fn();
    if (last.ok || !isRetryable(last) || attempt === maxRetries) return last;
    const delay = backoffDelay(attempt);
    onRetry?.(attempt + 1, last, delay);
    await sleep(delay);
  }
  return last;
}

/**
 * Run the whole batch.
 * @param {object} params
 *   cfg            {apiKey, agentId}
 *   questions      [{question, source, category}]
 *   run            the run record (from storage.createRun)
 *   referenceIndex reference index or null
 *   onProgress(p)  {index,total,phase,question,retries,flagged,done}
 *   onResult(r)    called after each result is saved
 *   signal         AbortSignal to stop early
 */
export async function runBatch({ cfg, questions, run, referenceIndex, onProgress, onResult, signal }) {
  const total = questions.length;
  let flagged = 0;

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      await updateRun(run.id, { status: "stopped", finishedAt: new Date().toISOString() });
      onProgress?.({ index: i, total, phase: "stopped", done: true, flagged });
      return { stopped: true, flagged };
    }

    const q = questions[i];
    let retries = 0;
    const reportRetry = (attempt, res) => {
      retries = attempt;
      onProgress?.({
        index: i, total, phase: "retrying", question: q.question,
        retries, flagged, note: res.status ? `HTTP ${res.status}` : "network",
      });
    };

    // 1) Ask Apollo.
    onProgress?.({ index: i, total, phase: "asking", question: q.question, retries, flagged });
    const askRes = await withRetry(() => ask(cfg, q.question, { signal }), { signal, onRetry: reportRetry });

    // 2) Retrieve reference snippets (local, no network).
    const snippets = referenceIndex ? retrieve(referenceIndex, q.question, 4) : [];

    // Build the base result; persist even if the ask failed.
    const base = {
      id: newId("res"),
      runId: run.id,
      order: i,
      source: q.source,
      category: q.category || null,
      question: q.question,
      askedAt: new Date().toISOString(),
      referenceUsed: snippets.length > 0,
      referenceSnippets: snippets.map((s) => ({ doc: s.doc, text: s.text })),
    };

    if (!askRes.ok) {
      const result = {
        ...base,
        answer: "",
        rawResponse: askRes.raw ?? null,
        sources: [],
        verdict: "Uncertain",
        confidence: "Low",
        why: `Apollo call failed after retries: ${askRes.error}`,
        fix: "",
        judgeRaw: "",
        error: askRes.error,
      };
      await saveResult(result);
      flagged++;
      onResult?.(result);
      onProgress?.({ index: i + 1, total, phase: "error", question: q.question, retries, flagged });
      continue;
    }

    // 3) Judge.
    onProgress?.({ index: i, total, phase: "judging", question: q.question, retries, flagged });
    const judgeRes = await withRetry(
      () => wrapJudge(cfg, q.question, askRes.text, snippets, signal),
      { signal, onRetry: reportRetry }
    );
    const j = judgeRes.__judge; // unwrapped judge payload

    const result = {
      ...base,
      answer: askRes.text,
      rawResponse: askRes.raw ?? null,
      sources: askRes.sources || [],
      verdict: j.verdict,
      confidence: j.confidence,
      why: j.why,
      fix: j.fix,
      judgeRaw: j.judgeRaw,
      error: j.error || null,
    };
    await saveResult(result);
    if (result.verdict !== "Correct") flagged++;
    onResult?.(result);
    onProgress?.({ index: i + 1, total, phase: "judged", question: q.question, retries, flagged });
  }

  await updateRun(run.id, { status: "done", finishedAt: new Date().toISOString(), flagged });
  onProgress?.({ index: total, total, phase: "done", done: true, flagged });
  return { stopped: false, flagged };
}

// Adapt judgeAnswer() into the {ok,status} shape withRetry expects, so a failed
// judge call is retried on the same backoff policy as the ask call.
async function wrapJudge(cfg, question, answer, snippets, signal) {
  const j = await judgeAnswer(cfg, { question, answer, referenceSnippets: snippets }, { signal });
  const ok = !j.error;
  return { ok, status: ok ? 200 : 0, error: j.error, __judge: j };
}
