// settings.js — API key + agent ID persistence.
// ---------------------------------------------------------------------------
// Values live ONLY in this browser's localStorage. They are never written into
// source, never committed to git, and only ever sent to Chatbase over HTTPS by
// api.js. This module is the single owner of that storage key.
// ---------------------------------------------------------------------------

const STORAGE_KEY = "apollo-stress-test:credentials";

/** @returns {{apiKey:string, agentId:string}} */
export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { apiKey: "", agentId: "" };
    const parsed = JSON.parse(raw);
    return { apiKey: parsed.apiKey || "", agentId: parsed.agentId || "" };
  } catch {
    return { apiKey: "", agentId: "" };
  }
}

export function saveSettings({ apiKey, agentId }) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ apiKey, agentId }));
}

export function clearSettings() {
  localStorage.removeItem(STORAGE_KEY);
}

/** True only when both fields are present. */
export function hasCredentials() {
  const s = loadSettings();
  return Boolean(s.apiKey && s.agentId);
}
