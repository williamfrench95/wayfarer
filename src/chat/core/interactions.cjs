'use strict';

// Questions and approvals a provider asks the user: building, redacting and answering them.

const crypto = require('node:crypto');
const { ChatError } = require('./errors.cjs');
const {
  ANSWER_LIMIT, ANSWER_VALUE_LIMIT, CHOICE_LIMIT, INTERACTION_LIMIT, INTERACTION_TEXT_LIMIT, OPTION_LIMIT,
  QUESTION_LIMIT,
} = require('./limits.cjs');
const { textOf } = require('./values.cjs');

const DECISIONS = new Set(['allow', 'deny', 'cancel']);

// A field whose name smells like a credential, a token or a process environment is redacted before
// an approval request is persisted or published, so the browser never receives a raw secret.
const REDACT_KEY = /env|environ|credential|secret|token|passw|api[-_]?key|authorization|cookie|signature|private/i;

// A free-text question is only refused as a credential ask when the provider marked it secret or
// when it both names a credential and asks the user to hand one over, so an ordinary mention such
// as a token-count question is never refused.
const CREDENTIAL_WORD = /api[-_ ]?key|token|secret|passw|credential|authorization|cookie|signature|private[-_ ]?key/i;

const SOLICIT_WORD = /\b(paste|enter|provide|supply|send|share|type|input|give|reveal)\b/i;

// --- Interactive brokering, projects and session metadata ------------------------------------

// The default bounds for an UNTRUSTED provider payload. Only the parent's own trusted service-write
// approval passes wider limits, so no other tool payload is ever expanded here.
const REDACTION_DEFAULTS = Object.freeze({ depthLimit: 4, textLimit: INTERACTION_TEXT_LIMIT,
  arrayLimit: 10, keyLimit: 20 });

/** A sanitized, bounded copy of an arbitrary provider payload: no credential leaves this function. */
function redactValue(value, depth = 0, limits = REDACTION_DEFAULTS) {
  if (depth > limits.depthLimit) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return textOf(value, limits.textLimit);
  if (Array.isArray(value)) {
    return value.slice(0, limits.arrayLimit).map(entry => redactValue(entry, depth + 1, limits));
  }
  if (typeof value !== 'object') return null;
  const out = {};
  for (const key of Object.keys(value).slice(0, limits.keyLimit)) {
    const name = String(key).replace(/[\u0000-\u001f]/g, '').slice(0, 60);
    out[name] = REDACT_KEY.test(name) ? '[redacted]' : redactValue(value[key], depth + 1, limits);
  }
  return out;
}

/** One declared choice. A bare string is a label with no description; anything else is refused. */
function choiceOf(option) {
  if (typeof option === 'string') {
    const label = textOf(option, CHOICE_LIMIT);
    return label ? { label, description: '' } : null;
  }
  if (!option || typeof option !== 'object') return null;
  const label = textOf(option.label ?? option.value ?? option.title, CHOICE_LIMIT);
  if (!label) return null;
  return { label, description: textOf(option.description ?? option.detail, INTERACTION_TEXT_LIMIT) };
}

/**
 * A question must be structured: an id an answer can name, the question text and the choices the
 * provider declared. A provider may explicitly mark a question as taking free text (`freeText`,
 * `isOther` or `allowFreeText`); that eligibility is preserved and bounded, so free text only ever
 * lands where it was declared and never masquerades as an approval or an unbounded prompt.
 */
function questionsOf(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const questions = [];
  for (const raw of value.slice(0, QUESTION_LIMIT)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = textOf(raw.id ?? raw.questionId ?? raw.key, 64);
    const question = textOf(raw.question ?? raw.text ?? raw.prompt ?? raw.header, INTERACTION_TEXT_LIMIT);
    if (!id || !question) return null;
    const header = textOf(raw.header, 60);
    const options = (Array.isArray(raw.options) ? raw.options : []).slice(0, OPTION_LIMIT)
      .map(choiceOf).filter(Boolean);
    // Explicit free-text eligibility is preserved exactly as the provider declared it; it is never
    // inferred from an empty choice list, and a plain string answer stays a choice unless the
    // question itself said free text is allowed. `required` defaults to true.
    const freeText = raw.allowFreeText === true || raw.isOther === true || raw.other === true || raw.freeText === true;
    // An explicit provider flag is authoritative: a question marked secret is refused outright,
    // whatever choices or header it carries, and never reaches the store. The textual check is only
    // a backstop for a question that actually solicits a value, so an ordinary word such as a
    // token-count question is never mistaken for a credential request.
    const solicits = freeText || !options.length;
    const secretText = `${id} ${question} ${header}`;
    if (raw.isSecret === true
      || (solicits && CREDENTIAL_WORD.test(secretText) && SOLICIT_WORD.test(`${question} ${header}`))) {
      throw new ChatError(400, 'interaction_refused', 'A question that asks for credentials is refused and never persisted.');
    }
    questions.push({ id, header, question, multiSelect: raw.multiSelect === true, freeText, required: raw.required !== false, options });
  }
  return questions;
}

/** The persisted interaction record: with a UUID, the exact session/turn/provider and a status. */
function buildInteraction(sessionId, turnId, provider, request, options) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new ChatError(400, 'interaction_invalid', 'An interactive request must be an object.');
  }
  const kind = request.kind === 'question' ? 'question' : request.kind === 'approval' ? 'approval' : null;
  if (!kind) throw new ChatError(400, 'interaction_invalid', 'The request kind must be question or approval.');
  const record = { id: crypto.randomUUID(), sessionId, turnId, provider, kind,
    nativeId: textOf(request.nativeId ?? request.id, 128) || null, status: 'pending',
    createdAt: Date.now(), resolvedAt: null, answer: null, questions: [], action: '', message: '', details: null };
  if (kind === 'question') {
    const questions = questionsOf(request.questions);
    if (!questions) {
      throw new ChatError(400, 'interaction_invalid', 'A question request needs questions with an id and text.');
    }
    record.questions = questions;
    return record;
  }
  record.action = textOf(request.action ?? request.title ?? request.name, 120);
  record.message = textOf(request.message ?? request.detail ?? request.description, INTERACTION_TEXT_LIMIT);
  // Only a trusted caller (the parent's own service-write approval) may widen the detail bounds so
  // the user sees the exact write payload; every untrusted provider payload keeps the defaults.
  const limits = options && options.detailLimits ? options.detailLimits : REDACTION_DEFAULTS;
  record.details = request.details && typeof request.details === 'object'
    ? redactValue(request.details, 0, limits) : null;
  // Preserve the adapter's bounded permission preview without deep-object truncation.
  // The adapter separately validates eligibility before honoring a session decision.
  if (provider === 'codex' && record.details && typeof request.details?.requestedAccess === 'string'
      && request.details.requestedAccess.length <= 1800) {
    record.details.requestedAccess = textOf(request.details.requestedAccess, 1800);
  }
  return record;
}

/**
 * Validate one answer for one persisted request. An approval takes exactly a decision; a question
 * takes the choices it declared, keyed by question id, plus bounded free text for a question that
 * explicitly declared it. An unexpected field, an unknown question, a made-up choice, free text
 * where the provider never offered it, a missing required answer and a free-text decision are all
 * refusals, never a broad allow.
 */
function interactionAnswer(record, body) {
  const unexpected = Object.keys(body).filter(key => key !== 'answers' && key !== 'decision');
  if (unexpected.length) throw new ChatError(400, 'fields_invalid', `Unsupported interaction field: ${unexpected[0].slice(0, 40)}.`);
  const hasAnswers = body.answers !== undefined && body.answers !== null;
  const hasDecision = body.decision !== undefined && body.decision !== null;
  if (record.kind === 'approval') {
    if (hasAnswers) throw new ChatError(400, 'answers_not_allowed', 'An approval takes a decision, never free-text answers.');
    const decision = hasDecision && typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
    // A session grant is only ever accepted for a request whose adapter offered one: Codex
    // (native acceptForSession / grantRoot) or Claude (an in-memory session rule derived from
    // the exact request, see cockpit-claude-interactive.cjs). Either adapter re-validates.
    if (decision === 'allow_session' && (record.provider === 'codex' || record.provider === 'claude')
        && record.details?.canAllowSession === true) return { decision };
    if (!DECISIONS.has(decision)) throw new ChatError(400, 'decision_invalid', 'The decision must be allow, deny or cancel.');
    return { decision };
  }
  if (hasDecision) throw new ChatError(400, 'decision_not_allowed', 'A question takes answers, never an approval decision.');
  const raw = body.answers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ChatError(400, 'answers_required', 'A question requires an answers object keyed by question id.');
  }
  const keys = Object.keys(raw);
  if (keys.length > ANSWER_LIMIT) throw new ChatError(400, 'answers_invalid', `At most ${ANSWER_LIMIT} answers are allowed.`);
  const byId = new Map(record.questions.map(question => [question.id, question]));
  const answers = {};
  for (const key of keys) {
    const question = byId.get(key);
    if (!question) throw new ChatError(400, 'question_unknown', 'An answer names a question this request never asked.');
    const labels = question.options.map(option => option.label);
    const submitted = Array.isArray(raw[key]) ? raw[key] : [raw[key]];
    if (!submitted.length || submitted.length > OPTION_LIMIT) {
      throw new ChatError(400, 'answers_invalid', 'An answer must name a declared choice.');
    }
    const chosen = [];
    for (const entry of submitted) {
      const choice = typeof entry === 'string' ? entry.trim() : '';
      if (!choice) throw new ChatError(400, 'answers_invalid', 'An answer must be a declared choice or bounded free text.');
      if (labels.includes(choice)) { chosen.push(choice.slice(0, ANSWER_VALUE_LIMIT)); continue; }
      // Free text is only accepted where the provider said so, and the validated value stays a
      // plain string exactly like a declared label: that is the shape every provider adapter reads,
      // and no wrapper is invented here. A question is never an approval, so free text can never
      // grant permission; the decision field stays the approval-only channel.
      if (!question.freeText) throw new ChatError(400, 'choice_unknown', 'An answer must name a choice this request declared.');
      const text = textOf(choice, ANSWER_VALUE_LIMIT);
      if (!text) throw new ChatError(400, 'answers_invalid', 'A free-text answer must be non-empty and bounded.');
      chosen.push(text);
    }
    if (!question.multiSelect && chosen.length !== 1) {
      throw new ChatError(400, 'answers_invalid', 'A single-choice question takes exactly one choice.');
    }
    answers[key] = question.multiSelect ? chosen : chosen[0];
  }
  // A partial answer never settles a request: every required question must carry an answer.
  const missing = record.questions.find(question => question.required !== false && answers[question.id] === undefined);
  if (missing) throw new ChatError(400, 'answers_required', 'Every required question must be answered.');
  return { answers };
}

// A session keeps its newest interactions; a still-pending request is never evicted silently.
const trimInteractions = session => {
  const list = Array.isArray(session.interactions) ? session.interactions : (session.interactions = []);
  if (list.length <= INTERACTION_LIMIT) return;
  const removable = list.filter(interaction => interaction.status !== 'pending')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const interaction of removable) {
    if (list.length <= INTERACTION_LIMIT) break;
    const index = list.indexOf(interaction);
    if (index >= 0) list.splice(index, 1);
  }
};

module.exports = { buildInteraction, interactionAnswer, trimInteractions };
