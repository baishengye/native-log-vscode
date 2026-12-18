'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLine, parseProcesses, parseTargets, createAssembler } = require('../src/parse');
const { commands } = require('../src/device');
const { filterFor, formatMessage } = require('../media/format');

const prefix = '12-17 14:12:25.241  2356  1247 I ';
const log = (value, platform = 'android') => parseLine(prefix + value, platform);
test('Android threadtime, ignoring separators', () => {
  const r = log('ReactNativeJS   : error: request');
  assert.deepEqual([r.pid, r.tid, r.level, r.tag, r.message], ['2356', '1247', 'I', 'ReactNativeJS', 'error: request']);
  assert.equal(parseLine('--------- beginning of main', 'android'), null);
});

test('OpenIM GoLog inner level, original text, and source', () => {
  const raw = 'GoLog   : 2026-12-17 14:12:25.241\t\u001b[31mERROR\u001b[0m\t[log.go]\t[v1]\t[x.go:2]\t request \t{"id":1}';
  const r = log(raw);
  assert.equal(r.nativeLevel, 'I');
  assert.equal(r.level, 'E');
  assert.equal(r.raw, prefix + raw);
  assert.equal(r.summary, 'request {"id":1}');
  assert.equal(r.source, '[log.go] [v1] [x.go:2]');
  assert.equal(log('GoLog: [WARN] foo').level, 'W');
  assert.equal(log('Other: [WARN] foo').level, 'I');
});

test('HiLog CLI and DevEco layouts', () => {
  const cli = log('A03200/testTag: text', 'harmony');
  assert.deepEqual([cli.domain, cli.tag, cli.message], ['A03200', 'testTag', 'text']);
  const ide = parseLine('12-03 14:17:47.158 28935-29068 A0BEEF/com.itc.oa.harmonys/#RNOH_JS  W  中文', 'harmony');
  assert.deepEqual([ide.bundle, ide.tag, ide.level, ide.message], ['com.itc.oa.harmonys', '#RNOH_JS', 'W', '中文']);
});

test('Long IDs, nested JSON strings and multiple fragments preserve number tokens', () => {
  const s = String.raw`[GoLog] msg {"id":1797065029071123456,"latestMsg":"{\"a\":[1.00,1e-6,\"}h\"]}"} end [{"k":null}]`;
  const result = formatMessage(s);
  assert.match(result, /"id": 1797065029071123456/);
  assert.match(result, /"latestMsg": \{\n    "a": \[\n      1\.00,\n      1e-6,/);
  assert.match(result, /\nend\n\[\n  \{\n    "k": null/);
  assert.equal(formatMessage('data: {\\"id\\":123}'), 'data:\n{\n  "id": 123\n}');
});

test('Malformed fragments, plain text and JSON strings containing delimiters', () => {
  for (const line of ['reset [warn]', 'incomplete {"a":', 'info', '<svg onload=evil()>']) {
    assert.equal(formatMessage(line), line);
  }
  assert.equal(formatMessage('{"a":"quote \\" ] }"}'), '{\n  "a": "quote \\" ] }"\n}');
  assert.equal(formatMessage('x'.repeat(135000)).length, 135000);
});

test('Combined tag, package, level, and keyword filters', () => {
  const r = { ...log('GoLog: ERROR Device lost'), bundle: 'com.itc.oa:push' };
  const matches = filterFor({ tag: 'im,GOLOG', level: 'W', bundle: 'com.demo,com.itc.oa', keyword: 'DEVICE' });
  assert.ok(matches(r));
  assert.ok(!matches({ ...r, level: 'D' }));
  assert.ok(!matches({ ...r, bundle: 'com.itc.oa2' }));
  assert.ok(!matches({ ...r, tag: 'RNOH' }));
  assert.ok(!matches({ ...r, raw: 'connection' }));
});

test('Only online targets are selectable, correct command per platform', () => {
  const adb = parseTargets('android', 'List of devices attached\nA device model:Phone\nB unauthorized\nC offline\n');
  assert.equal(adb.length, 1);
  assert.match(adb[0].label, /Phone/);
  assert.deepEqual(commands(adb[0]).logs, ['-s','A','logcat','-v','threadtime','-T','300']);
  assert.deepEqual(parseTargets('harmony', '[Empty]\n'), []);
  const hdc = parseTargets('harmony', '192.0.2.1:8710\r\n');
  assert.deepEqual(commands(hdc[0]).logs, ['-t','192.0.2.1:8710','shell','hilog']);
});

test('PID mapping handles wide and fallback ps output and excludes arguments', () => {
  const args = parseProcesses('PID ARGS\n 9123 com.itc.oa:worker --other\n 9178 /system/bin/service\n');
  assert.equal(args.get('9123'), 'com.itc.oa:worker');
  assert.equal(args.get('9178'), 'service');
  const table = parseProcesses('USER PID PPID VSZ RSS WCHAN ADDR S NAME\nu0 52 1 3 4 5 6 S com.itc.oa.harmonys');
  assert.equal(table.get('52'), 'com.itc.oa.harmonys');
  assert.equal(parseProcesses('tool not supported').size, 0);
});

test('Continuation, split GoLog and distinct writers', () => {
  const rows = [];
  const a = createAssembler('android', row => rows.push(row));
  a.feed(prefix + 'GoLog: ' + '长'.repeat(1400));
  a.feed(prefix + 'GoLog: tail');
  a.feed(prefix + 'GoLog: ' + 'x'.repeat(3900));
  a.feed(prefix.replace('1247', '1234') + 'GoLog: other');
  a.feed('    at stack line');
  a.flush();
  assert.equal(rows.length, 3);
  assert.ok(rows[0].message.endsWith('tail'));
  assert.equal(rows[2].message, 'other\n    at stack line');
});

test('OpenIM conversation response expands nested latestMsg and customElem.data', () => {
  const data = JSON.stringify({ kind: 'file', title: 'a, "b" }' });
  const latestMsg = JSON.stringify({ clientMsgID: 'a1', customElem: { data } });
  const payload = JSON.stringify({ operationID: 'im_test', resp: [{ conversationID: 'sg_12', latestMsg }] });
  const output = formatMessage('fn call success ' + payload);
  assert.match(output, /^fn call success\n\{\n  "operationID": "im_test",\n  "resp": \[\n/);
  assert.match(output, /"latestMsg": \{\n        "clientMsgID": "a1"/);
  assert.match(output, /"customElem": \{\n          "data": \{\n            "kind": "file"/);
  assert.equal(JSON.parse(output.slice(output.indexOf('{'))).resp[0].latestMsg.customElem.data.title, 'a, "b" }');
});

test('Incomplete OpenIM response formats only received fields, including copied double escapes', () => {
  const data = JSON.stringify({ kind: 'file', unknownTail: true });
  const latestMsg = JSON.stringify({ clientMsgID: 'a1', customElem: { data } });
  const full = 'fn call success ' + JSON.stringify({ operationID: 'im_test', resp: [{ latestMsg }] });
  const prefix = full.slice(0, full.indexOf('file') + 1);
  for (const fragment of [prefix, prefix.replaceAll('\\', '\\\\')]) {
    const text = formatMessage(fragment);
    assert.match(text, /"resp": \[\n    \{\n      "latestMsg": \{\n/);
    assert.match(text, /"data": \{\n            "kind": "f\n\n\[日志不完整/);
    assert.doesNotMatch(text, /unknownTail|file/);
  }
});

test('GoLog joins 1024-byte colored fragments across interleaved rows, preserving spaces and raw text', () => {
  const rows = [];
  const assembler = createAssembler('android', r => rows.push(r));
  const header = '2026-12-17 14:12:25.241\t\x1b[32mINFO\x1b[0m\t[x.go]\t[v1]\t[y.go:2]\tfn call success\t';
  const start = header + '{"operationID":"demo","resp":[{"text":"';
  const first = start.padEnd(1024, 'a');
  const second = '中文' + 'x'.repeat(1017) + ' ';
  const third = 'end"}]}';
  const line = prefix + 'GoLog   : ';
  assembler.feed(line + first);
  assembler.feed(prefix + 'Other: log');
  assembler.feed(line + second);
  assembler.feed(line + third);
  assembler.flush();
  assert.equal(rows.length, 2);
  const row = rows.find(r => r.tag === 'GoLog');
  assert.equal(row.raw, [first, second, third].map(chunk => line + chunk).join('\n'));
  assert.match(formatMessage(row.summary), /"text": "a+中文x+ end"\n/);
});

test('A fresh GoLog call or a different thread never completes a truncated call', () => {
  const rows = [];
  const assembler = createAssembler('android', r => rows.push(r));
  const line = prefix + 'GoLog: ';
  const first = 'fn call success {"operationID":"one","resp":"'.padEnd(1024, 'x');
  assembler.feed(line + first);
  assembler.feed(line.replace('1247', '2222') + 'different writer');
  assembler.feed(line + 'fn call success {"operationID":"two"}');
  assembler.flush();
  assert.equal(rows.length, 3);
  assert.equal(rows.find(r => r.message.startsWith('fn call') && r.message.includes('one')).message, first);
});
