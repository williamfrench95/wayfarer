'use strict';
// Trajectory bookkeeping for tool calls: announces tools from stream frames
// and resolves their completion from the user `tool_result` message.

const { isObject } = require('../../shared/validate.cjs');
const { contentBlocks } = require('./text.cjs');
const { isPlanningMcpTool } = require('./tools.cjs');

/**
 * Translate one SDK `stream_event` into trajectory phases without reading any
 * content: only `event.type`, the block index, the block type, a message-start
 * model and a tool block's `name`/`id` are inspected. Text and tool `input` are
 * never touched.
 *
 * A `content_block_stop` on a tool block means the tool's *input* finished
 * streaming — it is NOT the tool running and completing. Completion is published
 * only from the real user `tool_result` (see `trackToolResults`), so the stop is
 * merely an inactivity tick here.
 */
function trackStreamEvent(message, state) {
  const trajectory = state.trajectory;
  if (!trajectory?.enabled) return;
  const event = isObject(message.event) ? message.event : null;
  if (!event) return;
  const type = typeof event.type === 'string' ? event.type : '';
  const index = Number.isSafeInteger(event.index) ? event.index : null;
  state.sawStreamFrame = true;

  if (type === 'message_start') {
    // The stream's own model is the accurate one; the requested model is never
    // published as a verified fact.
    const started = isObject(event.message) ? event.message : null;
    if (started && typeof started.model === 'string' && started.model) state.model = started.model;
    trajectory.event('thinking', { model: state.model });
    return;
  }
  if (type === 'content_block_start') {
    const block = isObject(event.content_block) ? event.content_block : {};
    if (block.type === 'tool_use') {
      const tool = { name: block.name, id: block.id };
      if (index !== null) state.toolBlocks.set(index, tool);
      if (typeof tool.id === 'string' && tool.id) {
        state.toolsSeen.add(tool.id);
        state.toolById.set(tool.id, tool);
      }
      // The actual child model behind a planning tool is chosen by the backend
      // that serves the shim, so the parent Claude model is never published as
      // the tool's model; a null model means unknown, not the parent.
      const toolModel = isPlanningMcpTool(tool.name) ? null : state.model;
      trajectory.event('tool', { model: toolModel, tool: { ...tool, status: 'start' } });
      return;
    }
    trajectory.event('thinking', { model: state.model });
    return;
  }
  // `content_block_stop`, a text delta, a message delta/stop: an inactivity
  // heartbeat at most, never the delta's content and never a fabricated tool end.
  trajectory.heartbeat(state.model);
}

/**
 * The bounded text of a tool result, without ever republishing the raw block.
 * The SDK shapes a result as a string or as an array of text parts; anything
 * else contributes nothing.
 */
function toolResultText(block) {
  const content = block && block.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const part of content) {
    if (typeof part === 'string') text += part;
    else if (isObject(part) && part.type === 'text' && typeof part.text === 'string') text += part.text;
  }
  return text;
}

/**
 * Publish a real tool completion from a user `tool_result` block. This is the
 * only place a tool becomes `end` (or `error`); the tool name is resolved from
 * the `tool_use` block the stream already announced, and a result for a tool that
 * was never announced still reports its own id rather than inventing a name.
 */
function trackToolResults(message, state) {
  const trajectory = state.trajectory;
  if (!trajectory?.enabled) return;
  for (const block of contentBlocks(message)) {
    if (!block || block.type !== 'tool_result') continue;
    const id = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : null;
    const known = id ? state.toolById.get(id) : null;
    if (!known && !id) continue;
    // Never label a planning-tool execution with the parent model: the child
    // model is the backend's choice, so it stays unknown here.
    const toolModel = isPlanningMcpTool(known?.name) ? null : state.model;
    trajectory.event('tool', {
      model: toolModel,
      tool: { name: known?.name, id: known?.id ?? id, status: block.is_error === true ? 'error' : 'end' },
      detail: state.nativeProfile ? null : toolResultText(block),
    });
  }
}

module.exports = { trackStreamEvent, trackToolResults };
