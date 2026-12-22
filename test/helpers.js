import { createServer } from '../src/index.js';

export async function start(t, rules) {
  const fake = createServer({ rules });
  await fake.listen();
  t.after(() => fake.close());
  return fake;
}

const post = (url, body, headers) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

export const claude = (fake, text, extra = {}, headers = {}) => post(`${fake.url}/v1/messages`, {
  model: 'claude-test', max_tokens: 100, messages: typeof text === 'string' ? [{ role: 'user', content: text }] : text, ...extra,
}, { 'anthropic-version': '2026-10-21', ...headers });

export const gpt = (fake, text, extra = {}) => post(`${fake.url}/v1/chat/completions`, {
  model: 'gpt-test', messages: typeof text === 'string' ? [{ role: 'user', content: text }] : text, ...extra,
});

/** Parses a server-sent event body into [{ event, data }]. */
export const parseSse = (text) => text.split('\n\n').filter(Boolean).map((frame) => {
  const fields = Object.fromEntries(frame.split('\n').map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
  return { event: fields.event, data: fields.data === '[DONE]' ? '[DONE]' : JSON.parse(fields.data) };
});

/** Reads until the end or until the connection breaks; says which of the two happened. */
export async function readAll(response) {
  let text = '';
  const decoder = new TextDecoder();
  try {
    for await (const chunk of response.body) text += decoder.decode(chunk, { stream: true });
    return { text, broken: false };
  } catch { return { text, broken: true }; }
}
