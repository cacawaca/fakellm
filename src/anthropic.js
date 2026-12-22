/**
 * Anthropic Messages API shapes.
 * https://platform.claude.com/docs/en/build-with-claude/streaming.md
 * https://platform.claude.com/docs/en/api/errors.md
 */
import { contentText, estimateTokens, lastTurn, pieces } from './text.js';

const ERROR_TYPES = {
  400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error',
  409: 'conflict_error', 413: 'request_too_large', 429: 'rate_limit_error', 500: 'api_error', 504: 'timeout_error', 529: 'overloaded_error',
};
const MESSAGES = { 429: 'Rate limited', 500: 'Internal server error', 529: 'Overloaded' };
// Removed in API version 2026-10-21: https://platform.claude.com/docs/en/api/versioning.md
const REMOVED_PARAMS = ['temperature', 'top_p', 'top_k'];

export const name = 'anthropic';
export const requestIdHeader = 'request-id';

/** Returns a message when the request is one the real API would reject, otherwise null. */
export function validate(body, headers) {
  const version = headers['anthropic-version'];
  if (!version) return 'anthropic-version: header is required';
  if (typeof body.model !== 'string' || !body.model) return 'model: field required';
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 0) return 'max_tokens: field required, a whole number >= 0';
  if (!Array.isArray(body.messages) || !body.messages.length) return 'messages: at least one message is required';
  for (const [i, m] of body.messages.entries()) {
    if (!['user', 'assistant', 'system'].includes(m?.role)) return `messages.${i}.role: must be "user", "assistant" or "system"`;
    if (typeof m.content !== 'string' && !Array.isArray(m.content)) return `messages.${i}.content: must be a string or an array of blocks`;
  }
  if (version >= '2026-10-21') {
    const removed = REMOVED_PARAMS.find((p) => body[p] !== undefined && body[p] !== null);
    if (removed) return `${removed}: not accepted since API version 2026-10-21`;
  }
  return null;
}

/** What rules can match on, in the same form for both APIs. */
export function view(body) {
  const turn = lastTurn(body.messages);
  const blocks = turn.filter((m) => m.role === 'user').flatMap((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));
  const results = blocks.filter((b) => b?.type === 'tool_result');
  return {
    api: name,
    model: body.model,
    text: contentText(blocks.filter((b) => b?.type === 'text')),
    toolResult: results.length ? results.map((b) => contentText(b.content)).join('\n') : null,
    system: [contentText(body.system), ...body.messages.filter((m) => m.role === 'system').map((m) => contentText(m.content))].join('\n'),
    tools: (body.tools ?? []).map((t) => t?.name),
    stream: body.stream === true,
  };
}

/** A complete response message for a rule. */
export function response(rule, body, ids) {
  const prewarm = body.max_tokens === 0; // documented: empty content, stop_reason "max_tokens"
  const content = [];
  if (!prewarm) {
    if (rule.text) content.push({ type: 'text', text: rule.text });
    for (const call of rule.toolCalls) content.push({ type: 'tool_use', id: ids('toolu'), name: call.name, input: call.input });
  }
  const { model, messages, system, tools } = body;
  return {
    id: ids('msg'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: prewarm ? 'max_tokens' : rule.stopReason ?? (rule.toolCalls.length ? 'tool_use' : 'end_turn'),
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: rule.usage.input ?? estimateTokens({ system, tools, messages }),
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: prewarm ? 0 : rule.usage.output ?? Math.max(1, content.reduce((n, b) => n + estimateTokens(b.text ?? b.input), 0)),
    },
  };
}

const event = (data) => ({ frame: `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`, delta: data.type === 'content_block_delta' });

/** The same response as server-sent events, in the documented order. */
export function* stream(message) {
  const { output_tokens, ...inputUsage } = message.usage;
  yield event({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...inputUsage, output_tokens: Math.min(1, output_tokens) } },
  });
  for (const [index, block] of message.content.entries()) {
    const isText = block.type === 'text';
    yield event({ type: 'content_block_start', index, content_block: isText ? { type: 'text', text: '' } : { ...block, input: {} } });
    if (index === 0) yield event({ type: 'ping' });
    const deltas = isText
      ? pieces(block.text).map((text) => ({ type: 'text_delta', text }))
      : ['', ...pieces(JSON.stringify(block.input))].map((partial_json) => ({ type: 'input_json_delta', partial_json }));
    for (const delta of deltas) yield event({ type: 'content_block_delta', index, delta });
    yield event({ type: 'content_block_stop', index });
  }
  yield event({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null, stop_details: null }, usage: { output_tokens } });
  yield event({ type: 'message_stop' });
}

export function errorBody({ status, type, code, message }, requestId) {
  return {
    type: 'error',
    error: {
      type: type ?? ERROR_TYPES[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error'),
      message: message ?? MESSAGES[status] ?? `fakellm: error ${status}`,
      ...(code ? { details: { error_code: code } } : {}),
    },
    request_id: requestId,
  };
}

/** An error that arrives in the middle of a stream, after HTTP 200. */
export const streamErrorFrame = () => event({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }).frame;
