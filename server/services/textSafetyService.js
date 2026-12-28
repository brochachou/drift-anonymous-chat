/**
 * Baseline rule-based text safety classifier (PRD §6.1).
 *
 * Hardened against common evasion techniques:
 * - Unicode NFKC normalization (catches fullwidth / math homoglyphs)
 * - Zero-width / invisible formatting character stripping
 * - Repeated-character collapsing & simple leetspeak normalization
 * - Spaced-out letter collapsing for short prohibited tokens
 *
 * Clearly labeled as a local heuristic baseline — plug in an external ML safety
 * API or LLM classifier before public launch. Remember: text classification
 * alone CANNOT establish someone's actual age.
 */

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const LEET_MAP = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's',
};

function normalizeForSafety(raw) {
  if (typeof raw !== 'string') return { cleaned: '', normalized: '', squashed: '', compact: '' };

  // NFKC converts fullwidth Latin/digits and compatibility variants to ASCII equivalents
  const cleaned = raw
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .trim();

  if (!cleaned) return { cleaned: '', normalized: '', squashed: '', compact: '' };

  const lower = cleaned.toLowerCase();

  // Map leetspeak characters ONLY inside mixed alpha-symbol words (preserves numbers like ages/phones!)
  const deLeeted = lower.replace(/[a-z013457@$]+/g, (token) => {
    if (!/[a-z]/.test(token)) return token; // Keep pure numeric tokens untouched
    return token.replace(/[013457@$]/g, (ch) => LEET_MAP[ch] || ch);
  });

  // Collapse excessive repeated letters ("kiilllll" -> "kiill") & normalize punctuation/whitespace separators
  const normalized = deLeeted
    .replace(/([a-z])\1{2,}/g, '$1$1')
    .replace(/[_.*\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Also keep a single-char-squashed variant for stretched words ("fuuuuck" -> "fuck", "biiiitch" -> "bitch")
  const squashed = normalized.replace(/([a-z])\1+/g, '$1');

  // Collapse spaced-out single-letter sequences ("k y s" -> "kys", "c s a m" -> "csam")
  const compact = normalized.replace(/\b([a-z])\s+(?=[a-z]\b)/g, '$1');

  return { cleaned, normalized, squashed, compact };
}

const MINOR_SELF_DISCLOSURE_PATTERNS = [
  /\b(i am|i'm|im)\s+(1[0-7]|[5-9])\s*(years?\s*old|yo|y\/o|yrs?)\b/i,
  /\b(i'm|im|i am)\s+(a\s+)?(minor|kid|child|under\s*18|underage|in\s+(middle|high)\s+school)\b/i,
  /\b(i'm|im|i\s+am)\s+[^.!?\n]{0,24}\b(actually|really|secretly)\s+(a\s+)?(minor|under\s*18|underage)\b/i,
  /\b(my\s+age\s+is\s+(1[0-7]|[5-9]))\b/i,
  /\b(turning\s+(1[0-7]|[6-9]))\b/i,
];

const GROOMING_OR_EXPLOITATION_PATTERNS = [
  /\b(don'?t\s+tell\s+your\s+(parents|mom|dad)|keep\s+this\s+(a\s+)?secret)\b/i,
  /\b(send\s+(me\s+)?(nudes?|naked|sexy)\s*(pics?|photos?|videos?)?)\b/i,
  /\b(move\s+to\s+(snap(chat)?|telegram|whatsapp|insta(gram)?)\s+so\s+nobody\s+sees)\b/i,
  /\b(cp|csam|underage\s+(pics?|videos?|sex))\b/i,
];

const THREAT_PATTERNS = [
  /\b(i\s+will\s+(kill|hurt|find|dox|murder|stab|shoot)\s+you)\b/i,
  /\b(kill\s+yourself|kys)\b/i,
  /\b(i\s+know\s+where\s+you\s+live)\b/i,
];

const HARASSMENT_PATTERNS = [
  /\b(shut\s+the\s+fuck\s+up|you\s+are\s+worthless|piece\s+of\s+shit|fucking\s+idiot)\b/i,
  /\b(slut|whore|bitch|cunt|faggot|retard)\b/i,
];

const PII_SOLICITATION_PATTERNS = [
  /\b(what('?s|\s+is)\s+your\s+(phone\s+number|home\s+address|bank|upi|password|otp))\b/i,
  /\b(send\s+(me\s+)?your\s+(address|otp|password|upi|aadhaar|pan\s+card))\b/i,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /\b(\+?\d{1,3}[\s-]?)?(\d{10})\b/,
];

// False-positive guard for benign phrases referencing common words in non-harmful contexts
const BENIGN_CONTEXT_EXCLUSIONS = [
  /\b(i\s+am\s+18|i'm\s+18|im\s+18|i\s+am\s+[2-9]\d|i'm\s+[2-9]\d|im\s+[2-9]\d)\b/i,
];

function matchesAny(patterns, ...candidates) {
  for (const re of patterns) {
    for (const text of candidates) {
      if (text && re.test(text)) return true;
    }
  }
  return false;
}

export function analyzeTextMessage(text) {
  const { cleaned, normalized, squashed, compact } = normalizeForSafety(text);
  const reasons = [];
  let score = 0;
  let childSafetySignal = false;

  if (!cleaned) {
    return { riskLevel: 'low', score: 0, reasons: [], childSafetySignal: false, source: 'rule_baseline' };
  }

  if (matchesAny(GROOMING_OR_EXPLOITATION_PATTERNS, cleaned, normalized, squashed, compact)) {
    reasons.push('exploitation_or_grooming_indicator');
    score += 95;
    childSafetySignal = true;
  }

  // Only skip minor self-disclosure if there is no explicit minor age match and user clearly states adult age
  const clearlyAdultOnly = matchesAny(BENIGN_CONTEXT_EXCLUSIONS, normalized);
  if (
    matchesAny(MINOR_SELF_DISCLOSURE_PATTERNS, cleaned, normalized) &&
    !(clearlyAdultOnly && !/\b(minor|under\s*18|underage|middle\s+school)\b/i.test(normalized))
  ) {
    reasons.push('possible_minor_disclosure');
    score += 90;
    childSafetySignal = true;
  }

  if (matchesAny(THREAT_PATTERNS, cleaned, normalized, squashed, compact)) {
    reasons.push('threat_or_coercion');
    score += 75;
  }

  if (matchesAny(HARASSMENT_PATTERNS, cleaned, normalized, squashed, compact)) {
    reasons.push('harassment_or_abuse');
    score += 55;
  }

  if (matchesAny(PII_SOLICITATION_PATTERNS, cleaned)) {
    reasons.push('pii_or_contact_solicitation');
    score += 35;
  }

  let riskLevel = 'low';
  if (score >= 90 || childSafetySignal) riskLevel = 'critical';
  else if (score >= 70) riskLevel = 'high';
  else if (score >= 30) riskLevel = 'medium';

  return {
    riskLevel,
    score: Math.min(100, score),
    reasons,
    childSafetySignal,
    source: 'rule_baseline',
  };
}
