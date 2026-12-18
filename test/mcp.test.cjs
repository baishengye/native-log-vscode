'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startMcp } = require('../src/mcp');
const { run } = require('../media/query');
const { parseLine } = require('../src/parse');
const { filterFor } = require('../media/format');

function row(key, level, bundle, text) {
  return { ...parseLine('12-17 11:20:33.004 201 56 ' + level + ' GoLog: ' + text, 'android'), key, bundle };
}
const rows = [row(1, 'D', 'com.a', 'job'), row(2, 'E', 'com.b', 'hidden'),
  row(3, 'E', 'com.a:demo', 'job {"id":1234567891234567890}')];
const visible = rows.filter(filterFor({ bundle: 'com.a' }));

test('MCP only narrows panel filters and orders newest first', () => {
  assert.equal(run('log_status', {}, visible, { active: true }).count, 2);
  assert.deepEqual(run('search_logs', { tag: 'GOLOG', keyword: 'job' }, visible).results.map(r => r.id), [3, 1]);
  assert.equal(run('search_logs', { bundle: 'com.b' }, visible).results.length, 0);
  assert.equal(run('search_logs', { level: 'W', limit: 1 }, visible).results[0].id, 3);
  assert.equal(run('search_logs', { before: 3 }, visible).results[0].id, 1);
  assert.throws(() => run('read_log', { id: 2 }, visible), /筛选/);
  assert.match(run('read_log', { id: 3 }, visible).text, /"id": 1234567891234567890/);
  assert.equal(run('read_log', { id: 3, raw: true }, visible).text, rows[2].raw);
});

test('Long lines are paginated without splitting a surrogate pair', () => {
  const text = 'X'.repeat(16383) + '🎯' + 'Y'.repeat(16384);
  const logs = [row(4, 'I', 'com.a', text)];
  let result = '', offset = 0;
  do {
    const part = run('read_log', { id: 4, offset }, logs);
    assert.ok(!/[\uD800-\uDBFF]$/.test(part.text));
    result += part.text;
    offset = part.nextOffset;
  } while (offset !== null);
  assert.equal(result, text);
  assert.equal(run('search_logs', {}, logs).results[0].truncated, true);
});

test('Tool argument validation rejects unbounded or non-read operations', () => {
  for (const args of [{ limit: 101 }, { limit: 0 }, { keyword: [] }, { level: 'Z' }, { cmd: 'ps' }]) {
    assert.throws(() => run('search_logs', args, visible));
  }
  assert.throws(() => run('read_log', {}, visible));
  assert.throws(() => run('read_log', { id: '1' }, visible));
  assert.throws(() => run('start', {}, visible));
});

test('MCP HTTP lifecycle, origin, bearer, JSON-RPC and shutdown', async t => {
  const endpoint = await startMcp((name, args) => run(name, args, visible, { active: true }));
  t.after(() => endpoint.dispose());
  const call = (method, params = {}, headers = {}, id = 1) => fetch(endpoint.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...endpoint.headers, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
  });
  assert.ok(endpoint.url.startsWith('http://127.0.0.1:'));
  assert.equal((await call('ping', {}, { Authorization: '' })).status, 401);
  assert.equal((await call('ping', {}, { Origin: 'https://untrusted.invalid' })).status, 403);
  assert.equal((await call('ping', {}, { 'mcp-protocol-version': 'invalid' })).status, 400);
  assert.equal((await fetch(endpoint.url, { headers: endpoint.headers })).status, 405);
  const init = await (await call('initialize', { protocolVersion: '2025-06-18' })).json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await call('notifications/initialized', {}, {}, null)).status, 202);
  const list = await (await call('tools/list')).json();
  assert.deepEqual(list.result.tools.map(t => t.name), ['log_status', 'search_logs', 'read_log']);
  assert.ok(list.result.tools.every(t => t.annotations.readOnlyHint));
  const ok = await (await call('tools/call', { name: 'log_status' })).json();
  assert.equal(JSON.parse(ok.result.content[0].text).count, 2);
  const denied = await (await call('tools/call', { name: 'read_log', arguments: { id: 2 } })).json();
  assert.equal(denied.result.isError, true);
  const missing = await (await call('tools/call', { name: 'shell' })).json();
  assert.equal(missing.error.code, -32602);
  endpoint.dispose();
  await assert.rejects(call('ping'));
});
