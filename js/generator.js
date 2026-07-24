// generator.js — question sources.
// ---------------------------------------------------------------------------
// Two ways to get questions:
//   generate(n)      → auto-generated, balanced across store-operations areas
//   parsePasted(str) → one question per line, from the user's own list
//
// The auto set is drawn from realistic Sandbox VR store questions across the
// categories the brief named. A seeded shuffle makes a given count reproducible
// within a session but varied run-to-run (seed defaults to Date.now()).
// ---------------------------------------------------------------------------

// Category → pool of realistic store questions Apollo actually gets asked.
const BANK = {
  "Bookings & reservations": [
    "How do I move a booking to a different time slot?",
    "A guest wants to add two more players to an existing reservation — how do I do that?",
    "What's the cancellation and refund policy for a booking made online?",
    "How far in advance can guests book a session?",
    "A group booked the wrong experience — how do I switch it without refunding?",
    "How do I check what bookings are on the schedule for tonight?",
    "What do I do if two bookings were double-booked into the same room and time?",
    "Can a guest reschedule a no-show booking, and what are the rules?",
    "How do I apply a promo code to a phone booking?",
    "What's the minimum number of players required to book a session?",
  ],
  "Waivers": [
    "A guest can't find the waiver link — how do they sign it?",
    "Does a parent need to sign the waiver for a minor, and how?",
    "Can a guest sign the waiver at the front desk if they didn't do it online?",
    "What's the minimum age to play, and what waiver rules apply to minors?",
    "A waiver didn't come through in the system — how do I confirm it was signed?",
    "How long is a signed waiver valid before it needs to be re-signed?",
    "What do I do if a guest refuses to sign the waiver?",
  ],
  "HMD / hardware": [
    "The headset display is black but the controllers are tracking — how do I fix it?",
    "A player's headset keeps losing tracking mid-game — what are the steps?",
    "How do I restart a single station without ending the whole session?",
    "The audio in one headset isn't working — how do I troubleshoot it?",
    "A controller won't pair — what's the reset procedure?",
    "How do I clean and sanitize the HMDs between sessions?",
    "The whole room's tracking dropped out — what do I check first?",
    "How do I replace a headset battery mid-session without losing the game?",
    "What do I do if the game won't launch on one of the stations?",
  ],
  "POS & payments": [
    "How do I void a transaction that was charged to the wrong card?",
    "A guest wants to split payment across two cards — how do I ring that up?",
    "How do I issue a partial refund for a session?",
    "The card reader isn't connecting — how do I take a payment?",
    "How do I apply a gift card to a purchase at the POS?",
    "A charge failed but the guest was still charged — how do I resolve it?",
    "How do I ring up merchandise separately from a session booking?",
    "How do I close out and reconcile the register at end of day?",
  ],
  "Guest incidents": [
    "A guest felt motion sick during the session — what's the protocol?",
    "A player tripped and has a minor injury — what do I do and document?",
    "A guest is intoxicated and wants to play — how do I handle it?",
    "Two guests are being disruptive to other groups — what's the procedure?",
    "A guest is demanding a full refund after finishing the whole session — how do I handle it?",
    "A child is under the age limit but the parent insists — what do I say?",
    "Someone reported a lost item after they left — what's the process?",
  ],
  "Staff & scheduling": [
    "How do I request time off, and how far ahead do I need to?",
    "What's the procedure for finding coverage if I can't make my shift?",
    "How many staff are required to run the floor at peak hours?",
    "Where do I find the staff schedule for next week?",
    "What do I do if a coworker doesn't show up for their shift?",
    "How do I clock in and out correctly?",
  ],
  "Opening & closing": [
    "What are the opening procedures before the first booking?",
    "Walk me through the end-of-night closing checklist.",
    "What needs to be powered down at close, and in what order?",
    "How do I set the alarm and lock up at the end of the night?",
    "What do I check on the gaming stations during opening?",
    "What's the cash-handling procedure at opening?",
  ],
};

const CATEGORIES = Object.keys(BANK);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Generate n questions, balanced round-robin across categories so every area is
 * represented. Returns [{ question, source:'auto', category }].
 */
export function generate(n, seed = Date.now()) {
  const rnd = mulberry32(seed);
  // Shuffle each category's pool, then take round-robin across categories.
  const pools = CATEGORIES.map((c) => ({ category: c, items: shuffle(BANK[c], rnd) }));
  const out = [];
  let idx = 0;
  const cats = shuffle(pools, rnd);
  while (out.length < n) {
    const pool = cats[idx % cats.length];
    if (pool.items.length) {
      out.push({ question: pool.items.shift(), source: "auto", category: pool.category });
    }
    idx++;
    // If every pool is empty but we still need more, start reusing (rare: n large).
    if (cats.every((p) => p.items.length === 0)) {
      cats.forEach((p) => (p.items = shuffle(BANK[p.category], rnd)));
    }
    if (idx > n * 20) break; // safety
  }
  return out.slice(0, n);
}

/** Parse a pasted/uploaded list: one question per non-empty line. */
export function parsePasted(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((q) => ({ question: q, source: "pasted", category: null }));
}

export function categories() {
  return CATEGORIES.slice();
}
