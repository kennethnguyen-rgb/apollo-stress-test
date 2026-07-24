// reference.js — optional reference knowledge base.
// ---------------------------------------------------------------------------
// Parses user-uploaded txt / md / PDF files ENTIRELY IN THE BROWSER (PDFs via
// the locally-vendored PDF.js — no network, no upload), splits them into chunks,
// and retrieves the most relevant chunks for a given question so judge.js can
// inject them as "what the KB should say."
//
// Retrieval is a lightweight TF-IDF-ish keyword scorer — dependency-light and
// good enough to surface the right snippet. It is intentionally simple; the
// judge does the reasoning, retrieval just narrows the haystack.
// ---------------------------------------------------------------------------

import * as pdfjs from "../vendor/pdf.min.js";

// Point PDF.js at the locally-vendored worker (resolved relative to this module).
try {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdf.worker.min.js", import.meta.url).href;
} catch {
  /* set lazily below if this throws in an odd environment */
}

const STOP = new Set(
  ("a an the and or but if then of to in on at for with without is are was were be been " +
   "do does did how what when where why who which that this these those i you it we they " +
   "my your our their can could should would will shall may might must not no yes as by " +
   "from into out up down about over under again more most some any each per").split(" ")
);

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP.has(t));
}

async function readFileText(file) {
  const name = file.name || "file";
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) {
    return { name, text: await readPdf(file) };
  }
  if (lower.endsWith(".docx")) {
    return { name, text: await readDocx(file) };
  }
  // txt, md, and anything else we treat as UTF-8 text.
  return { name, text: await file.text() };
}

async function readPdf(file) {
  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buf }).promise;
  let text = "";
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    text += content.items.map((i) => i.str).join(" ") + "\n\n";
  }
  return text;
}

// --- .docx (Word) parsing, dependency-free ---------------------------------
// A .docx is a ZIP whose main text lives in word/document.xml. We read the ZIP
// central directory ourselves, inflate that one entry with the browser's native
// DecompressionStream, and turn the WordprocessingML into plain text. No library.

async function readDocx(file) {
  const buf = await file.arrayBuffer();
  const xml = await extractZipEntry(buf, "word/document.xml");
  if (xml == null) throw new Error(`${file.name}: not a valid .docx (no word/document.xml).`);
  return docxXmlToText(xml);
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser can't unzip .docx (no DecompressionStream). Try Chrome/Edge/Safari 16.4+.");
  }
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Locate one file in a ZIP via its central directory and return it as UTF-8 text.
async function extractZipEntry(buf, wantName) {
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const len = dv.byteLength;

  // Find End Of Central Directory record (scan back from the end).
  let eocd = -1;
  for (let i = len - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("Not a valid .docx (no ZIP end record).");

  const cdCount = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true); // central directory offset

  let target = null;
  for (let n = 0; n < cdCount; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break; // central dir header sig
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const fnLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + fnLen));
    if (name === wantName) { target = { method, compSize, localOffset }; break; }
    p += 46 + fnLen + extraLen + commentLen;
  }
  if (!target) return null;

  // Jump to the local file header to find where the data actually begins
  // (its filename/extra lengths can differ from the central directory's).
  const lo = target.localOffset;
  if (dv.getUint32(lo, true) !== 0x04034b50) throw new Error("Bad .docx local header.");
  const dataStart = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
  const compBytes = u8.subarray(dataStart, dataStart + target.compSize);

  let xmlBytes;
  if (target.method === 0) xmlBytes = compBytes;         // stored
  else if (target.method === 8) xmlBytes = await inflateRaw(compBytes); // deflate
  else throw new Error(`Unsupported .docx compression method ${target.method}.`);
  return new TextDecoder("utf-8").decode(xmlBytes);
}

// WordprocessingML → text: paragraphs become blank-line-separated blocks so the
// chunker can split on them; tabs/breaks preserved; XML entities decoded.
function docxXmlToText(xml) {
  let s = xml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/?>/g, "\n")
    .replace(/<\/w:p>/g, "\n\n")
    .replace(/<[^>]+>/g, "");
  // decode entities (&amp; last to avoid double-decoding)
  s = s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&amp;/g, "&");
  return s;
}

// Split into ~800-char chunks on paragraph boundaries, keeping some context.
function chunkText(docName, text) {
  const paras = String(text || "")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const chunks = [];
  let buf = "";
  for (const p of paras) {
    if ((buf + " " + p).length > 800 && buf) {
      chunks.push(buf.trim());
      buf = p;
    } else {
      buf = buf ? buf + " " + p : p;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks.map((text, i) => ({ doc: docName, i, text, tokens: tokenize(text) }));
}

/**
 * Parse uploaded files to plain-text docs (PDFs → extracted text). We store the
 * extracted TEXT (not the binary), so the persisted reference KB stays small and
 * never needs re-parsing.
 * @returns {Promise<Array<{name:string, text:string}>>}
 */
export async function readFilesToDocs(fileList) {
  const files = Array.from(fileList || []);
  const docs = [];
  for (const f of files) docs.push(await readFileText(f));
  return docs;
}

// A merged export (like Apollo_KB_Merged.txt) delimits its source files with
//   FILE: _39_OPERATIONS__CLEANING...docx
// lines. Split on those so each chunk keeps its true source-section name, which
// makes the report's "which KB doc to fix" far more actionable. A doc with no
// such markers is returned unchanged as a single section.
function splitByFileMarkers(name, text) {
  const re = /^FILE:[ \t]*(.+?)[ \t]*$/gm;
  const matches = [...text.matchAll(re)];
  if (matches.length < 2) return [{ name, text }];
  const parts = [];
  for (let i = 0; i < matches.length; i++) {
    const secName = matches[i][1];
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    parts.push({ name: secName, text: text.slice(start, end) });
  }
  return parts;
}

/**
 * Build a searchable index from an array of { name, text } docs. Docs that carry
 * FILE: markers are auto-split into their source sections for better provenance.
 * @returns {{ready:boolean, docs:string[], chunks:Array, df:Map, N:number, sections:number}}
 */
export function buildIndex(docs) {
  const names = [];
  let chunks = [];
  for (const d of docs || []) {
    if (!d || !d.text) continue;
    for (const sec of splitByFileMarkers(d.name, d.text)) {
      names.push(sec.name);
      chunks = chunks.concat(chunkText(sec.name, sec.text));
    }
  }
  // Document frequency for IDF weighting.
  const df = new Map();
  for (const c of chunks) {
    for (const t of new Set(c.tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  return { ready: chunks.length > 0, docs: names, chunks, df, N: chunks.length || 1, sections: names.length };
}

/** Convenience: parse files AND build an index in one step. */
export async function buildReferenceIndex(fileList) {
  return buildIndex(await readFilesToDocs(fileList));
}

/**
 * Retrieve the top-k most relevant chunks for a query.
 * @returns {Array<{doc, text, score}>}
 */
export function retrieve(index, query, k = 4) {
  if (!index || !index.ready || !index.chunks.length) return [];
  const qTokens = tokenize(query);
  if (!qTokens.length) return [];
  const qSet = new Set(qTokens);

  const scored = index.chunks.map((c) => {
    let score = 0;
    const counts = new Map();
    for (const t of c.tokens) counts.set(t, (counts.get(t) || 0) + 1);
    for (const t of qSet) {
      const tf = counts.get(t) || 0;
      if (!tf) continue;
      const idf = Math.log((index.N + 1) / ((index.df.get(t) || 0) + 1)) + 1;
      score += (tf / c.tokens.length) * idf;
    }
    return { doc: c.doc, text: c.text, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}
