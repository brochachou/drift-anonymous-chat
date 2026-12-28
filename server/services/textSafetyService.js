/**
 * Baseline rule-based text safety classifier (PRD §6.1).
 *
 * Clearly labeled as a local heuristic baseline — plug in an external ML safety
 * API or LLM classifier before public launch. Remember: text classification
 * alone CANNOT establish someone's actual age.
 */

const MINOR_SELF_DISCLOSURE_PATTERNS = [
  /\b(i am|i'm|im)\s+(1[0-7]|[5-9])\s*(years?\s*old|yo|y\/o|yrs)\b/i,
  /\b(i'm|im|i am)\s+(a\s+)?(minor|kid|child|under\s*18|underage|in\s+(middle|high)\s+school)\b/i,
  /\b(my\s+age\s+is\s+(1[0-7]|[5-9]))\b/i,
  /\b(turning\s+(1[0-7]|[6-9]))\b/i,
];

const GROOMING_OR_EXPLOITATION_PATTERNS = [
  /\b(don't\s+tell\s+your\s+(parents|mom|dad)|keep\s+this\s+(a\s+)?secret)\b/i,
  /\b(send\s+(me\s+)?(nudes|naked|sexy)\s*(pics?|photos?|videos?)?)\b/i,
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

export function analyzeTextMessage(text) {
  const clean = typeof text === 'string' ? text.trim() : '';
  const reasons = [];
  let score = 0;
  let childSafetySignal = false;

  if (!clean) {
    return { riskLevel: 'low', score: 0, reasons: [], childSafetySignal: false, source: 'rule_baseline' };
  }

  for (const re of GROOMING_OR_EXPLOITATION_PATTERNS) {
    if (re.test(clean)) {
      reasons.push('exploitation_or_grooming_indicator');
      score += 95;
      childSafetySignal = true;
      break;
    }
  }

  for (const re of MINOR_SELF_DISCLOSURE_PATTERNS) {
    if (re.test(clean)) {
      reasons.push('possible_minor_disclosure');
      score += 90;
      childSafetySignal = true;
      break;
    }
  }

  for (const re of THREAT_PATTERNS) {
    if (re.test(clean)) {
      reasons.push('threat_or_coercion');
      score += 75;
      break;
    }
  }

  for (const re of HARASSMENT_PATTERNS) {
    if (re.test(clean)) {
      reasons.push('harassment_or_abuse');
      score += 55;
      break;
    }
  }

  for (const re of PII_SOLICITATION_PATTERNS) {
    if (re.test(clean)) {
      reasons.push('pii_or_contact_solicitation');
      score += 35;
      break;
    }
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
