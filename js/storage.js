// storage.js — IndexedDB persistence for runs and results.
// ---------------------------------------------------------------------------
// Two object stores:
//   runs    : one record per test run (metadata + status)
//   results : one record per question, indexed by runId
//
// The runner saves each result the INSTANT it is judged, before the next
// question starts. A crash, closed tab, or network failure therefore never
// loses already-collected work — the run and its results are already on disk.
// ---------------------------------------------------------------------------

const DB_NAME = "apollo-stress-test";
// v2 added "refdocs" (persistent reference KB).
// v3 added "canary" (fixed core question set) and "askedq" (dedup ledger).
const DB_VERSION = 3;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("runs")) {
        db.createObjectStore("runs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("results")) {
        const store = db.createObjectStore("results", { keyPath: "id" });
        store.createIndex("runId", "runId", { unique: false });
      }
      if (!db.objectStoreNames.contains("refdocs")) {
        db.createObjectStore("refdocs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("canary")) {
        db.createObjectStore("canary", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("askedq")) {
        // keyed by a normalized-question hash; records when it was last asked
        db.createObjectStore("askedq", { keyPath: "hash" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let out;
        Promise.resolve(fn(s)).then((v) => (out = v));
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function newId(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// --- runs ------------------------------------------------------------------

export async function createRun(meta) {
  const run = {
    id: newId("run"),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: "running", // running | done | stopped | error
    mode: meta.mode || "auto", // auto | pasted | mixed
    requestedCount: meta.requestedCount ?? null,
    referenceUsed: Boolean(meta.referenceUsed),
    referenceDocs: meta.referenceDocs || [],
    total: meta.total ?? null,
    ...meta.extra,
  };
  await tx("runs", "readwrite", (s) => s.put(run));
  return run;
}

export async function updateRun(id, patch) {
  return tx("runs", "readwrite", async (s) => {
    const run = await reqToPromise(s.get(id));
    if (!run) return null;
    const next = { ...run, ...patch };
    await reqToPromise(s.put(next));
    return next;
  });
}

export async function getRuns() {
  const runs = await tx("runs", "readonly", (s) => reqToPromise(s.getAll()));
  return runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)); // newest first
}

export async function getRun(id) {
  return tx("runs", "readonly", (s) => reqToPromise(s.get(id)));
}

export async function deleteRun(id) {
  // Remove the run and all of its results.
  const results = await getResults(id);
  await tx("results", "readwrite", (s) => {
    results.forEach((r) => s.delete(r.id));
  });
  await tx("runs", "readwrite", (s) => s.delete(id));
}

// --- results ---------------------------------------------------------------

export async function saveResult(result) {
  const record = { id: result.id || newId("res"), ...result };
  await tx("results", "readwrite", (s) => s.put(record));
  return record;
}

export async function getResults(runId) {
  const all = await tx("results", "readonly", (s) =>
    reqToPromise(s.index("runId").getAll(runId))
  );
  return all.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// --- reference docs (persistent reference KB) ------------------------------

export async function saveRefDoc({ name, text }) {
  const record = {
    id: newId("ref"),
    name: name || "untitled",
    text: text || "",
    chars: (text || "").length,
    addedAt: new Date().toISOString(),
  };
  await tx("refdocs", "readwrite", (s) => s.put(record));
  return record;
}

export async function getRefDocs() {
  const all = await tx("refdocs", "readonly", (s) => reqToPromise(s.getAll()));
  return all.sort((a, b) => (a.addedAt < b.addedAt ? -1 : 1)); // oldest first
}

export async function deleteRefDoc(id) {
  await tx("refdocs", "readwrite", (s) => s.delete(id));
}

export async function clearRefDocs() {
  await tx("refdocs", "readwrite", (s) => s.clear());
}

// --- canary (fixed core question set) --------------------------------------
// The canary runs every cycle unchanged so accuracy is comparable over time.

export async function getCanary() {
  const all = await tx("canary", "readonly", (s) => reqToPromise(s.getAll()));
  return all.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** Replace the entire canary set with the given [{question, category}] list. */
export async function setCanary(items) {
  await tx("canary", "readwrite", (s) => s.clear());
  const records = items.map((it, i) => ({
    id: newId("can"),
    order: i,
    question: (it.question || "").trim(),
    category: it.category || null,
  })).filter((r) => r.question);
  await tx("canary", "readwrite", (s) => records.forEach((r) => s.put(r)));
  return records;
}

/** Seed the canary set only if it's currently empty. */
export async function seedCanaryIfEmpty(items) {
  const existing = await getCanary();
  if (existing.length) return existing;
  return setCanary(items);
}

// --- asked-question ledger (dedup so rotating streams don't repeat) ---------

/** Record that these normalized-hash questions were asked in a run. */
export async function recordAsked(entries, runId) {
  // entries: [{hash, question}]
  const now = Date.now();
  await tx("askedq", "readwrite", async (s) => {
    for (const e of entries) {
      const prev = await reqToPromise(s.get(e.hash));
      await reqToPromise(s.put({
        hash: e.hash,
        question: e.question,
        lastRunId: runId,
        lastAskedAt: now,
        count: (prev?.count || 0) + 1,
      }));
    }
  });
}

/** Set of hashes asked within the last `days` days (to exclude from rotation). */
export async function getRecentAskedHashes(days = 20) {
  const cutoff = Date.now() - days * 864e5;
  const all = await tx("askedq", "readonly", (s) => reqToPromise(s.getAll()));
  return new Set(all.filter((a) => (a.lastAskedAt || 0) >= cutoff).map((a) => a.hash));
}

/** Most recent finished run (for the "last run N days ago" reminder). */
export async function getLastRun() {
  const runs = await getRuns();
  return runs.find((r) => r.status === "done") || runs[0] || null;
}
