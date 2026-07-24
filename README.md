# Apollo Stress-Test

A dependency-light, static web app that stress-tests the **Apollo** AI agent (a
Chatbase Agents API chatbot holding Sandbox VR store-operations knowledge). It
generates realistic store questions, asks the live agent, judges each answer,
explains what looks wrong, and produces a worst-first report you can hand to your
KB-correction portal.

**Read-and-judge only** — the tool asks and reads. It never writes to, trains, or
edits the agent.

---

## Privacy — where your key lives

- You paste **your own** Chatbase API key + Apollo agent ID into the app at runtime.
- They are stored in **your browser only** (`localStorage`), never in the source,
  never committed to git, and sent **only to `chatbase.co` over HTTPS**.
- There is **no server and no proxy** — the browser calls Chatbase directly. (We
  verified Chatbase returns `Access-Control-Allow-Origin: *`, so browser calls
  work from any static host.)
- On a shared computer, click **Clear** in Settings when you're done.

---

## Quick start (run locally)

Because the app uses ES modules and PDF.js, open it through a small web server —
not by double-clicking the file (browsers block modules on `file://`).

```bash
cd apollo-stress-test
python3 -m http.server 8777
```

Open **http://localhost:8777** → Settings → paste key + agent ID → **Test connection**.

---

## Host it on GitHub Pages (any machine, public URL)

1. Create a new GitHub repo (e.g. `apollo-stress-test`).
2. Put these files at the repo root (keep the folder structure):
   `index.html`, `styles.css`, `README.md`, `js/`, `vendor/`.
3. Commit and push.
   ```bash
   git init && git add . && git commit -m "Apollo stress-test"
   git branch -M main
   git remote add origin https://github.com/<you>/apollo-stress-test.git
   git push -u origin main
   ```
4. On GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a
   branch → Branch: `main` / `/ (root)` → Save.**
5. Wait ~1 minute. Your app is live at
   `https://<you>.github.io/apollo-stress-test/`.

No secrets are in the repo, so the public URL is safe. Each user pastes their own
key, which stays in their own browser.

> **Do I need a CORS proxy?** No. We tested it: Chatbase allows direct browser
> calls. The proxy path was only a contingency and isn't used.

---

## Getting your Chatbase key + agent ID

- **API key:** Chatbase Dashboard → open the Apollo agent → **Settings → API /
  Usage** section. Copy the secret key (used as the `Bearer` token).
- **Agent ID:** in that same agent's **Settings** (it's the `chatbotId`). It's
  also visible in the agent's URL.

---

## Using each feature

1. **Settings** — paste key + agent ID, **Save**, **Test connection**.
2. **Run a test**
   - *Auto-generate* a balanced set across store-ops areas (default **50**), or
   - *Paste / upload* your own questions (one per line).
   - *Reference KB (optional, persistent)* — upload `.txt` / `.md` / `.pdf` /
     Word `.docx` files, **or paste/edit a master list**, describing what Apollo **should**
     say. Parsed entirely in your browser (PDFs via the bundled PDF.js) and
     **saved in the browser**, so you load your master list once and every run
     reuses it — no re-uploading each session. Manage entries (remove one, or
     clear all) right in the panel. The judge grades answers against these snippets.
   - **Start run.** Progress shows the current question, running counts, and retries.
     You can **Stop** at any time without losing collected results.
3. **Results** — filter All / Flagged / Likely Incorrect / Uncertain / Correct.
   Expand any row to see the answer, why it's flagged, the fix, and the reference
   snippet used.
4. **Report (worst-first)** — every flagged item with the three labeled parts:
   *Why it's likely wrong* · *What the answer said* · *How to fix it*.
   **Download CSV** or **Markdown** for your KB-correction portal.
5. **History** — every run is saved in your browser (IndexedDB). Re-open or delete
   past runs.

---

## ⚠️ The judge's known limitation (don't over-trust "Correct")

The judge is **Chatbase itself** (a second call), so it **shares Apollo's
knowledge base**.

- **With a reference snippet** backing the judgment, it grades against your
  reference and *can* catch errors where the KB itself is wrong.
- **Without a reference** (or where a question isn't covered), a "Correct" verdict
  rests on general reasoning and **may miss errors caused by the KB itself**. In
  that case the app caps confidence and labels the verdict as reasoning-based.

This warning appears in the UI and at the top of every report. Upload reference
files for the topics you care most about to shrink this blind spot.

---

## Project structure

```
index.html          full app (Settings → Run → Progress → Results → Report → History)
verify.html         standalone Phase-2 API verification harness
styles.css
vendor/
  pdf.min.js        PDF.js (vendored locally — no CDN at runtime)
  pdf.worker.min.js
js/
  app.js            UI wiring only
  settings.js       key + agent ID ↔ localStorage
  api.js            ISOLATED Chatbase client (all API specifics live here)
  generator.js      auto question bank + pasted-list parser
  reference.js      parse txt/md/PDF → chunks → top-k retrieval
  judge.js          builds the grader prompt, parses the verdict
  runner.js         ask→judge loop, retry/backoff, progress, per-question persistence
  storage.js        IndexedDB (runs + results)
  reporter.js       worst-first report, CSV + Markdown export
```

To improve the judge later, edit `judge.js` only — the rest of the app is decoupled.

---

## Verified API facts (Phase 2, against the live API)

| Check | Result |
|---|---|
| CORS from a browser | ✅ `Access-Control-Allow-Origin: *`, `Authorization` allowed — no proxy |
| Answer field | ✅ `text` |
| Sources/citations | This agent returns none; handled defensively if they appear |
| `stream:false` | ✅ clean JSON (no SSE) |
| Agent-ID field | ✅ `chatbotId` |
| Judge respects injected reference (grader framing) | ✅ confirmed |

Endpoint: `POST https://www.chatbase.co/api/v1/chat` with
`Authorization: Bearer <key>` and body
`{ messages, chatbotId, stream:false, temperature:0 }`.
