// reporter.js — worst-first report + CSV / Markdown export.
// ---------------------------------------------------------------------------
// "Worst-first" ordering so the KB-correction portal gets the most actionable
// items at the top: Likely Incorrect (High→Low confidence) first, then Uncertain,
// then Correct last. Every flagged item exposes the three labeled parts the brief
// asked for: "Why it's likely wrong", "What the answer said", "How to fix it".
// ---------------------------------------------------------------------------

const VERDICT_RANK = { "Likely Incorrect": 0, Uncertain: 1, Correct: 2 };
const CONF_RANK = { High: 0, Medium: 1, Low: 2 };

// Worst-first: for flagged items, higher confidence of wrongness comes first.
export function sortWorstFirst(results) {
  return results.slice().sort((a, b) => {
    const v = (VERDICT_RANK[a.verdict] ?? 1) - (VERDICT_RANK[b.verdict] ?? 1);
    if (v !== 0) return v;
    // Within "Likely Incorrect", High confidence is worst → first.
    return (CONF_RANK[a.confidence] ?? 2) - (CONF_RANK[b.confidence] ?? 2);
  });
}

export function isFlagged(r) {
  return r.verdict !== "Correct";
}

export function summarize(results) {
  const s = { total: results.length, correct: 0, likelyIncorrect: 0, uncertain: 0, referenceBacked: 0 };
  for (const r of results) {
    if (r.verdict === "Correct") s.correct++;
    else if (r.verdict === "Likely Incorrect") s.likelyIncorrect++;
    else s.uncertain++;
    if (r.referenceUsed) s.referenceBacked++;
  }
  return s;
}

const CIRCULARITY_NOTE =
  "LIMITATION: The judge is Chatbase itself and shares Apollo's knowledge base. " +
  "Where a reference snippet backed the judgment, it can catch KB-is-wrong errors. " +
  "Where no reference was available (see the Reference column), a \"Correct\" verdict " +
  "rests on general reasoning and may miss errors caused by the KB itself — do not over-trust it.";

// --- Markdown --------------------------------------------------------------

export function toMarkdown(run, results) {
  const s = summarize(results);
  const worst = sortWorstFirst(results);
  const flagged = worst.filter(isFlagged);

  let md = `# Apollo Stress-Test Report\n\n`;
  md += `- **Run:** ${run.id}\n`;
  md += `- **Started:** ${run.startedAt}\n`;
  md += `- **Questions:** ${s.total} — Correct ${s.correct}, Likely Incorrect ${s.likelyIncorrect}, Uncertain ${s.uncertain}\n`;
  md += `- **Reference-backed judgments:** ${s.referenceBacked} of ${s.total}\n\n`;
  md += `> ${CIRCULARITY_NOTE}\n\n`;
  md += `## Flagged items (worst first)\n\n`;

  if (!flagged.length) {
    md += `_Nothing flagged. Remember the limitation above before trusting an all-clear._\n\n`;
  }
  flagged.forEach((r, i) => {
    md += `### ${i + 1}. [${r.verdict} · ${r.confidence}] ${r.question}\n\n`;
    md += `**Reference-backed:** ${r.referenceUsed ? "yes" : "no — general reasoning only"}\n\n`;
    md += `**Why it's likely wrong:** ${r.why || "—"}\n\n`;
    md += `**What the answer said:** ${r.answer ? r.answer : "(no answer — " + (r.error || "call failed") + ")"}\n\n`;
    md += `**How to fix it:** ${r.fix || "—"}\n\n`;
    md += `---\n\n`;
  });
  return md;
}

// --- CSV -------------------------------------------------------------------

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(results) {
  const cols = [
    "order", "category", "source", "verdict", "confidence", "referenceUsed",
    "question", "answer", "why", "fix", "error", "askedAt",
  ];
  const rows = sortWorstFirst(results).map((r) =>
    cols.map((c) => csvCell(r[c])).join(",")
  );
  return cols.join(",") + "\n" + rows.join("\n");
}

// --- browser download ------------------------------------------------------

export function download(filename, content, mime = "text/plain") {
  const blob = new Blob([content], { type: mime + ";charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export { CIRCULARITY_NOTE };
