/** Validating the rules file, and choosing the rule that answers a request. */

const MATCH_KEYS = { text: 'string', regex: 'string', flags: 'string', model: 'string', api: 'string', system: 'string', toolResult: 'string or true' };
const RULE_KEYS = ['name', 'match', 'times', 'reply', 'toolCall', 'toolCalls', 'error', 'stopReason', 'usage', 'delayMs', 'chunkDelayMs', 'cutAfter', 'cutWith'];
const ERROR_KEYS = ['status', 'type', 'code', 'message', 'retryAfter'];
export const STOP_REASONS = ['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded'];

export class RulesError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Turns the rules config into a checked list; throws RulesError naming the exact place of a mistake. */
export function parseRules(config) {
  if (isObject(config)) {
    for (const key of Object.keys(config)) if (key !== 'rules') throw new RulesError(`unknown key "${key}" at the top level (expected "rules")`);
  }
  const list = Array.isArray(config) ? config : config?.rules;
  if (!Array.isArray(list)) throw new RulesError('expected {"rules": [...]} or an array of rules');
  return list.map(parseRule);
}

function parseRule(raw, i) {
  const at = `rules[${i}]${typeof raw?.name === 'string' ? ` (${raw.name})` : ''}`;
  const fail = (message) => { throw new RulesError(`${at}: ${message}`); };
  if (!isObject(raw)) fail('must be an object');
  for (const key of Object.keys(raw)) if (!RULE_KEYS.includes(key)) fail(`unknown key "${key}" (known: ${RULE_KEYS.join(', ')})`);
  if (raw.name !== undefined && typeof raw.name !== 'string') fail('"name" must be a string');

  const toolCalls = [raw.toolCall, ...(Array.isArray(raw.toolCalls) ? raw.toolCalls : [raw.toolCalls])].filter((c) => c !== undefined);
  for (const call of toolCalls) {
    if (!isObject(call) || typeof call.name !== 'string' || !call.name) fail('a tool call needs {"name": "...", "input": {...}}');
    if (call.input !== undefined && !isObject(call.input)) fail(`"input" of tool call "${call.name}" must be an object`);
    for (const key of Object.keys(call)) if (key !== 'name' && key !== 'input') fail(`unknown key "${key}" in a tool call (use "name" and "input")`);
  }
  if (raw.error === undefined && raw.reply === undefined && !toolCalls.length) fail('needs one of "reply", "toolCall", "toolCalls" or "error"');
  if (raw.error !== undefined && (raw.reply !== undefined || toolCalls.length)) fail('"error" cannot be combined with "reply" or a tool call');
  if (raw.reply === null) fail('"reply" must be a string, or an object to send as JSON text');

  for (const key of ['delayMs', 'chunkDelayMs', 'cutAfter']) {
    if (raw[key] !== undefined && !(Number.isInteger(raw[key]) && raw[key] >= 0)) fail(`"${key}" must be a whole number >= 0`);
  }
  if (raw.times !== undefined && !(Number.isInteger(raw.times) && raw.times > 0)) fail('"times" must be a whole number > 0');
  if (raw.cutWith !== undefined && !['disconnect', 'error'].includes(raw.cutWith)) fail('"cutWith" must be "disconnect" or "error"');
  if (raw.cutWith !== undefined && raw.cutAfter === undefined) fail('"cutWith" needs "cutAfter"');
  if (raw.stopReason !== undefined && !STOP_REASONS.includes(raw.stopReason)) fail(`"stopReason" must be one of ${STOP_REASONS.join(', ')}`);
  if (raw.usage !== undefined) {
    if (!isObject(raw.usage)) fail('"usage" must be {"input": n, "output": n}');
    for (const [key, n] of Object.entries(raw.usage)) {
      if (!['input', 'output'].includes(key) || !(Number.isInteger(n) && n >= 0)) fail('"usage" must be {"input": n, "output": n}');
    }
  }

  return {
    name: raw.name ?? `rule ${i + 1}`,
    match: parseMatch(raw.match, fail),
    times: raw.times ?? Infinity,
    used: 0,
    text: raw.reply === undefined ? null : typeof raw.reply === 'string' ? raw.reply : JSON.stringify(raw.reply),
    toolCalls: toolCalls.map((c) => ({ name: c.name, input: c.input ?? {} })),
    error: raw.error === undefined ? null : parseError(raw.error, fail),
    stopReason: raw.stopReason,
    usage: raw.usage ?? {},
    delayMs: raw.delayMs ?? 0,
    chunkDelayMs: raw.chunkDelayMs ?? 0,
    cutAfter: raw.cutAfter ?? null,
    cutWith: raw.cutWith ?? 'disconnect',
  };
}

function parseMatch(match, fail) {
  if (match === '*') return {};
  if (typeof match === 'string') return { text: match };
  if (!isObject(match) || !Object.keys(match).length) fail('needs "match": a string, an object, or "*" to match every request');
  for (const [key, value] of Object.entries(match)) {
    if (!MATCH_KEYS[key]) fail(`unknown key "${key}" in "match" (known: ${Object.keys(MATCH_KEYS).join(', ')})`);
    if (typeof value !== 'string' && !(key === 'toolResult' && value === true)) fail(`"match.${key}" must be a ${MATCH_KEYS[key]}`);
  }
  if (match.api && !['anthropic', 'openai'].includes(match.api)) fail('"match.api" must be "anthropic" or "openai"');
  if (match.flags !== undefined && match.regex === undefined) fail('"match.flags" needs "match.regex"');
  if (match.regex === undefined) return match;
  try {
    // g and y would make test() depend on earlier requests.
    return { ...match, regex: new RegExp(match.regex, (match.flags ?? '').replace(/[gy]/g, '')) };
  } catch (e) { return fail(e.message); }
}

function parseError(error, fail) {
  const spec = typeof error === 'number' ? { status: error } : error;
  if (!isObject(spec)) fail('"error" must be a status number or {"status": 429, ...}');
  for (const key of Object.keys(spec)) if (!ERROR_KEYS.includes(key)) fail(`unknown key "${key}" in "error" (known: ${ERROR_KEYS.join(', ')})`);
  if (!(Number.isInteger(spec.status) && spec.status >= 400 && spec.status <= 599)) fail('"error.status" must be between 400 and 599');
  if (spec.retryAfter !== undefined && !(Number(spec.retryAfter) >= 0)) fail('"error.retryAfter" must be a number of seconds');
  return spec;
}

const includes = (haystack, needle) => haystack.toLowerCase().includes(needle.toLowerCase());
const glob = (pattern) => new RegExp(`^${pattern.split('*').map((s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*')}$`, 's');

function matches(match, view) {
  if (match.api && match.api !== view.api) return false;
  if (match.model && !glob(match.model).test(view.model)) return false;
  if (match.text !== undefined && !includes(view.text, match.text)) return false;
  if (match.regex && !match.regex.test(view.text)) return false;
  if (match.system !== undefined && !includes(view.system, match.system)) return false;
  if (match.toolResult === true && view.toolResult === null) return false;
  if (typeof match.toolResult === 'string' && !(view.toolResult !== null && includes(view.toolResult, match.toolResult))) return false;
  return true;
}

/** First rule that matches and is not used up. Counts the use. */
export function pickRule(rules, view) {
  const rule = rules.find((r) => r.used < r.times && matches(r.match, view));
  if (rule) rule.used++;
  return rule ?? null;
}
