#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createServer, RulesError } from '../src/index.js';

const USAGE = `fakellm - a fake LLM server for tests (Anthropic and OpenAI endpoints)

Usage:
  fakellm rules.json            start the server on 127.0.0.1:8787
  fakellm rules.json --port 0   start on a free port and print the address
  fakellm rules.json --check    only check the rules file
  fakellm --example             print a sample rules file

Options:
  --port <n>    port, 0 picks a free one (default 8787)
  --json        print one JSON object per line: the address, then every request
  --quiet       print only the address
  --version, --help

Point your client at it:
  Anthropic SDK   base URL http://127.0.0.1:8787
  OpenAI SDK      base URL http://127.0.0.1:8787/v1

Look at the requests:
  GET    /__requests                       everything that arrived
  GET    /__requests?text=refund&count=1   HTTP 200 if exactly one matches, else 409
  DELETE /__requests                       forget them and reset "times" counters

Exit codes: 0 ok, 1 the server could not start, 2 bad usage or a bad rules file.
`;

const EXAMPLE = {
  rules: [
    { name: 'first try fails', match: { text: 'refund' }, times: 1, error: { status: 429, retryAfter: 0 } },
    { name: 'refund', match: { text: 'refund' }, toolCall: { name: 'find_order', input: { id: 'A-17' } } },
    { name: 'after the tool', match: { toolResult: true }, reply: 'Your refund for order A-17 is on its way.' },
    { name: 'broken stream', match: { regex: '^long story', flags: 'i' }, reply: 'Once upon a time there was a stream that never ended.', cutAfter: 4 },
    { name: 'default', match: '*', reply: 'Hello from fakellm.' },
  ],
};

const usageError = (message) => { process.stderr.write(`fakellm: ${message}\n\n${USAGE}`); return 2; };

function loadRules(file) {
  let text;
  try { text = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) {
    throw new RulesError(e.code === 'ENOENT' ? 'file not found' : e.message);
  }
  try { return JSON.parse(text); } catch (e) { throw new RulesError(`not valid JSON: ${e.message}`); }
}

function describe(r) {
  const what = r.text ? JSON.stringify(r.text.length > 50 ? `${r.text.slice(0, 50)}...` : r.text) : r.toolResult ? '(tool result)' : '';
  const outcome = r.problem ?? `${r.rule}${r.cut ? ` (cut: ${r.cut})` : ''}`;
  return `${r.status} ${r.path}${r.stream ? ' stream' : ''} ${what} -> ${outcome}${r.warning ? `\n    warning: ${r.warning}` : ''}`;
}

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string', default: '8787' }, check: { type: 'boolean' }, example: { type: 'boolean' },
        json: { type: 'boolean' }, quiet: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) { return usageError(e.message); }
  const { values, positionals: [file, ...extra] } = args;

  if (values.help) { process.stdout.write(USAGE); return 0; }
  if (values.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); return 0; }
  if (values.example) { console.log(JSON.stringify(EXAMPLE, null, 2)); return 0; }
  if (!file || extra.length) return usageError(file ? `unexpected argument "${extra[0]}"` : 'a rules file is needed (try --example)');
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) return usageError(`--port must be 0-65535, got "${values.port}"`);

  const log = values.quiet ? undefined : (r) => console.log(values.json ? JSON.stringify(r) : describe(r));
  let fake;
  try { fake = createServer(loadRules(file), { onRequest: log }); } catch (e) {
    if (!(e instanceof RulesError)) throw e;
    console.error(`fakellm: ${file}: ${e.message}`);
    return 2;
  }
  if (values.check) { console.log(`${file}: rules are fine`); return 0; }

  let url;
  try { url = await fake.listen(Number(values.port)); } catch (e) {
    console.error(`fakellm: cannot listen on port ${values.port}: ${e.code === 'EADDRINUSE' ? 'it is already in use (try --port 0)' : e.message}`);
    return 1;
  }
  console.log(values.json ? JSON.stringify({ url }) : `fakellm is listening on ${url}`);
  await new Promise((resolve) => { for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, resolve); });
  await fake.close();
  return 0;
}

process.exitCode = await main();
