/**
 * OpenAI Chat Completions shapes.
 * https://github.com/openai/openai-openapi (openapi.yaml: CreateChatCompletionResponse, CreateChatCompletionStreamResponse)
 * https://developers.openai.com/api/docs/guides/error-codes.md
 */
import { contentText, estimateTokens, lastTurn, pieces } from './text.js';

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', max_tokens: 'length', model_context_window_exceeded: 'length', tool_use: 'tool_calls', refusal: 'content_filter' };
const OVERLOADED = { type: 'service_unavailable_error', code: 'server_is_overloaded', message: 'The model is temporarily overloaded.' };
const ERRORS = {
  401: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key provided.' },
  429: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'Rate limit reached for requests.' },
  500: { type: 'server_error', code: null, message: 'The server had an error while processing your request.' },
  503: OVERLOADED,
  529: OVERLOADED,
};
const ROLES = ['system', 'developer', 'user', 'assistant', 'tool', 'function'];

export const name = 'openai';
export const requestIdHeader = 'x-request-id';

export function validate(body) {
  if (typeof body.model !== 'string' || !body.model) return 'you must provide a model parameter';
  if (!Array.isArray(body.messages) || !body.messages.length) return "'messages' must be an array with at least one message";
  const bad = body.messages.findIndex((m) => !ROLES.includes(m?.role));
  if (bad >= 0) return `messages[${bad}].role must be one of ${ROLES.join(', ')}`;
  if (body.n !== undefined && body.n !== null && body.n !== 1) return 'fakellm supports only n = 1';
  return null;
}

export function view(body) {
  const turn = lastTurn(body.messages);
  const results = turn.filter((m) => m.role === 'tool' || m.role === 'function');
  return {
    api: name,
    model: body.model,
    text: turn.filter((m) => m.role === 'user').map((m) => contentText(m.content)).join('\n'),
    toolResult: results.length ? results.map((m) => contentText(m.content)).join('\n') : null,
    system: body.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content)).join('\n'),
    tools: (body.tools ?? []).map((t) => t?.function?.name),
    stream: body.stream === true,
  };
}

export function response(rule, body, ids) {
  const tool_calls = rule.toolCalls.map((c) => ({ id: ids('call'), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } }));
  const prompt_tokens = rule.usage.input ?? estimateTokens({ messages: body.messages, tools: body.tools });
  const completion_tokens = rule.usage.output
    ?? Math.max(1, estimateTokens(rule.text ?? '') + tool_calls.reduce((n, c) => n + estimateTokens(c.function.arguments), 0));
  return {
    id: ids('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: rule.text, refusal: null, ...(tool_calls.length ? { tool_calls } : {}), annotations: [] },
      logprobs: null,
      finish_reason: FINISH[rule.stopReason] ?? (tool_calls.length ? 'tool_calls' : 'stop'),
    }],
    usage: {
      prompt_tokens,
      completion_tokens,
      total_tokens: prompt_tokens + completion_tokens,
      prompt_tokens_details: { cached_tokens: 0, audio_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0, audio_tokens: 0, accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 },
    },
  };
}

/** The same response as chunks. `usage` appears only when stream_options.include_usage asks for it. */
export function* stream(completion, body) {
  const { id, created, model, usage, choices: [{ message, finish_reason }] } = completion;
  const withUsage = body.stream_options?.include_usage === true;
  const send = (choices, delta, total = null) => ({
    frame: `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices, ...(withUsage ? { usage: total } : {}) })}\n\n`,
    delta,
  });
  const chunk = (delta, finish = null) => send([{ index: 0, delta, logprobs: null, finish_reason: finish }], delta.role === undefined && finish === null);

  yield chunk({ role: 'assistant', content: message.content === null ? null : '', refusal: null });
  for (const content of pieces(message.content ?? '')) yield chunk({ content });
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    yield chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] });
    for (const part of pieces(call.function.arguments)) yield chunk({ tool_calls: [{ index, function: { arguments: part } }] });
  }
  yield chunk({}, finish_reason);
  if (withUsage) yield send([], false, usage);
  yield { frame: 'data: [DONE]\n\n', delta: false };
}

export function errorBody({ status, type, code, message }) {
  const known = ERRORS[status] ?? { type: status >= 500 ? 'server_error' : 'invalid_request_error', code: null, message: `fakellm: error ${status}` };
  return { error: { message: message ?? known.message, type: type ?? known.type, param: null, code: code ?? known.code } };
}

export const streamErrorFrame = () => `data: ${JSON.stringify(errorBody({ status: 503 }))}\n\n`;
