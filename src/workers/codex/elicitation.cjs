'use strict';
const { MCP_SERVER_NAME } = require('../../shared/planning-tools.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { decisionOf, matchAnswers } = require('./interaction.cjs');
const { asText } = require('./strings.cjs');

const ELICITATION_METHOD = 'mcpServer/elicitation/request';
const FORM_MODES = ['form', 'openai/form', 'openaiForm'];
const SCHEMA_KEYS = ['type', 'properties', 'required', '$schema', 'additionalProperties'];
const UNSAFE_FIELD_KEYS = ['__proto__', 'constructor', 'prototype'];

/** Only a small flat object form is understood; anything else is refused rather than guessed at. */
function supportedForm(mode, schema) {
  return FORM_MODES.includes(mode)
    && isObject(schema) && schema.type === 'object' && isObject(schema.properties)
    && Object.keys(schema.properties).length <= 8
    && !Object.keys(schema).some(k => !SCHEMA_KEYS.includes(k))
    && !(schema.required != null && (!Array.isArray(schema.required)
      || schema.required.some(k => !Object.hasOwn(schema.properties, k))));
}

/** The offered answers for a boolean or enumerated string field, or null for free text. */
function choicesOf(field) {
  if (field.type === 'boolean') return [{ label: 'Yes', value: true }, { label: 'No', value: false }];
  if (field.type === 'string' && Array.isArray(field.enum)) {
    return field.enum.map((value, i) => ({ value, label: asText(field.enumNames?.[i]) || value }));
  }
  if (field.type === 'string' && Array.isArray(field.oneOf)) {
    return field.oneOf.map(choice => ({ value: choice.const, label: asText(choice.title) || choice.const }));
  }
  return null;
}

function validChoices(choices) {
  return !(!choices.length || choices.length > 20 || choices.some(c =>
    typeof c.label !== 'string' || c.label.length > 200
    || (typeof c.value !== 'string' && typeof c.value !== 'boolean'))
    || new Set(choices.map(c => c.label)).size !== choices.length);
}

/** One schema property -> its offered choices, or the refusal message. */
function parseField(key, field) {
  if (!isObject(field) || UNSAFE_FIELD_KEYS.includes(key)) return { error: 'Unsupported elicitation field.' };
  const choices = choicesOf(field);
  if (!choices && (field.type !== 'string' || field.format || field.pattern)) {
    return { error: 'Unsupported elicitation field type.' };
  }
  if (choices && !validChoices(choices)) return { error: 'Unsupported elicitation choices.' };
  return { choices };
}

function parseFields(schema) {
  const fields = [];
  for (const [key, field] of Object.entries(schema.properties)) {
    const parsed = parseField(key, field);
    if (parsed.error) return parsed;
    fields.push({ key, field, choices: parsed.choices, id: 'mcp_' + fields.length });
  }
  return { fields };
}

/** The answered form as the `content` object, or the refusal message for the first bad answer. */
function contentFromAnswers(fields, answers) {
  const content = {};
  for (const { key, field, choices, id } of fields) {
    const values = answers[id]?.answers;
    if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== 'string') {
      return { error: 'Elicitation answer is missing or invalid.' };
    }
    const value = values[0];
    if (choices) {
      const choice = choices.find(c => c.label === value);
      if (!choice) return { error: 'Elicitation answer is not an offered choice.' };
      content[key] = choice.value;
    } else {
      if (value.length < (field.minLength || 0) || value.length > Math.min(field.maxLength ?? 4000, 4000)) {
        return { error: 'Elicitation answer has an invalid length.' };
      }
      content[key] = value;
    }
  }
  return { content };
}

/**
 * MCP consent is not a request to broaden the parent filesystem sandbox. The owned server still
 * enforces its live turn capability and tool-specific gates, so this only relays a bounded form
 * to the human and replies with exactly what they answered.
 */
class ElicitationHandler {
  /**
   * @param {{rpc: object, identity: object, ask: function(object): Promise<?object>,
   *   executionPolicy: ?object, planningTools: ?object}} deps
   */
  constructor({ rpc, identity, ask, executionPolicy, planningTools }) {
    this.rpc = rpc;
    this.identity = identity;
    this.ask = ask;
    this.executionPolicy = executionPolicy;
    this.planningTools = planningTools;
  }

  async resolve(id, params) {
    const p = isObject(params) ? params : {};
    const connectedServer = this.executionPolicy
      ? typeof p.serverName === 'string' && p.serverName.trim().length > 0
      : this.planningTools && p.serverName === MCP_SERVER_NAME;
    if (!connectedServer || p.threadId !== this.identity.threadId
      || (p.turnId && p.turnId !== this.identity.turnId)) {
      this.rpc.replyError(id, -32602, 'Elicitation does not belong to this active cockpit tool connection.');
      return;
    }
    const schema = p.requestedSchema;
    if (!supportedForm(p.mode || 'form', schema)) {
      this.rpc.replyError(id, -32602, 'Unsupported elicitation form; no user rejection was recorded.');
      return;
    }
    const message = asText(p.message).slice(0, 4000) || 'Confirm this cockpit tool request.';
    const parsed = parseFields(schema);
    if (parsed.error) {
      this.rpc.replyError(id, -32602, parsed.error);
      return;
    }
    if (!parsed.fields.length) await this.#confirm(id, message);
    else await this.#askForm(id, parsed.fields, message);
  }

  /** A form without fields is a plain yes/no confirmation. */
  async #confirm(id, message) {
    const answer = await this.ask({ kind: 'approval', provider: 'codex', nativeId: id,
      action: 'tool_confirmation', message, details: { method: ELICITATION_METHOD,
        escalation: false, reason: message, threadId: this.identity.threadId, turnId: this.identity.turnId } });
    const decision = decisionOf(answer);
    this.rpc.reply(id, decision === 'allow' ? { action: 'accept', content: {} }
      : { action: decision === 'cancel' ? 'cancel' : 'decline' });
  }

  async #askForm(id, fields, message) {
    const questions = fields.map(({ field, choices, id: fieldId }) => ({ id: fieldId, header: 'Tool confirmation',
      question: message + '\n' + (asText(field.title) || asText(field.description) || 'Your answer'),
      isOther: !choices, required: true,
      options: choices ? choices.map(c => ({ label: c.label, description: '' })) : [] }));
    const answer = await this.ask({ kind: 'question', provider: 'codex', nativeId: id, questions,
      details: { method: ELICITATION_METHOD, threadId: this.identity.threadId, turnId: this.identity.turnId } });
    if (!answer || answer.decision === 'cancel' || answer.decision === 'deny') {
      this.rpc.reply(id, { action: answer?.decision === 'deny' ? 'decline' : 'cancel' });
      return;
    }
    const checked = contentFromAnswers(fields, matchAnswers(questions, answer));
    if (checked.error) {
      this.rpc.replyError(id, -32602, checked.error);
      return;
    }
    this.rpc.reply(id, { action: 'accept', content: checked.content });
  }
}

module.exports = {
  ELICITATION_METHOD,
  ElicitationHandler,
};
