'use strict';
// Minimal line-preserving TOML editor for RustDesk's config files (contract §6:
// "Never overwrite RustDesk toml files wholesale — parse, merge your keys, write back").
// Only the keys we set are touched; every other line (including keys we do not understand)
// is kept byte-for-byte. Supports the subset RustDesk writes: bare/quoted keys, [tables],
// strings, numbers, booleans, (nested, possibly multi-line) arrays and inline tables.

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Bracket depth change of one line, ignoring strings and comments.
function scanLine(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.ml) { // inside ''' or """
      const end = line.indexOf(state.ml, i);
      if (end < 0) return;
      i = end + 3; state.ml = null; continue;
    }
    const ch = line[i];
    if (ch === '#') return;
    if (line.startsWith("'''", i) || line.startsWith('"""', i)) { state.ml = line.substr(i, 3); i += 3; continue; }
    if (ch === "'") { const end = line.indexOf("'", i + 1); i = end < 0 ? line.length : end + 1; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === '\\' ? 2 : 1;
      i = j + 1; continue;
    }
    if (ch === '[' || ch === '{') state.depth++;
    else if (ch === ']' || ch === '}') state.depth--;
    i++;
  }
}

function parseKey(raw) {
  const k = raw.trim();
  if (k.startsWith('"') && k.endsWith('"')) return JSON.parse(k);
  if (k.startsWith("'") && k.endsWith("'")) return k.slice(1, -1);
  return k;
}

// Returns { lines, eol, entries: [{table, key, start, end, raw}], headers: [{table, line}] }
function scan(text) {
  const src = stripBom(String(text || ''));
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const entries = [];
  const headers = [];
  let table = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const h = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(t);
    if (h && !/=/.test(t.split('#')[0].replace(/"[^"]*"|'[^']*'/g, ''))) {
      table = (t.startsWith('[[') ? '[[' : '') + h[1].split('.').map(s => parseKey(s)).join('.');
      headers.push({ table, line: i });
      continue;
    }
    const m = /^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const state = { depth: 0, ml: null };
    scanLine(m[2], state);
    let end = i;
    while ((state.depth > 0 || state.ml) && end + 1 < lines.length) {
      end++;
      scanLine(lines[end], state);
    }
    const raw = [m[2]].concat(lines.slice(i + 1, end + 1)).join('\n');
    entries.push({ table, key: parseKey(m[1]), start: i, end, raw });
    i = end;
  }
  return { lines, eol, entries, headers };
}

function quoteKey(k) {
  return BARE_KEY.test(k) ? k : JSON.stringify(k);
}

function serialize(v) {
  if (typeof v === 'string') {
    if (!/['\n\r\u0000-\u001f\u007f]/.test(v)) return `'${v}'`;
    return JSON.stringify(v); // TOML basic strings use JSON-compatible escapes for these
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('toml: non-finite number');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return '[' + v.map(serialize).join(', ') + ']';
  throw new Error('toml: unsupported value type ' + typeof v);
}

// ---------- value parser (enough to read back what RustDesk writes) ----------
function parseValue(raw) {
  const s = String(raw);
  let i = 0;
  const ws = () => { while (i < s.length) { if (/\s/.test(s[i])) i++; else if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; } else break; } };
  const val = () => {
    ws();
    const ch = s[i];
    if (s.startsWith("'''", i)) { const e = s.indexOf("'''", i + 3); const r = s.slice(i + 3, e).replace(/^\r?\n/, ''); i = e + 3; return r; }
    if (s.startsWith('"""', i)) { const e = s.indexOf('"""', i + 3); const r = s.slice(i + 3, e).replace(/^\r?\n/, ''); i = e + 3; return JSON.parse('"' + r.replace(/\n/g, '\\n').replace(/\r/g, '\\r') + '"'); }
    if (ch === "'") { const e = s.indexOf("'", i + 1); const r = s.slice(i + 1, e); i = e + 1; return r; }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      const r = JSON.parse(s.slice(i, j + 1)); i = j + 1; return r;
    }
    if (ch === '[') {
      i++; const arr = [];
      for (;;) {
        ws();
        if (s[i] === ']') { i++; return arr; }
        arr.push(val()); ws();
        if (s[i] === ',') i++;
        else if (s[i] === ']') { i++; return arr; }
        else throw new Error('toml: bad array');
      }
    }
    if (ch === '{') {
      i++; const obj = {};
      for (;;) {
        ws();
        if (s[i] === '}') { i++; return obj; }
        const km = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/.exec(s.slice(i));
        if (!km) throw new Error('toml: bad inline table');
        i += km[0].length;
        obj[parseKey(km[1])] = val(); ws();
        if (s[i] === ',') i++;
      }
    }
    const m = /^[^,\]}\s#]+/.exec(s.slice(i));
    if (!m) throw new Error('toml: bad value');
    i += m[0].length;
    const t = m[0];
    if (t === 'true') return true;
    if (t === 'false') return false;
    const n = Number(t.replace(/_/g, ''));
    return Number.isNaN(n) ? t : n;
  };
  return val();
}

function get(text, table, key) {
  const { entries } = scan(text);
  const e = entries.find(x => x.table === table && x.key === key);
  if (!e) return undefined;
  try { return parseValue(e.raw); } catch (_) { return undefined; }
}

// set(text, table, {key: value | undefined}) — undefined deletes the key.
// table '' = root (keys go before the first [table] header).
function set(text, table, kv) {
  const sc = scan(text);
  let lines = sc.lines.slice();
  // Apply from the bottom so indexes stay valid.
  const ops = [];
  const missing = [];
  for (const [key, value] of Object.entries(kv)) {
    const found = sc.entries.filter(e => e.table === table && e.key === key);
    if (found.length) {
      found.forEach((e, idx) => ops.push({ start: e.start, end: e.end, text: value === undefined || idx > 0 ? null : `${quoteKey(key)} = ${serialize(value)}` }));
    } else if (value !== undefined) {
      missing.push(`${quoteKey(key)} = ${serialize(value)}`);
    }
  }
  ops.sort((a, b) => b.start - a.start);
  for (const op of ops) {
    const repl = op.text == null ? [] : [op.text];
    lines.splice(op.start, op.end - op.start + 1, ...repl);
  }
  if (missing.length) {
    const sc2 = scan(lines.join('\n'));
    lines = sc2.lines.slice();
    if (table === '') {
      const firstHeader = sc2.headers.length ? sc2.headers[0].line : lines.length;
      const rootEntries = sc2.entries.filter(e => e.table === '');
      let at = rootEntries.length ? rootEntries[rootEntries.length - 1].end + 1 : 0;
      if (at > firstHeader) at = firstHeader;
      const block = missing.slice();
      if (firstHeader < lines.length && at === firstHeader) block.push('');
      lines.splice(at, 0, ...block);
    } else {
      const hdr = sc2.headers.find(h => h.table === table);
      if (hdr) {
        const inTable = sc2.entries.filter(e => e.table === table);
        const at = inTable.length ? inTable[inTable.length - 1].end + 1 : hdr.line + 1;
        lines.splice(at, 0, ...missing);
      } else {
        while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
        if (lines.length) lines.push('');
        lines.push(`[${table.split('.').map(quoteKey).join('.')}]`, ...missing);
      }
    }
  }
  return lines.join(sc.eol) + sc.eol;
}

// Throws if the text is not something we can fully re-read (used as a safety check before writing).
function validate(text) {
  const { entries } = scan(text);
  for (const e of entries) parseValue(e.raw);
  return true;
}

module.exports = { scan, get, set, serialize, parseValue, validate, stripBom };
