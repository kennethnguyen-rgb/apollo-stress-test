// app.js — UI wiring only. All logic lives in the modules it calls.
// ---------------------------------------------------------------------------
import { loadSettings, saveSettings, clearSettings } from "./settings.js";
import { ask } from "./api.js";
import { generate, parsePasted } from "./generator.js";
import * as Q from "./questions.js";
import { readFilesToDocs, buildIndex } from "./reference.js";
import { runBatch } from "./runner.js";
import * as store from "./storage.js";
import * as reporter from "./reporter.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// --- app state -------------------------------------------------------------
let referenceIndex = null;   // built from uploaded reference files
let currentResults = [];     // results of the run currently displayed
let currentRun = null;
let activeFilter = "all";
let abortController = null;

// --- settings --------------------------------------------------------------
function initSettings() {
  const s = loadSettings();
  $("apiKey").value = s.apiKey;
  $("agentId").value = s.agentId;
}
function cfg() {
  return { apiKey: $("apiKey").value.trim(), agentId: $("agentId").value.trim() };
}
function flash(msg, cls = "good") {
  const n = $("settingsStatus");
  n.textContent = msg;
  n.className = "status " + cls;
  setTimeout(() => (n.textContent = ""), 3000);
}

$("saveBtn").onclick = () => {
  const c = cfg();
  if (!c.apiKey || !c.agentId) return flash("Enter both a key and an agent ID.", "bad");
  saveSettings(c);
  flash("Saved to this browser only ✓");
};
$("clearBtn").onclick = () => {
  clearSettings();
  $("apiKey").value = "";
  $("agentId").value = "";
  flash("Cleared from this browser.", "warn");
};
$("testBtn").onclick = async () => {
  const c = cfg();
  if (!c.apiKey || !c.agentId) return flash("Enter both a key and an agent ID.", "bad");
  flash("Testing…", "muted");
  const r = await ask(c, "In one sentence, what is Sandbox VR?");
  if (r.ok && r.text) flash("Connected ✓ Apollo replied.", "good");
  else if (r.status === 0) flash(`Network error${r.corsSuspected ? " (CORS?)" : ""}: ${r.error}`, "bad");
  else flash(`Failed (HTTP ${r.status}). Check the key/agent ID.`, "bad");
};

// --- run source toggle -----------------------------------------------------
function selectedSource() {
  return document.querySelector('input[name="qsource"]:checked').value;
}
function updateSourceUI() {
  const s = selectedSource();
  $("pasteWrap").classList.toggle("hidden", s !== "pasted");
  $("biweeklyWrap").classList.toggle("hidden", s !== "biweekly");
}
document.querySelectorAll('input[name="qsource"]').forEach((r) => { r.onchange = updateSourceUI; });

// upload questions file → paste box
$("questionFile").onchange = async (e) => {
  const f = e.target.files[0];
  if (f) $("pasteBox").value = await f.text();
};

// --- reference KB (persistent) ---------------------------------------------
// Reference docs are stored in IndexedDB and reloaded every session, so a master
// list is uploaded/pasted once and reused by every run until changed.

async function reloadReferenceKB() {
  const docs = await store.getRefDocs();
  referenceIndex = docs.length ? buildIndex(docs) : null;
  renderRefList(docs);
}

function renderRefList(docs) {
  const list = $("refList");
  list.innerHTML = "";
  if (!docs.length) {
    $("refStatus").textContent = "none loaded";
    $("refStatus").className = "muted refstatus";
    return;
  }
  const snippets = referenceIndex ? referenceIndex.chunks.length : 0;
  const sections = referenceIndex ? referenceIndex.sections : docs.length;
  const secLabel = sections > docs.length ? ` · ${sections} sections` : "";
  $("refStatus").textContent = `✓ ${docs.length} file(s)${secLabel} · ${snippets} snippets`;
  $("refStatus").className = "good refstatus";

  docs.forEach((d) => {
    const row = el("div", "refrow");
    const meta = el("div", "refmeta");
    meta.append(
      el("span", "refname", d.name),
      el("span", "muted", `${d.chars.toLocaleString()} chars · ${new Date(d.addedAt).toLocaleDateString()}`)
    );
    const del = el("button", "ghost danger", "Remove");
    del.onclick = async () => { await store.deleteRefDoc(d.id); reloadReferenceKB(); };
    row.append(meta, del);
    list.append(row);
  });

  const clear = el("button", "ghost danger clearref", `Clear all (${docs.length})`);
  clear.onclick = async () => { await store.clearRefDocs(); reloadReferenceKB(); };
  list.append(clear);
}

$("refFiles").onchange = async (e) => {
  const files = e.target.files;
  if (!files || !files.length) return;
  $("refStatus").textContent = "Parsing & saving…";
  $("refStatus").className = "muted refstatus";
  try {
    const docs = await readFilesToDocs(files);
    for (const d of docs) await store.saveRefDoc(d);
    await reloadReferenceKB();
  } catch (err) {
    $("refStatus").textContent = `Could not parse files: ${err.message}`;
    $("refStatus").className = "bad refstatus";
  }
  e.target.value = ""; // allow re-selecting the same file later
};

$("refPasteSave").onclick = async () => {
  const text = $("refPasteBox").value.trim();
  if (!text) return flash("Nothing to save — paste some text first.", "bad");
  const name = $("refPasteName").value.trim() || `Pasted master list ${new Date().toLocaleDateString()}`;
  await store.saveRefDoc({ name, text });
  $("refPasteBox").value = "";
  $("refPasteName").value = "";
  await reloadReferenceKB();
  flash("Saved to reference KB ✓");
};

// --- build the question list ----------------------------------------------
// Returns { questions, assembleReport|null }. The biweekly path is async (it
// mines Chatbase logs and generates from the KB), so this is always awaited.
async function buildQuestions(cfg, signal) {
  const src = selectedSource();
  if (src === "auto") {
    const n = Math.max(1, Math.min(200, parseInt($("autoCount").value, 10) || 50));
    return { questions: generate(n), assembleReport: null };
  }
  if (src === "pasted") {
    return { questions: parsePasted($("pasteBox").value), assembleReport: null };
  }
  // biweekly: three-stream assembly
  const mix = {
    canary: intVal("canaryCount", 15),
    real: intVal("realCount", 25),
    generated: intVal("genCount", 10),
  };
  const canary = await store.getCanary();
  const excludeHashes = await store.getRecentAskedHashes(20);
  const status = (m) => { $("progText").textContent = m; };
  status("Assembling questions (mining logs + generating from KB)…");
  const { questions, report } = await Q.assemble({
    cfg,
    referenceIndex: referenceIndex && referenceIndex.ready ? referenceIndex : null,
    mix, canary, excludeHashes,
    prioritizeLowScore: $("lowScorePrio").checked,
    onStatus: status, signal,
  });
  return { questions, assembleReport: report };
}
function intVal(id, dflt) {
  const v = parseInt($(id).value, 10);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

// --- start / stop ----------------------------------------------------------
$("startBtn").onclick = async () => {
  const c = cfg();
  if (!c.apiKey || !c.agentId) return flash("Set your API key and agent ID first.", "bad");

  // Reset UI and reveal progress BEFORE the (possibly slow) assembly step.
  currentResults = [];
  activeFilter = "all"; setFilterButtons();
  $("resultTable").innerHTML = ""; $("reportBody").innerHTML = "";
  $("progbar").style.width = "0%";
  $("progText").textContent = "Preparing…";
  $("progress").classList.remove("hidden");
  $("startBtn").disabled = true;
  $("stopBtn").classList.remove("hidden");
  abortController = new AbortController();

  // Build the question set (biweekly mode mines logs + generates from the KB).
  let questions, assembleReport;
  try {
    ({ questions, assembleReport } = await buildQuestions(c, abortController.signal));
  } catch (err) {
    $("progText").textContent = "Could not assemble questions: " + err.message;
    return endRunUI();
  }
  if (abortController.signal.aborted) { $("progText").textContent = "Stopped before the run started."; return endRunUI(); }
  if (!questions.length) {
    $("progText").textContent = "No questions to run" +
      (assembleReport?.notes?.length ? " — " + assembleReport.notes.join(" ") : "") + ".";
    return endRunUI();
  }
  if (assembleReport) {
    flash(`Assembled ${assembleReport.canary} core + ${assembleReport.real} real + ${assembleReport.generated} new`, "good");
    assembleReport.notes.forEach((n) => console.info("[assemble]", n));
  }

  $("results").classList.remove("hidden");
  $("report").classList.remove("hidden");

  currentRun = await store.createRun({
    mode: selectedSource(),
    requestedCount: questions.length,
    total: questions.length,
    referenceUsed: Boolean(referenceIndex && referenceIndex.ready),
    referenceDocs: referenceIndex ? referenceIndex.docs : [],
    extra: assembleReport ? { streams: assembleReport } : undefined,
  });
  $("runLabel").textContent = `· run started ${new Date(currentRun.startedAt).toLocaleString()}`;

  await runBatch({
    cfg: c,
    questions,
    run: currentRun,
    referenceIndex: referenceIndex && referenceIndex.ready ? referenceIndex : null,
    signal: abortController.signal,
    onProgress: renderProgress,
    onResult: (r) => {
      currentResults.push(r);
      renderSummary();
      renderResults();
      renderReport();
    },
  });

  // Record asked questions so future rotations exclude them (canary excepted at assembly time).
  await store.recordAsked(
    questions.map((q) => ({ hash: q.hash || Q.hashQuestion(q.question), question: q.question })),
    currentRun.id
  );

  endRunUI();
  refreshHistory();
  refreshLastRunBanner();
};

function endRunUI() {
  $("startBtn").disabled = false;
  $("stopBtn").classList.add("hidden");
}

$("stopBtn").onclick = () => {
  if (abortController) abortController.abort();
  $("stopBtn").disabled = true;
  setTimeout(() => ($("stopBtn").disabled = false), 500);
};

// --- progress --------------------------------------------------------------
function renderProgress(p) {
  const pct = p.total ? Math.round(((p.index || 0) / p.total) * 100) : 0;
  $("progbar").style.width = pct + "%";
  let msg = "";
  if (p.phase === "done") msg = `Done · ${p.total} questions · ${p.flagged} flagged.`;
  else if (p.phase === "stopped") msg = `Stopped · ${p.index}/${p.total} · ${p.flagged} flagged.`;
  else {
    const retry = p.retries ? ` · retry ${p.retries}${p.note ? " (" + p.note + ")" : ""}` : "";
    msg = `Q ${Math.min((p.index || 0) + 1, p.total)}/${p.total} · ${p.phase}${retry} · ${p.flagged} flagged` +
          (p.question ? ` · "${truncate(p.question, 60)}"` : "");
  }
  $("progText").textContent = msg;
}

// --- summary + results table ----------------------------------------------
function renderSummary() {
  const s = reporter.summarize(currentResults);
  $("summary").innerHTML = "";
  const chip = (label, val, cls) => {
    const c = el("span", "chip " + (cls || ""));
    c.append(el("strong", null, String(val)), document.createTextNode(" " + label));
    return c;
  };
  $("summary").append(
    chip("total", s.total),
    chip("correct", s.correct, "ok"),
    chip("likely incorrect", s.likelyIncorrect, "bad"),
    chip("uncertain", s.uncertain, "warn"),
    chip("reference-backed", `${s.referenceBacked}/${s.total}`, "info")
  );
}

$("filters").querySelectorAll("button").forEach((b) => {
  b.onclick = () => { activeFilter = b.dataset.f; setFilterButtons(); renderResults(); };
});
function setFilterButtons() {
  $("filters").querySelectorAll("button").forEach((b) =>
    b.classList.toggle("active", b.dataset.f === activeFilter)
  );
}

function filtered() {
  const sorted = reporter.sortWorstFirst(currentResults);
  if (activeFilter === "all") return sorted;
  if (activeFilter === "flagged") return sorted.filter(reporter.isFlagged);
  return sorted.filter((r) => r.verdict === activeFilter);
}

function renderResults() {
  const wrap = $("resultTable");
  wrap.innerHTML = "";
  const rows = filtered();
  if (!rows.length) { wrap.append(el("p", "muted", "No results in this filter yet.")); return; }

  rows.forEach((r) => {
    const row = el("details", "resrow verdict-" + verdictClass(r.verdict));
    const sum = el("summary");
    sum.append(
      el("span", "badge " + verdictClass(r.verdict), r.verdict),
      el("span", "conf", r.confidence),
      el("span", "qtext", truncate(r.question, 90)),
      r.referenceUsed ? el("span", "ref-yes", "ref") : el("span", "ref-no", "no-ref")
    );
    row.append(sum);

    const body = el("div", "resbody");
    body.append(labeled("Question", r.question));
    body.append(labeled("What the answer said", r.answer || `(no answer — ${r.error || "call failed"})`));
    if (reporter.isFlagged(r)) {
      body.append(labeled("Why it's likely wrong", r.why || "—"));
      body.append(labeled("How to fix it", r.fix || "—"));
    } else {
      body.append(labeled("Judge note", r.why || "—"));
    }
    if (r.referenceSnippets && r.referenceSnippets.length) {
      body.append(labeled("Reference used",
        r.referenceSnippets.map((s) => `• (${s.doc}) ${truncate(s.text, 140)}`).join("\n")));
    } else {
      body.append(labeled("Reference used", "none — verdict based on general reasoning"));
    }
    row.append(body);
    wrap.append(row);
  });
}
function labeled(label, text) {
  const d = el("div", "lbl");
  d.append(el("div", "lbl-h", label), el("div", "lbl-b", text));
  return d;
}

// --- report ----------------------------------------------------------------
function renderReport() {
  const flagged = reporter.sortWorstFirst(currentResults).filter(reporter.isFlagged);
  const body = $("reportBody");
  body.innerHTML = "";
  body.append(el("p", "note", reporter.CIRCULARITY_NOTE));
  if (!flagged.length) {
    body.append(el("p", "muted", "Nothing flagged yet."));
    return;
  }
  flagged.forEach((r, i) => {
    const card = el("div", "reportcard verdict-" + verdictClass(r.verdict));
    card.append(el("h3", null, `${i + 1}. [${r.verdict} · ${r.confidence}] ${r.question}`));
    card.append(el("div", "tag", r.referenceUsed ? "reference-backed" : "general reasoning only"));
    card.append(labeled("Why it's likely wrong", r.why || "—"));
    card.append(labeled("What the answer said", r.answer || `(no answer — ${r.error || "call failed"})`));
    card.append(labeled("How to fix it", r.fix || "—"));
    body.append(card);
  });
}

$("csvBtn").onclick = () => {
  if (!currentResults.length) return;
  reporter.download(`apollo-report-${stamp()}.csv`, reporter.toCSV(currentResults), "text/csv");
};
$("mdBtn").onclick = () => {
  if (!currentResults.length || !currentRun) return;
  reporter.download(`apollo-report-${stamp()}.md`, reporter.toMarkdown(currentRun, currentResults), "text/markdown");
};

// --- history ---------------------------------------------------------------
async function refreshHistory() {
  const runs = await store.getRuns();
  renderTrend(runs);
  const list = $("historyList");
  list.innerHTML = "";
  if (!runs.length) { list.append(el("p", "muted", "No past runs yet.")); return; }
  runs.forEach((run) => {
    const row = el("div", "histrow");
    const meta = el("div", "histmeta");
    meta.append(
      el("span", "hist-when", new Date(run.startedAt).toLocaleString()),
      el("span", "muted", `${run.mode} · ${run.total ?? "?"} q · ${run.status}` +
        (run.flagged != null ? ` · ${run.flagged} flagged` : "") +
        (run.referenceUsed ? " · ref" : ""))
    );
    const btns = el("div", "histbtns");
    const open = el("button", "ghost", "Open");
    open.onclick = () => openRun(run.id);
    const del = el("button", "ghost danger", "Delete");
    del.onclick = async () => { await store.deleteRun(run.id); refreshHistory(); };
    btns.append(open, del);
    row.append(meta, btns);
    list.append(row);
  });
}

async function openRun(id) {
  currentRun = await store.getRun(id);
  currentResults = await store.getResults(id);
  activeFilter = "all"; setFilterButtons();
  $("results").classList.remove("hidden");
  $("report").classList.remove("hidden");
  $("runLabel").textContent = `· ${new Date(currentRun.startedAt).toLocaleString()} (${currentRun.status})`;
  renderSummary(); renderResults(); renderReport();
  $("results").scrollIntoView({ behavior: "smooth" });
}

// --- biweekly: core-set editor + reminder banner --------------------------
async function loadCanaryEditor() {
  const items = await store.seedCanaryIfEmpty(Q.SEED_CANARY);
  $("canaryBox").value = items.map((i) => i.question).join("\n");
  $("canaryCountLabel").textContent = `${items.length} questions`;
}
$("canarySave").onclick = async () => {
  const items = $("canaryBox").value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .map((question) => ({ question, category: Q.classify(question) }));
  await store.setCanary(items);
  $("canaryCountLabel").textContent = `${items.length} questions`;
  const n = $("canaryStatus"); n.textContent = `Saved ${items.length} ✓`; n.className = "status good";
  setTimeout(() => (n.textContent = ""), 2500);
};
$("canaryReset").onclick = async () => {
  await store.setCanary(Q.SEED_CANARY);
  await loadCanaryEditor();
  const n = $("canaryStatus"); n.textContent = "Reset to defaults ✓"; n.className = "status warn";
  setTimeout(() => (n.textContent = ""), 2500);
};

async function refreshLastRunBanner() {
  const last = await store.getLastRun();
  const b = $("lastRunBanner");
  if (!last) { b.classList.add("hidden"); return; }
  b.classList.remove("hidden");
  const days = Math.floor((Date.now() - new Date(last.startedAt).getTime()) / 864e5);
  const ago = days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  const due = days >= 14;
  b.textContent = `🗓 Last run ${ago}${due ? " — a biweekly check is due." : "."}`;
  b.className = "banner" + (due ? " due" : "");
}

// --- accuracy trend chart (History) ----------------------------------------
function renderTrend(runs) {
  const box = $("trend");
  const done = runs.filter((r) => r.status === "done" && r.total && r.flagged != null)
    .slice(0, 12).reverse(); // oldest → newest
  if (done.length < 2) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  const W = Math.max(320, done.length * 48), H = 130, pad = 26, bw = 26;
  const acc = (r) => Math.round(((r.total - (r.flagged || 0)) / r.total) * 100);
  const step = (W - pad * 2) / done.length;
  let bars = "";
  done.forEach((r, i) => {
    const a = acc(r);
    const x = pad + i * step + (step - bw) / 2;
    const h = (a / 100) * (H - pad * 2);
    const y = H - pad - h;
    const color = a >= 85 ? "var(--good)" : a >= 70 ? "var(--warn)" : "var(--bad)";
    const label = new Date(r.startedAt).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
    bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw}" height="${Math.max(1, h).toFixed(1)}" rx="3" fill="${color}"/>` +
            `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" class="tval">${a}%</text>` +
            `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="tlbl">${label}</text>`;
  });
  box.innerHTML = `<div class="trendhead">Accuracy trend — % Correct per run (${done.length} most recent)</div>` +
    `<svg viewBox="0 0 ${W} ${H}" class="trendsvg" preserveAspectRatio="xMidYMid meet">${bars}</svg>`;
}

// --- helpers ---------------------------------------------------------------
function verdictClass(v) {
  return v === "Correct" ? "ok" : v === "Likely Incorrect" ? "bad" : "warn";
}
function truncate(s, n) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n) + "…" : s;
}
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

// --- boot ------------------------------------------------------------------
initSettings();
updateSourceUI();
refreshHistory();
reloadReferenceKB();
loadCanaryEditor();
refreshLastRunBanner();
