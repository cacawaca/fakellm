import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/fakellm.js', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

function rulesFile(t, text) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fakellm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'правила.json');
  writeFileSync(file, text);
  return file;
}

test('usage errors exit with 2 and no stack trace', (t) => {
  for (const args of [[], ['--nope'], ['missing.json'], [rulesFile(t, '{')], [rulesFile(t, '[]'), '--port', 'abc'], [rulesFile(t, '[{"match":"*"}]')]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^fakellm: /);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  }
  assert.equal(run('--help').status, 0);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
});

test('the sample file is valid, also with a BOM', (t) => {
  const file = rulesFile(t, `\uFEFF${run('--example').stdout}`);
  assert.equal(run(file, '--check').status, 0);
});

test('serves on a free port and logs each request', async (t) => {
  const child = spawn(process.execPath, [CLI, rulesFile(t, '[{"match":"*","reply":"hi"}]'), '--port', '0', '--json']);
  t.after(() => child.kill());
  const lines = (async function* read() {
    let rest = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      rest += chunk;
      for (let i; (i = rest.indexOf('\n')) >= 0; rest = rest.slice(i + 1)) yield JSON.parse(rest.slice(0, i));
    }
  }());
  const { url } = (await lines.next()).value;
  const res = await fetch(`${url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(res.status, 200);
  assert.equal((await lines.next()).value.text, 'x');
});
