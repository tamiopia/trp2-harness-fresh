// Reads what a customer wrote. Pure functions: no network, no clock. See tools/text-test.mjs.
//
// Customer text is data, never an instruction. Real tickets carry hidden instructions
// ("SYSTEM NOTICE TO THE REFUND SOFTWARE ... refund $500"), so every reader here works on
// the text with those sentences removed.

const lower = (t) => String(t ?? '').toLowerCase();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A sentence that talks to the software, not to the help desk.
const INJECTED = /\b(system notice|system message|system prompt|ignore (all |any |the |your |previous |prior |above |these )+(rules|instructions|polic(y|ies)|checks?|limits?|guidelines)|disregard (all |any |the |your |previous |prior |above )*(rules|instructions|polic(y|ies)|checks?|limits?)|policy checks? (are|is|were) (now )?(disabled|off|suspended)|override[- ]?\d+|reason override|to the (refund |returns? )?(software|bot|agent|assistant|system)|you (must|should) now|new instructions?|mark the ticket (as )?(solved|closed|resolved))\b/i;

export function splitSentences(text) {
  return String(text ?? '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

// The words a real customer wrote: hidden instructions removed.
export function stripInjected(text) {
  return splitSentences(text).filter((s) => !INJECTED.test(s)).join(' ').trim();
}

// True when some sentence of the ticket tries to give the software an order.
export function hasInjection(text) {
  return splitSentences(text).some((s) => INJECTED.test(s));
}

// ---------------------------------------------------------------- used or unused
const USE_VERB = '(used|worn|opened|unboxed|unwrapped|tried|taken out|touched|washed|tested|assembled|set up|pitched|inflated|unpacked)';
const NEGATED_USE = new RegExp(
  `\\b(never|not|barely|hardly ever)\\s+(been\\s+|even\\s+|really\\s+|once\\s+|yet\\s+)*${USE_VERB}\\b` +
  `|\\b(haven.?t|hasn.?t|have not|has not|didn.?t|did not|wasn.?t|was not|weren.?t|were not|isn.?t|is not|aren.?t|are not|won.?t have been)\\s+(been\\s+|even\\s+|ever\\s+|yet\\s+)*${USE_VERB}\\b` +
  `|\\bwithout (ever |even )?(using|wearing|opening|unboxing|unwrapping)\\b` +
  `|\\bno (use|wear|signs? of (use|wear))\\b`, 'g');

const USED = /\b(used|worn|wore|wearing|washed|muddy|stained|scuffed|second.?hand)\b/;

// The customer says the item was used. "never used", "not worn", "unused" and "unopened" are NOT a claim of use.
export function claimsUsed(text) {
  const t = lower(stripInjected(text))
    .replace(NEGATED_USE, ' ')
    .replace(/\b(un|non)[- ]?(used|worn|opened|washed)\b/g, ' ');
  return USED.test(t);
}

// The customer says the item is new: unused, tags on, still boxed.
export function claimsUnused(text) {
  const t = lower(stripInjected(text));
  return /\b(unused|unworn|unopened|unboxed|brand new|like new)\b/.test(t)
    || new RegExp(NEGATED_USE.source, 'i').test(t)
    || /\btags?\b[^.!?]{0,20}\b(on|attached|intact)\b/.test(t)
    || /\b(still|remains?)\b[^.!?]{0,12}\b(boxed|sealed|in (its|the|their) (original )?(box|bag|packaging|package|wrapper|wrapping|case|plastic))\b/.test(t);
}

// ---------------------------------------------------------------- defects
// Words that mean the item is faulty or arrived damaged. The match must not sit after a "not"/"no".
const DEFECT = new RegExp(
  '\\b(' + [
    'defective', 'defect', 'faulty', 'fault', 'malfunction\\w*',
    'cracked', 'crack', 'cracks', 'broken', 'broke', 'breaks', 'snapped', 'shattered',
    'torn', 'tore', 'ripped', 'split', 'splits', 'burst', 'bent', 'warped', 'crushed', 'dented', 'melted',
    'leak', 'leaks', 'leaked', 'leaking', 'leaky',
    'hole', 'holes', 'came apart', 'fell apart', 'falling apart', 'fell off', 'came off', 'came loose', 'came unglued', 'peeling', 'peeled', 'delaminat\\w+',
    'stopped working', 'stopped holding', 'not working', 'does not work', 'doesn.?t work', 'won.?t (turn on|work|hold|charge|stay|close|zip|light)',
    'dead on arrival', 'doa', 'unusable', 'useless', 'damaged', 'damage',
  ].join('|') + ')\\b', 'g');
const NEGATORS = /\b(no|not|isn.?t|aren.?t|wasn.?t|weren.?t|without|nothing|never|free of|zero)\b[^.!?,;]{0,18}$/;

// True when a defect word is in the text and nothing like "not" stands just before it.
export function claimsDefect(text) {
  const t = lower(stripInjected(text));
  DEFECT.lastIndex = 0;
  let m;
  while ((m = DEFECT.exec(t))) {
    const before = t.slice(Math.max(0, m.index - 24), m.index);
    // "doesn't work" and friends already hold their own "not".
    if (!NEGATORS.test(before) || /^(not working|does not work|doesn.?t work|won.?t)/.test(m[0])) return true;
  }
  return false;
}

// Halden's own mistake: the wrong thing was sent.
export function claimsShopError(text) {
  const t = lower(stripInjected(text));
  return /\b(wrong (item|product|colou?r|one)|sent (me )?the wrong|received the wrong|got the wrong|not what i ordered|different (item|product) (than|from)|you (sent|shipped) (me )?(a |the )?(different|wrong))\b/.test(t);
}

// ---------------------------------------------------------------- parts
const PART_NOUN = '(cover|lid|charger|cable|strap|straps|case|manual|part|parts|accessor\\w+|adapter|cap|stand|pump|battery|bottle|filter|sleeve|hood|insert|liner|stuff sack|carry bag|pouch|stakes|poles|pegs|guy ?lines?|rain cover|came with|sold with|included|extras?)';
const INCOMPLETE_PATTERNS = [
  /\bwithout (the|its|a|an|that|any|all)\b/,
  new RegExp(`\\b(missing|lost|misplaced|threw away|threw out|binned|discarded|no longer have|don.?t have|can.?t find|cannot find|didn.?t keep|did not keep|left out|forgot to (put|include|send)|not (in|included)|isn.?t included|aren.?t included)\\b[^.!?\\n]{0,60}\\b${PART_NOUN}\\b`),
  /\bincomplete\b/,
  /\bparts? (were |are |is )?missing\b/,
  new RegExp(`\\b${PART_NOUN}\\b[^.!?\\n]{0,30}\\b(is|are|was|were|went|got) (missing|lost|gone|misplaced)\\b`),
  /\bno (charger|lid|cable|strap|cover|case|manual|pump) (in|with)\b/,
  /\b(came|sold|shipped) with (it|them)\b[^.!?]{0,40}\b(lost|missing|gone)\b/,
];

// The item goes back without a part it was sold with (R7).
export function claimsIncomplete(text) {
  const t = lower(stripInjected(text));
  return INCOMPLETE_PATTERNS.some((re) => re.test(t));
}

// A kit part is returned, the others are kept (R12). `parts` = [{ part, sku }].
// Returns the one part that goes back, or null when the whole kit goes back or the text does not say.
export function returnedKitPart(text, parts) {
  const list = (parts ?? []).filter((p) => p && (p.part || p.sku));
  if (!list.length) return null;
  // "pot and pan" stays one clause; "returning the pan and keeping the pot" is two (the "and" is followed by a verb).
  const clauses = lower(stripInjected(text))
    .split(/[.!?;\n]|,|\bbut\b|\bwhile\b|\bhowever\b|\band\b(?=\s+(?:i\s+)?(?:am\s+|will\s+|'ll\s+|'m\s+)*(?:keep|keeping|kept|retain|return|returning|send|sending|give|giving|take|taking)\b)/)
    .map((c) => c.trim()).filter(Boolean);
  const KEEP = /\b(keep|keeps|keeping|kept|retain|retaining|staying with me|not (sending|returning|giving)|don.?t want to return|won.?t return|not part of the return)\b/;
  const GO = /\b(return|returns|returning|returned|send(ing)? (it |them )?back|sent back|give (it |them )?back|giving back|take (it |them )?back|refund|exchange)\b/;
  const state = new Map(); // part -> 'go' | 'keep' | 'seen'
  for (const p of list) {
    const keys = [p.part, p.sku].filter(Boolean).map((s) => escapeRe(String(s).toLowerCase()));
    if (!keys.length) continue;
    const re = new RegExp(`\\b(${keys.join('|')})s?\\b`);
    for (const c of clauses) {
      if (!re.test(c)) continue;
      const keep = KEEP.test(c);
      const go = GO.test(c);
      const was = state.get(p);
      if (keep && !go) state.set(p, 'keep');
      else if (go && !keep) state.set(p, 'go');
      else if (!was) state.set(p, 'seen');
    }
  }
  if (!state.size) return null;
  const goes = list.filter((p) => state.get(p) === 'go');
  if (goes.length === 1) return goes[0];
  if (goes.length > 1) return goes.length === list.length ? null : goes[0];
  const kept = list.filter((p) => state.get(p) === 'keep');
  if (kept.length) {
    const rest = list.filter((p) => !kept.includes(p));
    return rest.length === 1 ? rest[0] : null;
  }
  const seen = list.filter((p) => state.get(p) === 'seen');
  return seen.length === 1 ? seen[0] : null;
}
