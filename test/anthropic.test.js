import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, parseSse, readAll, start } from './helpers.js';

const TEXT = 'Привет! 👩‍💻 Here is a "quoted" line\nand superlongwordwithoutanyspaces.  Two spaces.';
const TOOL = { name: 'find_order', input: { id: 'A-17', note: 'кавычка " и \\ 👋', nested: { a: [1, null] } } };

test('JSON message has the documented fields', async (t) => {
  const fake = await start(t, [{ match: 'hello', reply: 'Hi.' }]);
  const res = await claude(fake, 'Well, HELLO there');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('request-id'), /^req_/);
  const m = await res.json();
  assert.deepEqual(m.content, [{ type: 'text', text: 'Hi.' }]);
  assert.equal(m.type, 'message');
  assert.equal(m.role, 'assistant');
  assert.equal(m.model, 'claude-test');
  assert.equal(m.stop_reason, 'end_turn');
  assert.equal(m.stop_sequence, null);
  assert.ok(m.usage.input_tokens > 0 && m.usage.output_tokens > 0);
});

test('stream follows the documented event order and adds up to the JSON answer', async (t) => {
  const fake = await start(t, [{ match: '*', reply: TEXT, toolCalls: [TOOL, { name: 'ping' }] }]);
  const whole = await (await claude(fake, 'x')).json();
  const res = await claude(fake, 'x', { stream: true });
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const events = parseSse(await res.text());
  for (const { event, data } of events) assert.equal(event, data.type, 'the event name repeats the type in the data');

  // https://platform.claude.com/docs/en/build-with-claude/streaming.md#event-types
  const order = events.map((e) => e.event).filter((e) => e !== 'ping').join(' ');
  assert.match(order, /^message_start( content_block_start( content_block_delta)* content_block_stop){3} message_delta message_stop$/);

  const first = events[0].data.message;
  assert.deepEqual(first.content, []);
  assert.equal(first.stop_reason, null);
  assert.ok(first.usage.input_tokens > 0);

  const blocks = [];
  for (const { data } of events) {
    if (data.type === 'content_block_start') { assert.equal(data.index, blocks.length); blocks.push({ ...data.content_block, json: '' }); }
    if (data.type !== 'content_block_delta') continue;
    if (data.delta.type === 'text_delta') blocks[data.index].text += data.delta.text;
    else { assert.equal(data.delta.type, 'input_json_delta'); blocks[data.index].json += data.delta.partial_json; }
  }
  assert.equal(blocks[0].text, TEXT);
  assert.equal(blocks[1].type, 'tool_use');
  assert.match(blocks[1].id, /^toolu_/);
  assert.notEqual(blocks[1].id, blocks[2].id);
  assert.deepEqual(JSON.parse(blocks[1].json), TOOL.input);
  assert.deepEqual(JSON.parse(blocks[2].json), {});

  const last = events.at(-2).data;
  assert.equal(last.delta.stop_reason, 'tool_use');
  assert.equal(whole.stop_reason, 'tool_use');
  assert.equal(last.usage.output_tokens, whole.usage.output_tokens);
});

test('no half of an emoji ever travels alone', async (t) => {
  const fake = await start(t, [{ match: '*', reply: '👋'.repeat(50) }]);
  const events = parseSse(await (await claude(fake, 'x', { stream: true })).text());
  const parts = events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.text);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.equal(part.isWellFormed?.() ?? !/\p{Surrogate}/u.test(part), true);
});

test('errors use the documented types and the request id', async (t) => {
  const types = { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 500: 'api_error', 504: 'timeout_error', 529: 'overloaded_error' };
  const fake = await start(t, Object.keys(types).map((s) => ({ match: `give ${s}`, error: { status: Number(s), retryAfter: 3 } })));
  for (const [status, type] of Object.entries(types)) {
    const res = await claude(fake, `give ${status}`, { stream: true });
    assert.equal(res.status, Number(status));
    assert.equal(res.headers.get('retry-after'), '3');
    const body = await res.json();
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, type);
    assert.ok(body.error.message);
    assert.equal(body.request_id, res.headers.get('request-id'));
  }
});

test('requests the real API would reject are rejected', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'ok' }]);
  const status = async (...args) => (await claude(fake, ...args)).status;
  assert.equal(await status('x'), 200);
  assert.equal(await status('x', { max_tokens: undefined }), 400);
  assert.equal(await status('x', { model: undefined }), 400);
  assert.equal(await status([]), 400);
  assert.equal(await status([{ role: 'tool', content: 'x' }]), 400);
  assert.equal(await status('x', {}, { 'anthropic-version': '' }), 400);
  // temperature was removed in 2026-10-21, but older versions still take it.
  assert.equal(await status('x', { temperature: 0 }), 400);
  assert.equal(await status('x', { temperature: 0 }, { 'anthropic-version': '2023-06-01' }), 200);
});

test('max_tokens 0 returns no content, as cache pre-warming does', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'ok' }]);
  const m = await (await claude(fake, 'x', { max_tokens: 0 })).json();
  assert.deepEqual(m.content, []);
  assert.equal(m.stop_reason, 'max_tokens');
  assert.equal(m.usage.output_tokens, 0);
});

test('a cut stream breaks the connection before message_stop', async (t) => {
  const fake = await start(t, [
    { match: 'two', reply: 'one two three four', cutAfter: 2 },
    { match: 'short', reply: 'hi', cutAfter: 50 },
    { match: 'polite', reply: 'one two three four', cutAfter: 1, cutWith: 'error' },
  ]);
  const cut = await readAll(await claude(fake, 'two', { stream: true }));
  assert.equal(cut.broken, true);
  assert.equal(parseSse(cut.text).filter((e) => e.event === 'content_block_delta').length, 2);

  const short = await readAll(await claude(fake, 'short', { stream: true }));
  assert.equal(short.broken, true, 'a reply shorter than cutAfter is still cut');
  assert.doesNotMatch(short.text, /message_stop/);

  const polite = await readAll(await claude(fake, 'polite', { stream: true }));
  assert.equal(polite.broken, false);
  assert.deepEqual(parseSse(polite.text).at(-1), { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } });
});

test('without streaming, a cut drops the connection in the middle of the body', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'a long enough answer', cutAfter: 1 }]);
  const res = await claude(fake, 'x');
  await assert.rejects(res.json());
});
