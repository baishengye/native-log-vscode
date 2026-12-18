'use strict';

// Android threadtime, HiLog CLI, and the PID-TID layout copied from DevEco.
const thread = /^(?:\d{4}-)?(\d\d-\d\d\s+\d\d:\d\d:\d\d(?:[.,]\d+)?)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.+?)\s*:(?:[ \t]?)(.*)$/;
const ide = /^(?:\d{4}-)?(\d\d-\d\d\s+\d\d:\d\d:\d\d(?:[.,]\d+)?)\s+(\d+)-(\d+)\s+(\S+)\s+([VDIWEFA])\s+(.*)$/;
const colors = /\x1b\[[0-9;:?]*[a-zA-Z]/g;
const goLevels = { TRACE: 'V', VERBOSE: 'V', DEBUG: 'D', INFO: 'I', WARN: 'W',
  WARNING: 'W', ERROR: 'E', FATAL: 'F', PANIC: 'F' };

function parseLine(text, platform) {
  const line = text.replace(colors, '').replace(/\r+$/, '').trimStart();
  let m = thread.exec(line);
  if (!m) {
    m = ide.exec(line);
    if (!m) return null;
    [m[4], m[5]] = [m[5], m[4]];
  }
  let [, time, pid, tid, level, tag, message] = m;
  let bundle = '', domain = '';
  if (platform === 'harmony') {
    const parts = tag.split('/');
    if (parts.length > 1 && /^[a-f\d]{4,10}$/i.test(parts[0])) {
      domain = parts.shift();
      if (parts.length > 1 && parts[0].includes('.')) bundle = parts.shift();
      tag = parts.join('/');
    }
  }
  const nativeLevel = level;
  if (level === 'A') level = 'F';
  const go = /golog|openim/i.test(tag);
  let source = '';
  if (go) {
    // OpenIM usually logs every level under one Android priority.
    const fields = message.split('\t');
    const inner = (fields[1] || '').trim().replace(/^\[|\]$/g, '').toUpperCase();
    const alt = message.match(/^(?:\d{4}[-/]\d\d[-/]\d\d[ T][\d:.+-]+\s+)?\[?(DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|PANIC|TRACE)\]?(?:\s|$)/i);
    if (goLevels[inner] && /^\d{4}[-/]\d\d[-/]\d\d/.test(fields[0])) {
      level = goLevels[inner];
      if (fields.length >= 7) source = fields.slice(2, 5).map(v => v.trim()).join(' ');
    } else if (alt) level = goLevels[alt[1].toUpperCase()];
  }
  const summary = source ? message.split('\t').slice(5).join('\t').trimStart().replace(/ *\t/, ' ') : message;
  return { time, pid, tid, level, nativeLevel, tag: tag.trim(), domain, bundle, message, summary, source, raw: text };
}

function parseTargets(platform, output) {
  const result = [];
  for (const row of output.split(/\r?\n/)) {
    const fields = row.trim().split(/\s+/);
    const id = fields[0];
    if (!id || id.startsWith('[') || id.startsWith('*') || id.startsWith('-')) continue;
    if (platform === 'android' && fields[1] !== 'device') continue;
    if (platform === 'harmony' && fields.length !== 1) continue;
    const model = fields.find(v => v.startsWith('model:'))?.slice(6);
    result.push({ platform, id, label: (platform === 'android' ? 'Android' : 'HarmonyOS') +
      ' · ' + (model ? model + ' (' + id + ')' : id) });
  }
  return result;
}

// Only keep the executable name. Do not send command-line arguments to the view.
function parseProcesses(stdout) {
  const lines = stdout.trim().split(/\r?\n/);
  const start = lines.findIndex(line => /\bPID\b/.test(line));
  const names = new Map();
  if (start < 0) return names;
  const columns = lines[start].trim().split(/\s+/);
  const pid = columns.indexOf('PID');
  const name = columns.findIndex(v => /^(?:ARGS|NAME|CMD|CMDLINE|COMMAND|COMM)$/.test(v));
  if (name < 0) return names;
  for (const row of lines.slice(start + 1)) {
    const parts = row.trim().split(/\s+/);
    const proc = parts[name];
    if (/^\d+$/.test(parts[pid]) && proc) names.set(parts[pid], proc.split('/').pop());
  }
  return names;
}

// GoLog splits at 1 KiB before stripping ANSI colors. Hold only unfinished
// records, so interleaved output from a different logger can still be emitted.
function createAssembler(platform, emit) {
  const fragments = new Map();
  let last, timer;
  function finish(key) {
    const entry = fragments.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    fragments.delete(key);
    emit(entry.row);
  }
  function flushLast() {
    clearTimeout(timer);
    if (last) emit(last);
    last = undefined;
  }
  function flush() {
    for (const key of fragments.keys()) finish(key);
    flushLast();
  }

  function feed(raw) {
    const row = parseLine(raw, platform);
    if (!row) {
      if (last && raw && !raw.startsWith('---------') && last.raw.length + raw.length < 131072) {
        last.message += '\n' + raw;
        last.summary += ' ' + raw;
        last.raw += '\n' + raw;
      }
      return;
    }
    flushLast();
    if (!/GoLog|OpenIM/i.test(row.tag)) {
      last = row;
      timer = setTimeout(flushLast, 30);
      return;
    }
    const key = [row.pid, row.tid, row.tag, row.nativeLevel].join(':');
    const pending = fragments.get(key);
    const startsRecord = row.source || /^\d{4}[-/]\d\d[-/]\d\d|^(?:fn call |(?:DEBUG|INFO|WARN|ERROR|FATAL)\b)/i.test(row.message);
    const sameBurst = pending && Math.abs(clockMs(row.time) - clockMs(pending.time)) <= 200;
    if (pending && sameBurst && !startsRecord && pending.row.raw.length + raw.length < 131072) {
      clearTimeout(pending.timer);
      fragments.delete(key);
      last = pending.row;
      last.message += row.message;
      last.summary += row.message;
      last.raw += '\n' + row.raw;
    } else {
      finish(key);
      last = row;
    }

    const bytes = Buffer.byteLength(row.message) +
      (raw.match(colors) || []).reduce((n, code) => n + code.length, 0);
    const goChunk = bytes >= 1000 && bytes <= 1030 && (last.source || /fn call |"operationID"\s*:/.test(last.summary));
    const nativeChunk = platform === 'android' && bytes >= 3800;
    if (nativeChunk || goChunk) {
      if (fragments.size >= 32) finish(fragments.keys().next().value);
      fragments.set(key, { row: last, time: row.time, timer: setTimeout(() => finish(key), 200) });
      last = undefined;
    } else timer = setTimeout(flushLast, 30);
  }
  return { feed, flush };
}

function clockMs(time) {
  const [h, m, s] = time.split(/\s+/).pop().replace(',', '.').split(':').map(Number);
  return ((h * 60 + m) * 60 + s) * 1000;
}

module.exports = { parseLine, parseTargets, parseProcesses, createAssembler };
