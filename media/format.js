'use strict';

// Shared by the webview and the parser tests. Never reserialize parsed numbers:
// OpenIM IDs can exceed Number.MAX_SAFE_INTEGER.
(function (root) {
  const grades = 'VDIWEF';
  function terms(value) {
    return (value || '').toLowerCase().split(/[,，]/).map(s => s.trim()).filter(Boolean);
  }

  function filterFor({ tag, level, bundle, keyword }) {
    const tags = terms(tag), names = terms(bundle);
    const text = (keyword || '').toLowerCase().trim();
    const min = grades.indexOf(level || 'V');
    return row => {
      if (grades.indexOf(row.level) < min) return false;
      if (tags.length && !tags.some(t => row.tag.toLowerCase().includes(t))) return false;
      if (names.length) {
        const name = row.bundle.toLowerCase();
        if (!names.some(n => name === n || name.startsWith(n + ':'))) return false;
      }
      return !text || row.raw.toLowerCase().includes(text);
    };
  }

  function closingIndex(s, start, budget) {
    let depth = 0, quoted = false;
    for (let i = start; i < s.length && budget.remaining-- > 0; i++) {
      const c = s[i];
      if (quoted && c === '\\') { i++; continue; }
      if (c === '"') quoted = !quoted;
      if (quoted) continue;
      if (c === '{' || c === '[') depth++;
      if ((c === '}' || c === ']') && --depth === 0) return i;
    }
    return -1;
  }

  // An incomplete outer string may itself contain a JSON document. Decode
  // only complete escape sequences, never manufacture missing log fields.
  function decodePrefix(token) {
    const prefix = /^"(?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-f]{4}))*/i.exec(token)[0];
    return JSON.parse(prefix + '"') + token.slice(prefix.length);
  }

  function pretty(s, base = 0, nested = 0, partial = false) {
    if (nested > 6) return s;
    if (!partial) JSON.parse(s);
    const tokens = s.match(/"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|[{}[\],:]|[^\s{}[\],:"]+/g);
    const lines = [];
    let line = '', depth = base;
    function newline() {
      lines.push(line);
      line = '  '.repeat(depth);
    }
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '{' || t === '[') {
        line += t;
        if (tokens[i + 1] === '}' || tokens[i + 1] === ']') line += tokens[++i];
        else {
          if (++depth > 48) throw Error('depth');
          newline();
        }
      } else if (t === '}' || t === ']') {
        if (--depth < base) throw Error('unmatched closing delimiter');
        newline();
        line += t;
      } else if (t === ',') {
        line += ',';
        newline();
      } else if (t === ':') {
        line += ': ';
      } else if (t[0] === '"' && tokens[i + 1] !== ':' && nested < 6) {
        let value, unfinished = false;
        try { value = JSON.parse(t).trim(); }
        catch {
          if (!partial || i !== tokens.length - 1) { line += t; continue; }
          unfinished = true;
          value = decodePrefix(t).trimStart();
        }
        if (/^[{[]/.test(value)) {
          try { line += pretty(value, depth, nested + 1, unfinished); }
          catch { line += t; }
        } else line += t;
      } else line += t;
    }
    lines.push(line);
    return lines.join('\n');
  }

  function openImFragment(s) {
    const start = s.search(/\{\s*"(?:operationID|function name|resp|latestMsg|clientMsgID|customElem)"\s*:/);
    if (start < 0) return null;
    const prefix = s.slice(0, start).trimEnd();
    if (prefix.includes('{') || (prefix.includes('[') && !prefix.includes(']'))) return null;
    let data = s.slice(start);
    const output = text => (prefix ? prefix + '\n' : '') + text;
    try { return output(pretty(data)); } catch { /* split or escaped log */ }
    // Some copied GoLog lines have doubled backslashes before embedded quotes.
    if (/"\s*:\s*"\s*[{[]\s*\\\\"/.test(data)) {
      data = data.replace(/\\+/g, (slashes, offset) =>
        slashes.length % 2 || data[offset + slashes.length] !== '"' ? slashes : slashes.slice(slashes.length / 2));
    }
    data = data.replace(/\(\\\*Conversation\)/g, '(*Conversation)');
    try { return output(pretty(data)); } catch { /* show the available prefix */ }
    if (closingIndex(data, 0, { remaining: data.length }) !== -1) return null;
    try {
      return output(pretty(data, 0, 0, true)) + '\n\n[日志不完整，仅显示已收到的内容]';
    } catch { return null; }
  }

  function formatMessage(message) {
    const s = message.replace(/\x1b\[[0-9;:?]*[a-zA-Z]/g, '');
    if (s.length > 131072) return s;
    const openIm = openImFragment(s);
    if (openIm !== null) return openIm;
    const budget = { remaining: 5 * s.length + 512 };
    const parts = [];
    let from = 0, count = 0;
    for (let i = 0; i < s.length && count < 256 && budget.remaining > 0; i++) {
      if (s[i] !== '{' && s[i] !== '[') continue;
      count++;
      let end = closingIndex(s, i, budget);
      let chunk;
      try {
        if (s.startsWith('{\\"', i) || s.startsWith('[{\\"', i)) {
          const wrapped = s[i - 1] === '"' && s.trimEnd().endsWith('"');
          const body = s.slice(i).trimEnd();
          chunk = pretty(JSON.parse('"' + (wrapped ? body.slice(0, -1) : body) + '"'));
          end = s.length - 1;
          if (wrapped) i--;
        } else if (end >= 0) {
          chunk = pretty(s.slice(i, end + 1));
        } else continue;
      } catch { continue; }
      const prefix = s.slice(from, i).trim();
      if (prefix) parts.push(prefix);
      parts.push(chunk);
      from = end + 1;
      i = end;
    }
    if (!parts.length) return s;
    const suffix = s.slice(from).trim();
    if (suffix) parts.push(suffix);
    return parts.join('\n');
  }

  const api = { filterFor, formatMessage };
  if (typeof module !== 'undefined') module.exports = api;
  else root.LogTools = api;
})(globalThis);
